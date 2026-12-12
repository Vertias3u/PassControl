// Admin-action audit: a durable, per-tenant trail of privileged dashboard
// mutations (the operator-accountability counterpart to agent_logs). Rows are
// written with the service-role client (clients have no insert path — see
// migration 0003 RLS) and are append-only by convention.
//
// The row builder is pure + sanitized so an injected field can't forge an audit
// entry; recordAdminAction is best-effort (a failed audit write must not break
// the user's action, but it is logged).
import { serviceClient } from "./supabase";
import { captureError } from "./observability";
import { sanitizeValue } from "./seclog";

// Only these constants may be logged — actions are set by our own code, never by
// request input, so this allowlist is a guard against a wrong/forged value.
export const AUDIT_ACTIONS = [
  "agent.create",
  "agent.direct_key.create",
  "agent.direct_key.revoke",
  "agent.update",
  "agent.suspend",
  // A proved passport stopped before visa minting; not a model call.
  "agent.authentication_refused",
  // One declared session of an agent stopped or resumed (sprint T8). Its own
  // action: logged as agent.suspend, the history would say the whole agent was.
  "agent.session_stop",
  // Idea 12: tripwire decoys registered, rotated or retired, or the Seen setting changed
  // (metadata.op says which). Changes what can stop an agent, so it is a privileged act.
  "agent.tripwires",
  // A worker's delegation revoked: one link, or every delegation before now (Bet D).
  "agent.delegation_revoke",
  "agent.pass_revoke",
  "agent.pass_login",
  "agent.revoke",
  // Idea 11, mission-bound visas: the owner's signed approval, an owner change to an
  // active mission (narrowing, or a signed widening), and revocation.
  "mission.draft",
  "mission.approve",
  "mission.narrow",
  "mission.widen",
  "mission.revoke",
  // An owner's approval key registered or revoked (behind MFA): it decides who can
  // turn a draft into authority.
  "mission.owner_key",
  // Mission-only cleared by the owner with the approval passkey: the agent gets its
  // standing authority back.
  "mission.only_cleared",
  // A new dashboard agent created WITHOUT the default daily spending limit (F1).
  // Its own row, holding the statement the owner ticked, so the trail shows the
  // limit was refused on purpose rather than never offered.
  "agent.spending_limit_removed",
  "provider_key.add",
  "provider_key.rotate",
  "provider_key.endpoint",
  // Which stored credential the gateway injects, and the destruction of one.
  // Both change what gets billed upstream, so both belong in the audit trail.
  "provider_key.activate",
  "provider_key.delete",
  "killswitch.master",
  // One service's stop for the whole workspace ("stop all GitHub, keep Claude").
  "killswitch.service",
  // Budget-accounting recovery. Both move money, and neither is reachable from
  // the hot path — `budget.hold_resolve` decides what an attempt that never
  // finished actually cost, and `budget.rebuild` is the ONLY sanctioned lowering
  // of a spend counter anywhere in the product. An unaudited lowering would be
  // indistinguishable from the accounting bug this whole subsystem exists to
  // prevent, which is exactly why it is written down.
  "budget.hold_resolve",
  "budget.rebuild",
  "agent.break_glass",
  "owner.set",
  "owner.publish",
  "owner.verify",
  // The asserted company register line. Separate actions from owner.set because
  // it is a separate claim with a separate strength — see db/migrations/0048.
  "owner.company.set",
  "owner.company.clear",
  // The operator's own identity. `profile.publish` and `profile.handle` are the
  // two that matter to a reader of this trail: one changes what a stranger can
  // see, and the other permanently consumes a handle out of a global namespace.
  "profile.update",
  "profile.handle",
  "profile.publish",
  "profile.avatar",
  "profile.avatar_removed",
  // Listing one agent publicly. Distinct from profile.publish: this is the
  // second, independent opt-in, and an audit trail that conflated them could
  // not answer "when did this agent become visible to strangers".
  "agent.publish",
  // Which non-LLM API calls an agent may make with the tenant's token (0074).
  // It widens or narrows what a credential can reach, like a scope edit.
  "agent.service_rules",
  // Which Claude Code tools an agent may run on a Pro/Max login (0085). Counts by
  // effect only: the patterns can name private hosts and files.
  "agent.tool_rules",
  // The owner letting a paused agent go on for an hour, or keeping it paused
  // (1.6.0, the soft pause line). The line itself is an agent.update.
  "agent.pause_lift",
  // The owner ending an injection-guard hold early (Phase 2). Says only whether
  // there was one: never what was found.
  "agent.injection_clear",
  // Idea 13: the owner's decision on a memory review, and changes to memory custody itself.
  "agent.memory_review_decide",
  "agent.memory_custody_set",
  // The owner's yes or no to one service call under an "Ask me first" rule,
  // given in the dashboard. (A Telegram tap leaves the call's own audit row.)
  "approval.decide",
  "apikey.create",
  "apikey.revoke",
  // A control key lowered to read by its own holder (review C-01: what
  // `passcontrol login` leaves on disk). Only ever down; write is never granted here.
  "apikey.downgrade",
  // The workspace's stated key-custody expectation. In the trail because it is
  // a policy statement other people are held to — and NOT because it enforces
  // anything: it gates no call and appears on no receipt. See migration 0051.
  "workspace.key_custody_expectation",
  // Where the workspace's own alerts go, which kinds, or that they were removed
  // (0078). In the trail because silencing alerts is what an intruder does
  // first. The metadata holds the service and a hint, NEVER the webhook URL:
  // the URL is a credential and lives only in Vault.
  "workspace.alerts",
  "mfa.enroll",
  "mfa.disable",
  // Taking a portable copy of the workspace configuration, and restoring one.
  // `workspace.export` is written by BOTH the dashboard route and the
  // control-plane read endpoint, because the Recovery panel reads the newest one
  // back as "Last export" — a CLI export that wrote no row would leave the panel
  // quietly claiming the operator has never taken one.
  //
  // Both strings have to be HERE or they do nothing at all: buildAuditRecord
  // throws on an action outside this list and recordAdminAction swallows that
  // throw, so a missing entry writes no row, raises nothing, and looks exactly
  // like a workspace nobody has ever exported.
  "workspace.export",
  "workspace.import",
  // A problem report was filed, and an operator's triage decision on one. The
  // reporter's own id owns the first; the OPERATOR's id owns the second, so the
  // trail says who acted rather than who was acted upon. Neither carries the
  // report's text — see the metadata rule above; the body lives in one column
  // in one table, not copied into a trail the control API serves.
  "problem.report",
  "problem.triage",
  // `passcontrol login` — an operator approved or refused a CLI device flow.
  // The approve row is the paper trail for a WRITE-scoped control-plane key that
  // was minted without anyone visiting the Settings form, so it matters more than
  // its neighbours, not less. Neither row carries the user_code or the token: the
  // code is a live credential handle for its 600s and the token is a credential
  // outright. `prefix` is what makes the key identifiable in Settings afterwards.
  "cli.device.approve",
  "cli.device.deny",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const TARGET_TYPE_MAX = 40;
const TARGET_ID_MAX = 200;

/**
 * ── Audit metadata is not a log line ────────────────────────────────────────
 *
 * Metadata used to go through seclog's `sanitizeValue`, whose 256-character
 * bound is a log-INJECTION control for a one-line stdout surface. Metadata is
 * not that: it is structured JSON in a jsonb column, and the capability writers
 * stringify whole scope / fallback / policy documents into it. The log bound cut
 * those mid-JSON, admin_audit is append-only, and no reader could recover them —
 * the row then read as if the change predated the record of previous values.
 *
 * So the audit side keeps its own bound. Two things decide the number, and both
 * are written down here because a bare constant with no reasoning is exactly how
 * the 256 got in.
 *
 * FIRST: it must be a size an INSERT can actually carry. A row holds two
 * snapshots — `from` and `to` — so the per-value bound is half a row budget, not
 * a value budget. Sized generously (256 KiB per value) the fix made the worst
 * case WORSE: a pathological save becomes a ~410 KB insert, `recordAdminAction`
 * swallows a failed insert, and the row would vanish entirely where before it
 * merely arrived cut. No row is worse than a damaged row on the one surface
 * whose job is the record. 64 KiB of snapshot per row sits an order of magnitude
 * below the smallest request-body limit anything on this path imposes, so
 * "will it insert" stops being a question worth asking.
 *
 * SECOND: it must still hold a real document. `LIMITS` permits 20 scope entries
 * x 50 model patterns = 1,000 patterns, and at the length real identifiers run
 * ("claude-sonnet-4-20250514" is 24 characters) that entire ceiling serialises
 * to roughly 28 KB — inside 32 KiB, so an operator using every slot the product
 * sells them keeps their snapshot. Only a document of near-maximum 200-character
 * patterns exceeds it, and a policy document has no count bound at all
 * (`parsePolicy` limits pattern length, not how many rules). Those are DECLINED,
 * explicitly, with the marker below — the operator reads "too large to record"
 * instead of a cut string that still looks like data, or a row that never
 * arrived.
 */
const AUDIT_ROW_SNAPSHOT_BUDGET = 64 * 1024;
/** `from` and `to`: the two snapshot values one capability-change row carries. */
const SNAPSHOTS_PER_ROW = 2;
export const AUDIT_VALUE_MAX_CHARS = AUDIT_ROW_SNAPSHOT_BUDGET / SNAPSHOTS_PER_ROW;

/**
 * What is stored in place of a value past that ceiling.
 *
 * Never a truncated prefix: a cut string still looks like data to every reader,
 * which is how the original defect stayed invisible. A marker is not a snapshot
 * and cannot be mistaken for one — `lib/audit-history.ts` renders any side it
 * cannot parse as "recorded, but what is stored cannot be read", which is the
 * truth here.
 */
export interface AuditOmission {
  omitted: "too_large";
  chars: number;
}

/**
 * Strip control characters, bound the length, keep the JSON.
 *
 * Control characters are still stripped — an audit value is read back into the
 * dashboard and can reach a log line elsewhere — but note this is a no-op on the
 * values that matter most: `JSON.stringify` escapes control characters, so a
 * snapshot never contains a raw one. Non-strings pass through untouched, as
 * before (booleans, numbers and counts are written by our own code).
 */
export function sanitizeAuditValue(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const clean = v.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ");
  if (clean.length <= AUDIT_VALUE_MAX_CHARS) return clean;
  const omission: AuditOmission = { omitted: "too_large", chars: clean.length };
  return omission;
}

export interface AuditInput {
  userId: string;
  action: AuditAction;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface AuditRecord {
  user_id: string;
  action: AuditAction;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown>;
}

/** Build a sanitized audit row. Throws on an action outside the allowlist. */
export function buildAuditRecord(input: AuditInput): AuditRecord {
  if (!AUDIT_ACTIONS.includes(input.action)) {
    throw new Error(`unknown audit action: ${String(input.action)}`);
  }
  const metadata: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input.metadata ?? {})) metadata[k] = sanitizeAuditValue(v);

  // targetType/targetId keep the log-style treatment deliberately: they are
  // short identifiers (a uuid, the word "agent"), they are what the history
  // query filters on, and a 200-character bound on them is correct.
  const targetType =
    input.targetType != null ? String(sanitizeValue(input.targetType)).slice(0, TARGET_TYPE_MAX) : null;
  const targetId =
    input.targetId != null ? String(sanitizeValue(input.targetId)).slice(0, TARGET_ID_MAX) : null;

  return { user_id: input.userId, action: input.action, target_type: targetType, target_id: targetId, metadata };
}

/**
 * Report a failed audit write without letting the report itself fail anything.
 *
 * The swallow above it is deliberate and stays: an audit write must never break
 * the operator's action. But swallowed and unnoticed are different things, and
 * a console line on an edge function is not something anyone is watching. A row
 * that quietly never lands is the single failure this subsystem cannot afford to
 * be quiet about — the record is the product. Same shape lib/log.ts uses for the
 * same reason, and `.catch` because observability must not become the thing that
 * throws.
 */
async function reportAuditFailure(reason: string, input: AuditInput): Promise<void> {
  await captureError(new Error(reason), {
    route: "lib.audit.recordAdminAction",
    method: "INSERT",
    status: 500,
    // Only allowlisted, non-secret context survives the scrubber. The action and
    // the agent are what makes the alert actionable: which record is missing.
    event: input.action,
    agentId: input.targetType === "agent" && input.targetId ? String(input.targetId) : undefined,
    code: "admin_audit_insert_failed",
  }).catch(() => {});
}

/** Write an admin-action audit row. Best-effort: never throws into the caller's
 *  action; a failed write is logged server-side AND reported. */
export async function recordAdminAction(input: AuditInput): Promise<void> {
  try {
    const record = buildAuditRecord(input);
    const { error } = await serviceClient().from("admin_audit").insert(record);
    if (error) {
      // eslint-disable-next-line no-console
      console.error("[audit] insert failed:", String(sanitizeValue(error.message)));
      await reportAuditFailure("admin audit insert failed", input);
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error("[audit] error:", e instanceof Error ? String(sanitizeValue(e.message)) : "unknown");
    await reportAuditFailure("admin audit write threw", input);
  }
}
