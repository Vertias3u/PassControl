// The import half of the workspace export (lib/workspace-export.ts).
//
// Everything here is PURE: no client, no I/O, no clock. That is not tidiness.
// The operator confirms a preview and then the writes happen, and those two must
// be the same decision or the confirmation describes something that did not
// occur. Keeping the decision in a function with no side effects is what makes
// "the dry run cannot disagree with the apply" a property rather than a promise.
//
// The governing rule is that an import may never leave a workspace holding an
// agent with MORE reach than the file described. Everything that looks like a
// lenient default below is that rule applied.
import { decodePassportIdForWorkspaceRestore } from "@/cli/ed25519-verification.mjs";
import { parsePassportId } from "@/cli/pq-core.mjs";
import { validateAgentProfileInput, validateAgentUpdate, validateFallbacks, validatePeriodBudget } from "@/lib/validate";
import { policyIsWellFormed } from "@/lib/scope";
import { isServiceId } from "@/lib/services/catalog";
import { parseServiceRules } from "@/lib/services/rules";
import { parseToolRules } from "@/cli/tool-rules.mjs";
import { SENDER_CONSTRAINT_MODES, type SenderConstraintMode } from "@/lib/sender-constraint";
import { switchModelProblem } from "@/lib/cheaper-model";

const PAUSE_FIELDS = ["pause_percent", "pause_action", "pause_switch_provider", "pause_switch_model"] as const;
// lib/delegation/manage.ts JTI and delegation_revocations.jti's check (0081).
const DELEGATION_JTI_RE = /^[A-Za-z0-9_-]{16,64}$/;

// `agents.status` is an enum in 0001_init.sql:12. An unknown value must not
// fall through to the column default, which is 'active'.
const AGENT_STATUSES = new Set(["active", "suspended", "revoked"]);

// The check constraint on agent_owners.kind (0048 widened 0017's original).
// Pinned against the migration by tests/owner-portability.test.ts: a kind
// missing here does not fail loudly, it rejects a real binding on restore with
// "unknown_kind", which reads as a corrupt export rather than a stale list.
const OWNER_KINDS = new Set(["self_attested", "domain", "github", "idv"]);

/**
 * The ENVELOPE check: is this file shaped like an export at all, before any
 * question about what is in it.
 *
 * It exists because two reasonable leniencies met on a path neither anticipated
 * (T4-03). `planAgentImports` returns an empty plan for a non-array — right, for
 * a planner whose contract is "decide per entry" — and the CLI defaulted a
 * missing collection to `[]`. A truncated file therefore produced an empty plan,
 * `every()` over an empty plan is true, and the API answered `complete: true`
 * with zero creates, zero skips and zero rejections. That is a false completion
 * report on the one surface whose whole job is stopping a partial restore from
 * looking like a whole one.
 *
 * A MISSING `agents` collection is corruption. An EMPTY one is a workspace with
 * no agents, which is a real thing to export and a real thing to restore, so it
 * stays valid. Both halves are load-bearing.
 */
export type ImportEnvelope =
  | { ok: true; agents: unknown[]; ownership: unknown }
  | { ok: false; reason: "not_an_object" | "workspace_not_an_object" | "agents_missing" };

export function readImportEnvelope(body: unknown): ImportEnvelope {
  if (!isRecord(body)) return { ok: false, reason: "not_an_object" };
  // The route accepts the slim payload the CLI sends AND, unchanged, the
  // `workspace` block of a full export file. A `workspace` key that is present
  // but not an object is a damaged file, not an invitation to fall back to the
  // top level — falling back would read `agents` off the envelope of an export
  // that has none and call the result a complete restore.
  const source = "workspace" in body ? body.workspace : body;
  if (!isRecord(source)) return { ok: false, reason: "workspace_not_an_object" };
  if (!Array.isArray(source.agents)) return { ok: false, reason: "agents_missing" };
  return { ok: true, agents: source.agents, ownership: source.ownership ?? null };
}

export type AgentImportPlan =
  | {
      action: "create";
      name: string;
      passportPubkey: string;
      row: Record<string, unknown>;
      delegationRevocations?: { jti: string; revoked_at: string }[];
    }
  | {
      action: "skip";
      name: string;
      passportPubkey: string;
      reason: "already_exists" | "revoked_passport_retired";
      // The file's revoked links, so a retry can finish writing them (round 4).
      delegationRevocations?: { jti: string; revoked_at: string }[];
      // The status the file records, so an agent this workspace holds stopped is named.
      fileStatus?: string;
    }
  | { action: "reject"; name: string; reason: string };

export type OwnershipImportPlan =
  | { action: "create"; row: Record<string, unknown> }
  | { action: "skip"; reason: "already_exists" }
  | { action: "reject"; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A display name for an entry that failed before its name could be trusted. */
function labelOf(entry: Record<string, unknown>): string {
  const name = entry.name;
  return typeof name === "string" && name.trim().length > 0 ? name.trim() : "(unnamed)";
}

// A workspace export is a complete configuration record. These fields are
// deliberately checked for PRESENCE before validation: `null` is a meaningful
// value for several of them (for example an intentionally unrestricted policy
// or an unlimited budget), while an absent key means a truncated or older file.
// Passing the latter through to a column default would make a restore look
// complete while silently changing the agent's authority.
const REQUIRED_AGENT_FIELDS = [
  "name",
  "passport_pubkey",
  "allowed_scopes",
  "budget_tokens",
  "budget_cents",
  "policy",
  "policy_shadow",
  "fallbacks",
  "status",
  "expires_at",
] as const;

/**
 * Decide, for each agent in an export file, whether it would be created,
 * skipped, or refused — without touching a database.
 *
 * `existingPubkeys` is the set of passport keys the tenant already holds.
 * The collision key is the passport, not the name: `agents` is unique on
 * passport_pubkey and has no constraint on name at all, so two agents may
 * legitimately share a name while the same passport may not be registered twice.
 */
export function planAgentImports(agents: unknown, existingPubkeys: Iterable<string>): AgentImportPlan[] {
  if (!Array.isArray(agents)) return [];
  const existing = new Set(existingPubkeys);
  const seen = new Set<string>();

  return agents.map((entry): AgentImportPlan => {
    if (!isRecord(entry)) return { action: "reject", name: "(unnamed)", reason: "not_an_object" };
    const name = labelOf(entry);

    for (const field of REQUIRED_AGENT_FIELDS) {
      if (!Object.hasOwn(entry, field)) {
        return { action: "reject", name, reason: `${field}_missing` };
      }
    }

    let base;
    try {
      const profile = validateAgentProfileInput({
        name: entry.name,
        scopes: entry.allowed_scopes,
        budget_tokens: entry.budget_tokens,
        budget_cents: entry.budget_cents,
      });
      // Older exports can contain a non-point in either column. Import only stores
      // the ID as a note or uses it to find a row the workspace already holds.
      const exportedId = entry.passport_pubkey == null && typeof entry.restored_passport_pubkey === "string"
        ? entry.restored_passport_pubkey
        : entry.passport_pubkey;
      const passportPubkey = typeof exportedId === "string" ? exportedId.trim() : "";
      if (!parsePassportId(passportPubkey) && !decodePassportIdForWorkspaceRestore(passportPubkey)) {
        throw new Error("Invalid passport public key.");
      }
      base = { ...profile, passportPubkey };
    } catch (e) {
      return { action: "reject", name, reason: (e as Error).message };
    }

    // A passport repeated inside one file is a collision with itself: the first
    // occurrence would create the row and the second would hit the unique index.
    // Deciding it here keeps the preview's count honest.
    // Checked before the held-key skip (round 4c): two entries for one held key were both
    // skips, so a failed link write on one still left the other naming the agent for re-attach.
    if (seen.has(base.passportPubkey)) {
      return { action: "reject", name: base.name, reason: "duplicate_passport_in_file" };
    }
    if (existing.has(base.passportPubkey)) {
      seen.add(base.passportPubkey);
      // The skip carries the file's links (a retry finishes them) and its status (to name an
      // agent left stopped). Malformed links refuse the skip as they would the create: a skip
      // reported as done with the owner's revocations dropped is a restore that only looks whole.
      const links = parseDelegationRevocations(entry);
      if (links === null) return { action: "reject", name: base.name, reason: "invalid_delegation_revocations" };
      return {
        action: "skip", name: base.name, passportPubkey: base.passportPubkey, reason: "already_exists",
        ...(links.length ? { delegationRevocations: links } : {}),
        ...(typeof entry.status === "string" ? { fileStatus: entry.status } : {}),
      };
    }

    // Policy is the reason this function rejects whole agents instead of
    // dropping fields. parsePolicy(null) returns an EMPTY policy — no deny
    // rules, no windows, no hourly cap (lib/scope.ts:269) — so a policy-bearing
    // agent imported without its policy is not "partially restored", it is
    // unrestricted. There is no honest way to write that row.
    if (entry.policy !== null && !policyIsWellFormed(entry.policy)) {
      return { action: "reject", name, reason: "policy_malformed" };
    }
    if (entry.policy_shadow !== null && !policyIsWellFormed(entry.policy_shadow)) {
      return { action: "reject", name, reason: "policy_shadow_malformed" };
    }

    // `[]` is a value here, not an absence: it is how failover is switched off
    // (lib/validate.ts:220-222). Writing `[]` for a list that failed validation
    // would be a different configuration that merely looks tidy.
    let fallbacks: unknown;
    try {
      fallbacks = validateFallbacks(entry.fallbacks);
    } catch (e) {
      return { action: "reject", name, reason: (e as Error).message };
    }

    // Restoring the recorded status matters in the restrictive direction: an
    // agent the file records as revoked must not come back active. An unknown
    // value is refused rather than defaulted, because the column default IS
    // 'active' and defaulting would resurrect it.
    let status: string;
    if (typeof entry.status !== "string" || !AGENT_STATUSES.has(entry.status)) {
      return { action: "reject", name, reason: "unknown_status" };
    }
    status = entry.status;

    // The periodic limit (0073) is OPTIONAL in a file, unlike the fields above:
    // an export written before it existed is complete without it, and its
    // agents had no periodic limit. When present it is validated as the pair it
    // is stored as, and a bad pair refuses the agent rather than dropping a limit.
    let period: { budget_period: "day" | "month" | null; budget_period_cents: number | null } = {
      budget_period: null,
      budget_period_cents: null,
    };
    if (Object.hasOwn(entry, "budget_period") || Object.hasOwn(entry, "budget_period_cents")) {
      try {
        period = validatePeriodBudget(entry.budget_period ?? null, entry.budget_period_cents ?? null);
      } catch {
        return { action: "reject", name, reason: "invalid_budget_period" };
      }
    }

    // An agent's access to non-LLM APIs (0074). Optional, like the period
    // pair: an older file has none. Checked by the gateway's own parser, so an
    // import cannot store rules the gateway would refuse — and refused, not
    // dropped: an agent restored without the access its file names would look
    // restored while quietly doing less. A service this build does not know is
    // refused for the same reason.
    let serviceRules: Record<string, unknown> | null = null;
    if (Object.hasOwn(entry, "service_rules") && entry.service_rules !== null) {
      const raw = entry.service_rules;
      if (!isRecord(raw)) return { action: "reject", name, reason: "service_rules_malformed" };
      for (const service of Object.keys(raw)) {
        if (!isServiceId(service)) return { action: "reject", name, reason: "service_rules_unknown_service" };
        if (parseServiceRules(raw, service).kind !== "rules") {
          return { action: "reject", name, reason: "service_rules_malformed" };
        }
      }
      serviceRules = raw;
    }

    // Its Claude Code tool rules (0085), the same way: checked by the sidecar's own
    // parser, and refused rather than dropped. Rules the sidecar cannot read would
    // refuse every tool of the restored agent.
    let toolRules: Record<string, unknown> | null = null;
    if (Object.hasOwn(entry, "tool_rules") && entry.tool_rules !== null) {
      const raw = entry.tool_rules;
      if (!isRecord(raw) || !parseToolRules(raw).ok) return { action: "reject", name, reason: "tool_rules_malformed" };
      toolRules = raw;
    }

    // The agent's other settings. Each is OPTIONAL in a file — an export written
    // before the setting existed is complete without it, and means "not set" —
    // but a value that IS there goes through the validator the dashboard or the
    // control API uses to write that field, and an invalid one refuses the agent.
    // Dropping it would restore an agent that is quietly less restricted than the
    // one that was exported. Each is written to the row only when it differs from
    // the column default, for a database that has not applied that migration.
    const settings: Record<string, unknown> = {};

    // Proof of possession (0049): lib/fleet.ts setSenderConstraintMode. A passport
    // is always present here (REQUIRED_AGENT_FIELDS), which is what it asks of
    // every mode but "off".
    if (Object.hasOwn(entry, "sender_constraint_mode")) {
      const mode = entry.sender_constraint_mode;
      if (typeof mode !== "string" || !SENDER_CONSTRAINT_MODES.includes(mode as SenderConstraintMode)) {
        return { action: "reject", name, reason: "invalid_sender_constraint_mode" };
      }
      if (mode !== "off") settings.sender_constraint_mode = mode;
    }

    // The soft pause line and what happens at it (0087, 0088): validateAgentUpdate
    // and then lib/fleet.ts's scope check for a cheaper model, the dashboard's path.
    if (PAUSE_FIELDS.some((field) => Object.hasOwn(entry, field))) {
      const action = Object.hasOwn(entry, "pause_action") ? entry.pause_action : "pause";
      if (action !== "pause" && action !== "switch") return { action: "reject", name, reason: "invalid_pause_action" };
      if (action === "pause" && (entry.pause_switch_provider != null || entry.pause_switch_model != null)) {
        return { action: "reject", name, reason: "invalid_pause_switch" };
      }
      let patch: ReturnType<typeof validateAgentUpdate>;
      try {
        patch = validateAgentUpdate({
          pause_percent: entry.pause_percent ?? null,
          pause_switch: action === "switch" ? { provider: entry.pause_switch_provider, model: entry.pause_switch_model } : null,
        });
      } catch {
        return { action: "reject", name, reason: "invalid_pause" };
      }
      if (patch.pause_action === "switch" && patch.pause_switch_provider && patch.pause_switch_model) {
        const problem = switchModelProblem(base.scopes, { provider: patch.pause_switch_provider, model: patch.pause_switch_model });
        if (problem) return { action: "reject", name, reason: "invalid_pause_switch" };
      }
      if (patch.pause_percent != null) settings.pause_percent = patch.pause_percent;
      if (patch.pause_action === "switch") {
        settings.pause_action = "switch";
        settings.pause_switch_provider = patch.pause_switch_provider;
        settings.pause_switch_model = patch.pause_switch_model;
      }
    }


    // The delegation watermark (0081): every link issued before it is refused. A
    // lower or missing value would revive links the owner killed, so a value that
    // does not parse refuses the agent. The string is passed on as it came, not
    // re-rendered, so no sub-millisecond precision is rounded away.
    if (Object.hasOwn(entry, "delegations_valid_after") && entry.delegations_valid_after !== null) {
      const at = entry.delegations_valid_after;
      if (typeof at !== "string" || Number.isNaN(Date.parse(at))) {
        return { action: "reject", name, reason: "invalid_delegations_valid_after" };
      }
      settings.delegations_valid_after = at;
    }

    // The links the owner revoked, one by one (jti, revoked_at), validated as the
    // table's own check and lib/delegation/manage.ts's JTI pattern would.
    const delegationRevocations = parseDelegationRevocations(entry);
    if (delegationRevocations === null) return { action: "reject", name, reason: "invalid_delegation_revocations" };

    let expiresAt: string | null;
    if (entry.expires_at !== null) {
      if (typeof entry.expires_at !== "string" || Number.isNaN(Date.parse(entry.expires_at))) {
        return { action: "reject", name, reason: "invalid_expires_at" };
      }
      expiresAt = entry.expires_at;
    } else {
      expiresAt = null;
    }

    // Built field by field rather than by spreading `entry`, so a column added
    // to the export later cannot become importable by accident. Absent on
    // purpose, each for its own reason:
    //   id, created_at   the new row gets its own; a restored id would claim to
    //                    be the same object in a different database
    //   user_id          supplied by the ROUTE from the authenticated caller. A
    //                    planner that emitted it would let a file name a tenant
    //   passport_owned_at, previous_owned: signing evidence is never restored
    //                    from a file; the first verified challenge establishes it
    //   published,       publishing is an outward-facing act. An import must not
    //   public_label     put agents on a public page because a file said so
    //                    (0032_user_profile_grants.sql:50-53 revokes these from
    //                    the browser role for the same reason)
    const row: Record<string, unknown> = {
      name: base.name,
      // Owner decision 2026-11-24 (round-3 review): a file proves nothing about who holds
      // the key, so no restored agent goes into the login lookup. The key comes back as a
      // note (0107: logs nothing in, reserves nothing) and the owner re-attaches it with a
      // signed proof, which clears the note.
      passport_pubkey: null,
      restored_passport_pubkey: base.passportPubkey,
      allowed_scopes: base.scopes,
      budget_tokens: base.budget_tokens,
      budget_cents: base.budget_cents,
      // Written only when set, so restoring into a database without 0073 still
      // works for every agent that has no periodic limit.
      ...(period.budget_period !== null ? period : {}),
      // Written only when set, for a database without 0074 (same reason).
      ...(serviceRules !== null ? { service_rules: serviceRules } : {}),
      // Written only when set, for a database without 0085.
      ...(toolRules !== null ? { tool_rules: toolRules } : {}),
      // The settings above, each written only when not at its column default.
      ...settings,
      // All config fields are emitted explicitly. A database default is not a
      // restore value, even where today's default happens to agree with null.
      policy: entry.policy,
      policy_shadow: entry.policy_shadow,
      fallbacks,
      status,
      expires_at: expiresAt,
    };

    seen.add(base.passportPubkey);
    return {
      action: "create",
      name: base.name,
      passportPubkey: base.passportPubkey,
      row,
      // Not a column of `agents`: the route writes these after the row exists.
      ...(delegationRevocations.length > 0 ? { delegationRevocations } : {}),
    };
  });
}

/**
 * Decide whether the file's ownership declaration would be restored.
 *
 * Only the CLAIM travels — `kind` and `subject`. `tier` records what was
 * actually proven and `verified_at` when, so a file able to set either would
 * make the verified badge self-declared, which is the exact failure
 * 0017_agent_owners.sql warns about ("never derive a verified label from
 * kind"). An imported declaration lands unverified and is re-proven normally.
 *
 * The company line does not travel either, for a different reason: it is not a
 * claim the exporter made, it is the answer a register gave US when we asked.
 * Carrying it across would import a lookup nobody performed on this instance,
 * and it may have lapsed since. It is one click to look up again.
 */
export function planOwnershipImport(ownership: unknown, alreadyHasOwner: boolean): OwnershipImportPlan {
  if (!isRecord(ownership)) return { action: "reject", reason: "not_an_object" };
  // user_id is the primary key of agent_owners — one row per tenant — so an
  // existing row is never overwritten by a file.
  if (alreadyHasOwner) return { action: "skip", reason: "already_exists" };
  const { kind, subject } = ownership;
  if (typeof kind !== "string" || !OWNER_KINDS.has(kind)) return { action: "reject", reason: "unknown_kind" };
  if (typeof subject !== "string" || subject.trim().length === 0 || subject.length > 255) {
    return { action: "reject", reason: "invalid_subject" };
  }
  return { action: "create", row: { kind, subject: subject.trim() } };
}

/** Counts for the response and the CLI preview, from the plan itself. */
export function summarizePlan(plan: AgentImportPlan[]): {
  create: number;
  skip: number;
  reject: number;
} {
  return {
    create: plan.filter((p) => p.action === "create").length,
    skip: plan.filter((p) => p.action === "skip").length,
    reject: plan.filter((p) => p.action === "reject").length,
  };
}

/** The links the owner revoked, one by one (jti, revoked_at), validated as the table's own
 * check and lib/delegation/manage.ts's JTI pattern would. Null when malformed. */
function parseDelegationRevocations(entry: Record<string, unknown>): { jti: string; revoked_at: string }[] | null {
  if (!Object.hasOwn(entry, "delegation_revocations")) return [];
  const raw = entry.delegation_revocations;
  if (!Array.isArray(raw)) return null;
  const earliest = new Map<string, { jti: string; revoked_at: string }>();
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.jti !== "string" ||
      !DELEGATION_JTI_RE.test(item.jti) ||
      typeof item.revoked_at !== "string" ||
      Number.isNaN(Date.parse(item.revoked_at))
    ) {
      return null;
    }
    const seenAlready = earliest.get(item.jti);
    if (!seenAlready || Date.parse(item.revoked_at) < Date.parse(seenAlready.revoked_at)) {
      earliest.set(item.jti, { jti: item.jti, revoked_at: item.revoked_at });
    }
  }
  return [...earliest.values()];
}
