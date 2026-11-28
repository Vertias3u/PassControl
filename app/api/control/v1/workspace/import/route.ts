// POST /api/control/v1/workspace/import — restore workspace CONFIGURATION from
// an export file (write scope). The only write path this feature adds.
//
// Two properties hold it together:
//
//   Additive. An agent the tenant already holds is left completely untouched —
//   never updated, never re-pointed. So a re-run creates nothing new, which
//   makes the import naturally retry-safe and is why it carries no
//   Idempotency-Key: there is no partial application a retry could double.
//
//   Previewed by the same planner and semantics that apply. `?dry_run=true`
//   stops before writes; concurrent registrations can still change the final
//   report, so apply is authoritative and records each resulting race honestly.

import type { SupabaseClient } from "@supabase/supabase-js";
import { control } from "@/lib/control/handler";
import { jsonResponse, errorResponse } from "@/lib/control/respond";
import { readJsonBody } from "@/lib/control/body";
import { recordAdminAction } from "@/lib/audit";
import { planAgentImports, planOwnershipImport, readImportEnvelope, summarizePlan } from "@/lib/workspace-import";
import { accountLimitFrom } from "@/lib/account-limits";

// The body cap in lib/control/body.ts is 64 KiB and is shared by every
// control-plane route, so it is not raised for this one. The CLI therefore
// sends only what the import writes, and checks the size before sending so the
// operator gets "import in slices", not a bare 413.
const MAX_IMPORT_AGENTS = 200;

// Old deployments surface the current-key constraint as 23505. Once 0035 is
// applied, the global current-and-retired namespace raises this stable internal
// token instead. Both mean a transaction lost the identity reservation race and
// require the same tenant-scoped verification before the report names a cause.
function passportKeyConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const row = error as { code?: unknown; message?: unknown };
  return row.code === "23505" || (typeof row.message === "string" && row.message.includes("passport_key_in_use"));
}

// An agent's revoked delegation links, written once its row exists. The agent id
// is read back by passport, scoped to the caller, because the insert above does
// not return it. ON CONFLICT (agent_id, jti) DO NOTHING: on the SAME instance
// migration 0101's trigger may have re-seeded some from its tombstones the moment
// the agent row went in, and a plain insert of the same jti would fail on the
// unique key. Returns false when they could not all be written.
async function restoreDelegationRevocations(
  db: SupabaseClient,
  userId: string,
  agentId: string,
  revocations: { jti: string; revoked_at: string }[]
): Promise<boolean> {
  // By the new row's own id: a restored agent is keyless (0107), so its passport cannot
  // find it (round-3 review, 2026-11-24).
  const { error } = await db.from("delegation_revocations").upsert(
    revocations.map((r) => ({ user_id: userId, agent_id: agentId, jti: r.jti, revoked_at: r.revoked_at })),
    { onConflict: "agent_id,jti", ignoreDuplicates: true }
  );
  return !error;
}

const handler = control("write", async ({ req, userId, db, keyId, requestId }) => {
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return errorResponse(parsed.status, parsed.code, requestId);

  // Accepts the slim payload the CLI sends and, unchanged, the `workspace`
  // block of a full export file — someone curling their own export at this
  // route should not have to reshape it first. Only these two keys are ever
  // read; a provider credential or a break-glass grant sitting beside them in
  // the file is not addressed by any code below.
  // Validated as an ENVELOPE first, independently of the CLI. A file that has
  // lost its `agents` collection is corruption, and planning it produces an
  // empty plan that reports a complete restore of nothing (T4-03). Refused
  // before the availability RPC, before the collision read, and before any
  // audit row: a damaged file must cost nothing and leave no trace of an import
  // that did not happen.
  const envelope = readImportEnvelope(parsed.body ?? {});
  if (!envelope.ok) return errorResponse(400, "invalid_request", requestId);
  const agents = envelope.agents;
  const ownership = envelope.ownership;

  if (agents.length > MAX_IMPORT_AGENTS) {
    return errorResponse(413, "payload_too_large", requestId);
  }

  const url = new URL(req.url);
  const dryRun = url.searchParams.get("dry_run") === "true";

  // The collision set. `db` is the service client, which bypasses RLS, so this
  // `.eq("user_id", userId)` is the only thing keeping another tenant's
  // passports out of the comparison.
  // Both a live key and a restored agent's note (0107) count as "this workspace already
  // has that agent", so a retried import skips instead of creating a duplicate.
  const { data: held, error: heldError } = await db
    .from("agents")
    .select("id,status,passport_pubkey,restored_passport_pubkey")
    .eq("user_id", userId);
  if (heldError) return errorResponse(500, "query_failed", requestId);

  const { data: owner, error: ownerError } = await db
    .from("agent_owners")
    .select("user_id")
    .eq("user_id", userId)
    .maybeSingle();
  if (ownerError) return errorResponse(500, "query_failed", requestId);

  let plan = planAgentImports(
    agents,
    (held ?? []).flatMap((row) => {
      const r = row as { passport_pubkey?: unknown; restored_passport_pubkey?: unknown };
      return [r.passport_pubkey, r.restored_passport_pubkey].filter((k): k is string => typeof k === "string");
    })
  );

  // `agents.passport_pubkey` is globally unique, and a retired passport is
  // reserved by the same namespace while its grace state remains on a row. A
  // caller-scoped read cannot answer whether a create candidate collides with
  // either kind of key somewhere else, but an unscoped service-role agents read
  // would leak cross-tenant identity data. The database exposes only this
  // service-role availability answer; the trigger that owns the namespace is
  // still the authoritative race-safe enforcement on apply.
  const candidateKeys = plan
    .filter((item): item is Extract<typeof item, { action: "create" }> => item.action === "create")
    .map((item) => item.passportPubkey);
  if (candidateKeys.length > 0) {
    const { data: availabilityRows, error: availabilityError } = await db.rpc("passport_key_availability", {
      p_passport_pubkeys: candidateKeys,
    });
    if (availabilityError || !Array.isArray(availabilityRows)) {
      return errorResponse(500, "query_failed", requestId);
    }
    const availability = new Map<string, boolean>();
    for (const row of availabilityRows) {
      if (!row || typeof row !== "object") continue;
      const value = row as { passport_pubkey?: unknown; available?: unknown };
      if (typeof value.passport_pubkey === "string" && typeof value.available === "boolean") {
        availability.set(value.passport_pubkey, value.available);
      }
    }
    // A missing/malformed result is not permission to create. It is an
    // unavailable dependency, so fail the request rather than turn uncertainty
    // into an optimistic preview that apply will later contradict.
    if (candidateKeys.some((key) => !availability.has(key))) {
      return errorResponse(500, "query_failed", requestId);
    }
    const unavailableKeys = candidateKeys.filter((key) => availability.get(key) === false);
    if (unavailableKeys.length > 0) {
      // Availability is a snapshot, and the caller's first held-key read
      // happened before it. A same-tenant create can land in that interval, so
      // `available: false` proves only that the key is now reserved — not who
      // reserved it. One tenant-scoped batch read distinguishes a safe retry
      // skip from a cross-tenant refusal without expanding the availability RPC
      // into an ownership oracle.
      const { data: nowHeld, error: nowHeldError } = await db
        .from("agents")
        .select("passport_pubkey")
        .eq("user_id", userId)
        .in("passport_pubkey", unavailableKeys);
      if (nowHeldError) return errorResponse(500, "query_failed", requestId);
      const nowHeldKeys = new Set(
        (nowHeld ?? [])
          .map((row) => (row as { passport_pubkey?: unknown }).passport_pubkey)
          .filter((key): key is string => typeof key === "string")
      );
      // Of the keys reserved by nobody in this tenant, which are DEAD (0101's
      // tombstones) rather than live under another account. Only those keys are
      // asked about, and only whether they are retired: no owner, no time.
      const foreign = unavailableKeys.filter((key) => !nowHeldKeys.has(key));
      const retired = new Set<string>();
      if (foreign.length > 0) {
        const { data: dead, error: deadError } = await db
          .from("passport_tombstones")
          .select("passport_pubkey")
          .in("passport_pubkey", foreign);
        if (deadError) return errorResponse(500, "query_failed", requestId);
        for (const row of dead ?? []) {
          const key = (row as { passport_pubkey?: unknown }).passport_pubkey;
          if (typeof key === "string") retired.add(key);
        }
      }
      plan = plan.map((item) => {
        if (item.action !== "create" || availability.get(item.passportPubkey) !== false) return item;
        if (nowHeldKeys.has(item.passportPubkey)) {
          // Held after all (a same-workspace write in between): the file's links still go on it.
          return {
            action: "skip", name: item.name, passportPubkey: item.passportPubkey, reason: "already_exists",
            ...(item.delegationRevocations?.length ? { delegationRevocations: item.delegationRevocations } : {}),
            ...(typeof item.row.status === "string" ? { fileStatus: item.row.status } : {}),
          };
        }
        if (retired.has(item.passportPubkey)) {
          // A revoked agent on a dead key could make no call anyway, so nothing
          // that worked is lost: skipped, and the restore still counts as
          // complete (owner, 2026-11-23). An agent the file records as live, on a
          // key that has since died (a backup older than its revoke), cannot come
          // back: refused, and named for what it is.
          return item.row.status === "revoked"
            ? { action: "skip", name: item.name, passportPubkey: item.passportPubkey, reason: "revoked_passport_retired" }
            : { action: "reject", name: item.name, reason: "passport_retired" };
        }
        return { action: "reject", name: item.name, reason: "passport_registered_elsewhere" };
      });
    }
  }
  const ownershipPlan = ownership == null ? null : planOwnershipImport(ownership, owner != null);

  // Agents this workspace holds only as a note (a restore, or 0107's conversion of a key
  // that was never proved). A file naming the same key is skipped as already present, and
  // the agent is named for re-attach, so importing on the machine that holds the private
  // key puts the passport back.
  const heldNotes = new Map<string, { id: string; status: unknown }>();
  // Agents that already have their passport back. A skip of one still writes the file's links.
  const heldLive = new Map<string, { id: string; status: unknown }>();
  for (const row of held ?? []) {
    const r = row as { id?: unknown; status?: unknown; passport_pubkey?: unknown; restored_passport_pubkey?: unknown };
    if (typeof r.id !== "string") continue;
    if (typeof r.passport_pubkey === "string") heldLive.set(r.passport_pubkey, { id: r.id, status: r.status });
    else if (typeof r.restored_passport_pubkey === "string") heldNotes.set(r.restored_passport_pubkey, { id: r.id, status: r.status });
  }
  // A revoked agent never gets its passport back (attach refuses it), so naming it for
  // re-attach would only send the operator to a dead end.
  const reattachable = (status: unknown) => status !== "revoked";
  const report = {
    dry_run: dryRun,
    // `complete` answers whether the full file is now (or, for dry runs, can
    // be) represented. Existing agents are safe skips; any refusal or failed
    // write means the operator has a partial restore, never a success-shaped
    // response with missing agents.
    complete:
      plan.every((item) => item.action !== "reject") && ownershipPlan?.action !== "reject",
    agents: {
      ...summarizePlan(plan),
      created: [] as string[],
      skipped: plan.filter((p) => p.action === "skip").map((p) => p.name),
      rejected: plan
        .filter((p): p is Extract<typeof p, { action: "reject" }> => p.action === "reject")
        .map((p) => ({ name: p.name, reason: p.reason })),
    },
    ownership: ownershipPlan?.action ?? "absent",
    // Every restored agent comes back WITHOUT its passport (0107): a file proves nothing
    // about who holds a key. Each one named here signs in again once its owner re-attaches
    // the key with a signed proof (`passcontrol passport attach`, or the agent's page).
    passports_to_reattach: plan.flatMap((p) => {
      if (p.action !== "skip" || p.reason !== "already_exists") return [];
      const note = heldNotes.get(p.passportPubkey);
      return note && reattachable(note.status) ? [{ name: p.name, id: note.id, passport_pubkey: p.passportPubkey }] : [];
    }) as { name: string; id: string; passport_pubkey: string }[],
    // Restated in the response, not only in the export file, because this is
    // what a restore script sees. Nothing below is imported by any code path.
    not_restored: [
      "Provider API keys — re-enter one per provider.",
      "Control API keys and Direct Agent Keys — reissue them.",
      "MFA enrolment, recovery codes and sessions.",
      "Break-glass grants, which are time-boxed elevations rather than configuration.",
    ],
    // Agents the file calls active that this workspace holds stopped. Named, never switched
    // on: a stop is only ever undone by its owner.
    left_suspended: [] as string[],
  };

  if (dryRun) return jsonResponse({ data: report }, requestId);

  const recount = () => {
    // Counts come from what happened, not from the original plan. The latter
    // is only a preview; a concurrent registration can legitimately change the
    // final result.
    report.agents.create = report.agents.created.length;
    report.agents.skip = report.agents.skipped.length;
    report.agents.reject = report.agents.rejected.length;
    report.complete = report.complete && report.agents.rejected.length === 0;
  };

  const audit = async (failure?: string) => {
    await recordAdminAction({
      userId,
      action: "workspace.import",
      targetType: "workspace",
      targetId: userId,
      metadata: {
        via: "api",
        key_id: keyId,
        created: report.agents.created.length,
        skipped: report.agents.skipped.length,
        rejected: report.agents.rejected.length,
        complete: report.complete,
        ...(failure ? { failure } : {}),
      },
    });
  };

  // By key, never by display name: two agents may share a name (round 4c).
  const dropReattach = (key: string) => {
    report.passports_to_reattach = report.passports_to_reattach.filter((p) => p.passport_pubkey !== key);
  };
  type Held = { id: string; status: unknown; note: boolean };
  // The agent this workspace holds for a key, as a note or as a live key, read fresh and
  // scoped to the caller. Used where the first read cannot answer: a race, or a key the
  // workspace came to hold after it.
  const readHeld = async (key: string): Promise<Held | null | "error"> => {
    for (const column of ["restored_passport_pubkey", "passport_pubkey"] as const) {
      const { data, error } = await db.from("agents").select("id,status").eq("user_id", userId).eq(column, key).maybeSingle();
      if (error) return "error";
      const row = data as { id?: unknown; status?: unknown } | null;
      if (row && typeof row.id === "string") return { id: row.id, status: row.status, note: column === "restored_passport_pubkey" };
    }
    return null;
  };
  // An agent the workspace already holds: the file's revoked links go onto it FIRST, and only
  // then is it named for re-attach (round 4b: an import that lost a race used to name the
  // winner's agent while its links were still missing, so the CLI could put the passport back
  // with those links working). If the links cannot be written the agent is refused and not
  // named. Its status is left alone: it may be someone's running agent, and a keyless agent
  // that is not named for re-attach gets no passport from this import.
  const settleHeld = async (
    item: { name: string; passportPubkey: string; delegationRevocations?: { jti: string; revoked_at: string }[] },
    held: Held,
    fileStatus: unknown
  ): Promise<boolean> => {
    const links = item.delegationRevocations;
    if (links?.length && !(await restoreDelegationRevocations(db, userId, held.id, links))) {
      report.agents.skipped = report.agents.skipped.filter((n) => n !== item.name);
      report.agents.rejected.push({ name: item.name, reason: "delegation_revocations_write_failed" });
      report.complete = false;
      dropReattach(item.passportPubkey);
      return false;
    }
    if (held.note && reattachable(held.status) && !report.passports_to_reattach.some((p) => p.passport_pubkey === item.passportPubkey)) {
      report.passports_to_reattach.push({ name: item.name, id: held.id, passport_pubkey: item.passportPubkey });
    }
    if (fileStatus === "active" && held.status === "suspended") report.left_suspended.push(item.name);
    return true;
  };

  for (const item of plan) {
    if (item.action !== "skip" || item.reason !== "already_exists") continue;
    const note = heldNotes.get(item.passportPubkey);
    const live = heldLive.get(item.passportPubkey);
    let held: Held | null | "error" = note ? { ...note, note: true } : live ? { ...live, note: false } : null;
    if (!held) {
      // Only links make the row's id necessary; without any, the skip stands as it is.
      if (!item.delegationRevocations?.length) continue;
      held = await readHeld(item.passportPubkey);
    }
    if (held === "error" || held === null) {
      report.agents.skipped = report.agents.skipped.filter((n) => n !== item.name);
      report.agents.rejected.push({ name: item.name, reason: "write_failed" });
      report.complete = false;
      dropReattach(item.passportPubkey);
      continue;
    }
    await settleHeld(item, held, item.fileStatus);
  }

  // Row at a time rather than one batch insert: a batch fails whole, so a
  // single refused row would discard every good one, and the unique-violation
  // path below could not tell which passport caused it.
  // Set once 0076's trigger refuses an agent for the account's limit. Every
  // later create would be refused the same way, so they are reported as such
  // without another round trip each: a large file must not turn one refusal
  // into hundreds of failed inserts.
  let limitReached = false;
  for (const item of plan) {
    if (item.action !== "create") continue;
    if (limitReached) {
      report.agents.rejected.push({ name: item.name, reason: "account_limit_reached" });
      report.complete = false;
      continue;
    }
    // user_id comes from the authenticated caller, never from the file.
    // The agent has no passport (0107), so nothing can sign in as it until its owner
    // re-attaches the key. An agent the file calls active that carries revoked links goes in
    // STOPPED and is switched on only once those links are written (round 4b): any failure
    // after the insert leaves it stopped without needing another write to succeed.
    // The id is chosen here so the writes that follow can address the new row without a
    // passport (a restored agent has none until its owner re-attaches it).
    const agentId = crypto.randomUUID();
    const holdFirst = item.row.status === "active" && !!item.delegationRevocations?.length;
    const { error } = await db.from("agents").insert({
      ...item.row, id: agentId, user_id: userId, ...(holdFirst ? { status: "suspended" } : {}),
    });
    if (!error) {
      // The links the owner revoked come back with the agent, or the agent does
      // not come back as restored. They are written under the new row's id; a
      // row 0101's trigger already seeded on this instance (same passport, same
      // jti) is left as it is, with its own revoked_at, and anything the file
      // adds is kept at the time the file recorded.
      if (item.delegationRevocations?.length) {
        const written = await restoreDelegationRevocations(db, userId, agentId, item.delegationRevocations);
        if (!written) {
          // Still stopped (holdFirst); a retry writes the links and names it in left_suspended.
          report.agents.rejected.push({ name: item.name, reason: "delegation_revocations_write_failed" });
          report.complete = false;
          continue;
        }
      }
      if (holdFirst) {
        const { error: resumeError } = await db.from("agents").update({ status: "active" }).eq("user_id", userId).eq("id", agentId);
        if (resumeError) report.left_suspended.push(item.name);
      }
      report.agents.created.push(item.name);
      if (reattachable(item.row.status)) {
        report.passports_to_reattach.push({ name: item.name, id: agentId, passport_pubkey: item.passportPubkey });
      }
      continue;
    }
    if (accountLimitFrom(error)) {
      limitReached = true;
      report.agents.rejected.push({ name: item.name, reason: "account_limit_reached" });
      report.complete = false;
      continue;
    }
    if (!passportKeyConflict(error)) {
      // This is an honest partial contract: previously inserted agents remain
      // named in both the response and the audit record, and later independent
      // rows are still attempted. Returning a bare 500 here used to erase the
      // only report of an earlier successful write.
      report.agents.rejected.push({ name: item.name, reason: "write_failed" });
      report.complete = false;
      continue;
    }

    // A restored agent carries no passport (0107), so the only uniqueness it can meet is
    // this workspace's own index on key-or-note: another import of the same file got there
    // first, and may since have re-attached the key (round 4). Read back the agent this
    // workspace has, as a note or as a key; notes reserve nothing across workspaces, so
    // "registered elsewhere" cannot happen here. The winner gets this file's links too.
    const raced = await readHeld(item.passportPubkey);
    if (raced === "error" || raced === null) {
      report.agents.rejected.push({ name: item.name, reason: "write_failed" });
      report.complete = false;
      continue;
    }
    report.agents.skipped.push(item.name);
    await settleHeld(item, raced, item.row.status);
  }

  if (ownershipPlan?.action === "create") {
    const { error } = await db.from("agent_owners").insert({ ...ownershipPlan.row, user_id: userId });
    // A failed ownership row must not discard the agents that were created, so
    // it downgrades the report rather than failing the request.
    if (error) {
      report.ownership = "reject";
      report.complete = false;
    }
  }

  recount();
  await audit();

  return jsonResponse({ data: report }, requestId);
});

export function POST(req: Request): Promise<Response> {
  return handler(req);
}
