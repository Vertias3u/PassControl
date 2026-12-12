import { PUBLIC_API_META } from "@/lib/public-api";
// The public, signed revocation list.
//
// ── The question it answers ─────────────────────────────────────────────────
//
// A stranger holding a signed receipt can already check the signature against
// /.well-known/jwks.json, entirely offline. What they cannot check is whether
// the passport that signed it was still good at that moment. /verify answers
// that for one id you already know, live, by asking us. This answers it for
// every dead key at once, offline, cached, without asking the tenant — which is
// the missing half of public verification (COMPETITIVE_GAPS.md M4,
// research/passport-key-protection.md §7 item 6).
//
// ── MONOTONICITY decides the contents, not taste ────────────────────────────
//
// A revocation list may gain entries and must never lose one. A verifier caches
// it; an entry that disappears silently converts "this key was dead" back into
// "this key was fine", and the verifier has no way to notice. So only
// PERMANENT deaths are eligible:
//
//   revoked   `agents.status` goes to 'revoked' and never comes back — the
//             revoke path is terminal by construction (lib/fleet.ts).
//   rotated   a retired key stops working when its grace window closes and is
//             never reinstated: the column is cleared afterwards, and 0101's
//             tombstone keeps the key reserved.
//
// SUSPENSION IS EXCLUDED because it is reversible: suspend on Monday, resume on
// Tuesday, and the entry would have to be withdrawn. That argument settles it on
// correctness alone, before any question of disclosure — which is why it leads.
// The disclosure argument points the same way and is worth stating too: a
// pollable public feed of every suspension across every tenant is an incident
// timeline, and §5 of the brief forbids publishing kill-switch state for the
// same reason. KILL STATE HAS NO REPRESENTATION HERE AT ALL. It lives in Redis,
// is read per request, and is reversible at two levels.
//
// EXPIRY IS ALSO EXCLUDED, and for a different reason: it is not a revocation.
// Every live passport has an expiry, so enumerating them would make the list
// unbounded and would mix "retired on schedule" with "killed". The verifier
// still needs it — `covers.excludes` says so in the signed payload, and the
// place to get it is GET /api/verify/<passportId>, which publishes `expiresAt`
// and, for a key retired by rotation, its `retired.notValidAfter`. That is the
// live half of the same question; this document is the historical half.
//
// ── Where the timestamps come from ──────────────────────────────────────────
//
// Two sources, and the earliest instant wins. The tombstones (0101) are the
// durable one: triggers write them in the transaction of the death, they are
// append-only, and account deletion does not reach them. public.admin_audit is
// still read because it records WHEN THE OPERATOR ACTED, but it cannot carry
// monotonicity alone: its write is best-effort and it cascades with the account.
//
// ── Delegations (P2.4, 2026-10-10) ──────────────────────────────────────────
//
// A worker's receipt (Bet D) is signed under the root passport (`sub`) and lists
// every delegation link it ran under (`dc[].dlg`). Two more permanent deaths reach it,
// in their own arrays so a verifier written for `entries` reads it exactly as before.
// BOTH ARE SCOPED TO A ROOT PASSPORT `id`, and a verifier matches the receipt's `sub`
// as well as the jti: a delegator picks its own jti and an owner may revoke one never
// seen, so a bare jti names nobody, and an unscoped entry would let one tenant get this
// instance to sign "another tenant's delegation is dead".
//
//   delegations           one jti its owner revoked: calls under that link of a chain
//                         rooted in passport `id`, or any link below it, are not valid
//                         after `notValidAfter`.
//   delegationWatermarks  "revoke everything before now": every delegation rooted in
//                         passport `id` and issued at or before `issuedAtOrBefore`
//                         stopped being valid at `notValidAfter` (the gateway compares
//                         link iat <= watermark). The column only moves forward, but
//                         its CURRENT value would erase an earlier raise, so each raise
//                         is its own entry.
//
// Both come from the audit row written when the owner acted (`agent.delegation_revoke`)
// and from 0101's tombstones, each under the passport ids recorded then; reading the
// agent's keys now would let a later rotation rewrite a published entry.
//
// A revocation the gateway could not copy to Redis at once lets a worker call for up
// to a visa lifetime (5 minutes) after `notValidAfter`; such a receipt was issued after
// its delegation was revoked, which is what this list then says.
import type { SupabaseClient } from "@supabase/supabase-js";

import { rateLimit } from "@/lib/ratelimit";

export const REVOCATION_LIST_FORMAT = "passcontrol.revocations";
export const REVOCATION_LIST_VERSION = 2;
export const LEGACY_REVOCATION_LIST_VERSION = 1;
export const REVOCATION_LIST_MAX_BYTES = 1_048_576;

export const PASS_REVOCATIONS_FORMAT = "passcontrol.pass-revocations";
export const PASS_REVOCATIONS_TYP = "passcontrol-pass-revocations+jws";

/** JWS `typ`, so a revocation list can never be verified as a receipt. */
export const REVOCATION_LIST_TYP = "passcontrol-crl+jws";

/**
 * The only audit actions that may put an entry in this document.
 *
 * Exported so a test can pin it against AUDIT_ACTIONS: `covers.excludes` is a
 * hand-written array, and without that pin a future reversible agent state
 * could be added to the trail while this list kept advertising the same three
 * exclusions — silently publishing it, or silently not. The action decides,
 * never the metadata shape.
 */
export const REVOCATION_SOURCE_ACTIONS = ["agent.revoke", "agent.update", "agent.delegation_revoke"] as const;

/** The audit action whose `all: true` rows are delegation watermark raises (P2.4). */
export const DELEGATION_REVOCATION_ACTION = "agent.delegation_revoke";

/** A delegation link's jti, as 0081's CHECK constraint holds it. */
const DELEGATION_JTI = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Unauthenticated, and on a self-hosted instance there is no CDN in front of it
 * to absorb repeats — so the limiter lives INSIDE the loader, exactly as
 * lookupPublicPassport does it, and a caller cannot forget to throttle a read
 * it does not perform itself. Generous: the document is cacheable for 300s, so
 * a well-behaved verifier needs one fetch per window, not thirty.
 */
export const REVOCATION_LIST_LIMIT = 30;
export const REVOCATION_LIST_WINDOW_SECONDS = 60;

/** One passport public key that stopped being valid, and when. */
export interface RevocationEntry {
  id: string;
  /** ISO instant. The key is valid up to and including this moment, never after. */
  notValidAfter: string;
}

/**
 * What the list enumerates, and — the load-bearing half — what it does not.
 *
 * A verifier that reads "absent from the list" as "was valid" has drawn a
 * conclusion this document cannot support: an expired passport is absent and was
 * not valid. Saying so inside the SIGNED payload rather than in documentation
 * means a verifier cannot receive the list without also receiving its limits.
 */
export interface RevocationListCoverage {
  includes: ["revoked", "rotated", "delegation_revoked", "delegation_watermark"];
  excludes: string[];
}

/** One delegation link its owner revoked, under one root passport (P2.4). */
export interface DelegationRevocationEntry {
  /** The root passport id: a worker receipt's `sub`. */
  id: string;
  jti: string;
  /** ISO instant. Calls under this link, or any link below it, are not valid after it. */
  notValidAfter: string;
}

/** One raise of an agent's delegation watermark, under one root passport (P2.4). */
export interface DelegationWatermarkEntry {
  /** The root passport id: a worker receipt's `sub`. */
  id: string;
  /** ISO instant. Delegations whose link `iat` is at or before this are dead... */
  issuedAtOrBefore: string;
  /** ...from this instant on. */
  notValidAfter: string;
}


export interface RevocationListClaims {
  apiVersion: typeof PUBLIC_API_META.apiVersion;
  notPermission: typeof PUBLIC_API_META.notPermission;
  // Indexed so the claims satisfy signCompactJws's Record<string, unknown>
  // without a cast at the call site. Every member is still named below — the
  // index signature widens the type, it does not open the document.
  [claim: string]: unknown;
  iss: string;
  /** Seconds. Signed, so an old list cannot be replayed to hide a later entry. */
  iat: number;
  fmt: typeof REVOCATION_LIST_FORMAT;
  v: typeof LEGACY_REVOCATION_LIST_VERSION | typeof REVOCATION_LIST_VERSION;
  covers: RevocationListCoverage;
  entries: RevocationEntry[];
  delegations: DelegationRevocationEntry[];
  delegationWatermarks: DelegationWatermarkEntry[];
  passRevocations?: string;
}

/** The audit shape this module reads. Deliberately narrow. */
export interface RevocationAuditRow {
  action: string;
  target_id: string | null;
  created_at: string;
  metadata: Record<string, unknown> | null;
}

export interface RevocationAgentRow {
  id: string;
  passport_pubkey: string | null;
}

/** 0101's durable records. They name no account and no agent. */
export interface PassportTombstoneRow {
  passport_pubkey: string;
  not_valid_after: string;
}
export interface DelegationTombstoneRow {
  passport_pubkey: string;
  jti: string;
  revoked_at: string;
}
export interface WatermarkTombstoneRow {
  passport_pubkey: string;
  valid_after: string;
}

export type RevocationLoadResult =
  | {
      ok: true;
      entries: RevocationEntry[];
      delegations: DelegationRevocationEntry[];
      delegationWatermarks: DelegationWatermarkEntry[];
    }
  | { ok: false; reason: "throttled" | "unavailable" };

function instant(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/**
 * Fold the audit trail into a list of dead keys.
 *
 * Every rejection below is a DROP, never a guess. An incomplete list is a state
 * `covers` already tells the verifier to expect; an invented entry is a false
 * statement about somebody's identity, and this document is signed.
 */
export function buildRevocationEntries(
  rows: RevocationAuditRow[],
  agents: RevocationAgentRow[],
  tombstones: PassportTombstoneRow[] = []
): RevocationEntry[] {
  const passportOf = new Map(agents.map((agent) => [agent.id, agent.passport_pubkey]));
  // Earliest death wins. A key rotated out with a grace window that was then
  // cut short by revoking the agent really stopped at the revocation; taking the
  // later timestamp would vouch for a window the gateway was already refusing.
  const deaths = new Map<string, string>();

  const record = (id: string | null | undefined, at: string | null) => {
    if (!id || !at) return;
    const known = deaths.get(id);
    if (!known || at < known) deaths.set(id, at);
  };

  for (const tombstone of tombstones) record(tombstone.passport_pubkey, instant(tombstone.not_valid_after));

  for (const row of rows) {
    // The ACTION decides, never the metadata shape — a rotation-shaped payload
    // written under some other action must not produce an entry.
    if (!(REVOCATION_SOURCE_ACTIONS as readonly string[]).includes(row.action)) continue;
    // A delegation watermark kills delegations, never the passport: buildDelegationRevocations.
    if (row.action === DELEGATION_REVOCATION_ACTION) continue;
    if (row.action === "agent.revoke") {
      // Revocation is immediate and fail-closed: lib/fleet.ts suspends and
      // purges before the terminal row write, so the key is dead from the
      // moment the operator acted, not from some later reconciliation.
      record(passportOf.get(row.target_id ?? "") ?? null, instant(row.created_at));
      continue;
    }
    if (row.action === "agent.update" && row.metadata?.rotated === true) {
      // `from` is the retired key. A rotation recorded before that field
      // existed is skipped: the reconcile sweep clears the column once the
      // grace window closes, so nothing anywhere still holds the id.
      const from = typeof row.metadata.from === "string" ? row.metadata.from : null;
      record(from, instant(row.metadata.previous_valid_until));
    }
  }

  // Sorted so the same state serialises to the same bytes on every fetch — a
  // document whose signature changes for no reason defeats caching and looks
  // like tampering to anyone diffing it.
  return [...deaths.entries()]
    .map(([id, notValidAfter]) => ({ id, notValidAfter }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

const byString = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** The passport ids an audit row recorded, keeping only well-formed strings. */
function recordedPassports(meta: Record<string, unknown>): string[] | null {
  if (!Array.isArray(meta.passports)) return null;
  return meta.passports.filter((id): id is string => typeof id === "string" && id.length > 0);
}

/**
 * Fold `agent.delegation_revoke` audit rows into the list's two delegation arrays
 * (P2.4). The same rule as buildRevocationEntries: every rejection is a DROP, never a
 * guess, and a row that recorded no passports names nobody, so it is dropped.
 */
export function buildDelegationRevocations(
  audit: RevocationAuditRow[],
  tombstones: DelegationTombstoneRow[] = [],
  watermarks: WatermarkTombstoneRow[] = []
): { delegations: DelegationRevocationEntry[]; delegationWatermarks: DelegationWatermarkEntry[] } {
  const jtis = new Map<string, DelegationRevocationEntry>();
  const raises = new Map<string, DelegationWatermarkEntry>();
  // Earliest record wins for one passport's jti, as for a passport.
  const revoke = (id: string, jti: string, at: string) => {
    const key = `${id}\u0000${jti}`;
    const known = jtis.get(key);
    if (!known || at < known.notValidAfter) jtis.set(key, { id, jti, notValidAfter: at });
  };
  // Every raise is kept: a later one does not stand in for an earlier one.
  const raise = (id: string, at: string) =>
    raises.set(`${id}\u0000${at}`, { id, issuedAtOrBefore: at, notValidAfter: at });

  for (const row of tombstones) {
    const at = instant(row.revoked_at);
    if (row.passport_pubkey && DELEGATION_JTI.test(row.jti) && at) revoke(row.passport_pubkey, row.jti, at);
  }
  for (const row of watermarks) {
    const at = instant(row.valid_after);
    if (row.passport_pubkey && at) raise(row.passport_pubkey, at);
  }
  for (const row of audit) {
    if (row.action !== DELEGATION_REVOCATION_ACTION) continue;
    const meta = row.metadata;
    if (!meta) continue;
    const passports = recordedPassports(meta);
    if (!passports) continue;
    if (meta.all === true) {
      const at = instant(meta.valid_after);
      if (!at) continue;
      for (const id of passports) raise(id, at);
    } else if (meta.all === false) {
      const at = instant(row.created_at);
      if (typeof meta.jti !== "string" || !DELEGATION_JTI.test(meta.jti) || !at) continue;
      for (const id of passports) revoke(id, meta.jti, at);
    }
  }
  return {
    delegations: [...jtis.values()].sort((l, r) => byString(l.id, r.id) || byString(l.jti, r.jti)),
    delegationWatermarks: [...raises.values()].sort(
      (l, r) => byString(l.id, r.id) || byString(l.issuedAtOrBefore, r.issuedAtOrBefore)
    ),
  };
}

export function buildRevocationListClaims(input: {
  issuer: string;
  entries: RevocationEntry[];
  delegations?: DelegationRevocationEntry[];
  delegationWatermarks?: DelegationWatermarkEntry[];
  generatedAt?: number;
  version?: RevocationListClaims["v"];
}): RevocationListClaims {
  const v = input.version ?? LEGACY_REVOCATION_LIST_VERSION;
  const pq = v === REVOCATION_LIST_VERSION;
  return {
    ...PUBLIC_API_META,
    iss: input.issuer,
    iat: Math.floor((input.generatedAt ?? Date.now()) / 1000),
    fmt: REVOCATION_LIST_FORMAT,
    v,
    covers: {
      includes: ["revoked", "rotated", "delegation_revoked", "delegation_watermark"],
      // Named individually rather than as prose. `expired` is the one a verifier
      // most needs: expiry is not a revocation, so an expired passport is absent
      // from this list and was not valid — check it on /verify.
      excludes: ["expired", "suspended", "kill_switch", ...(pq ? ["pass_revoked"] : [])],
    },
    entries: input.entries,
    delegations: input.delegations ?? [],
    delegationWatermarks: input.delegationWatermarks ?? [],
    ...(pq ? { passRevocations: `${input.issuer}/agents/{passport}/revocations` } : {}),
  };
}

const PAGE_SIZE = 1000;
const OWNERSHIP_BATCH_SIZE = 200;

type PagedQuery = {
  gt(column: string, value: string | number): PagedQuery;
  order(column: string, options: { ascending: true }): PagedQuery;
  limit(count: number): PromiseLike<{ data: unknown; error: unknown }>;
};

/**
 * Follow one read to its last row.
 *
 * PostgREST cuts every select at the project's max-rows and reports no error, so
 * a single select is not "every row". Two details carry the guarantee:
 *   · the cursor is the primary key, not an offset, so a row deleted between two
 *     pages (account deletion cascades) cannot shift another row out of the list;
 *   · only an EMPTY page ends the read. A short page proves nothing on an
 *     instance whose max-rows is set below PAGE_SIZE.
 * Order does not matter to either builder: earliest wins, and both sort.
 * A failed page fails the whole read. There is no partial answer.
 */
async function readToEnd(
  query: () => unknown,
  cursorColumn = "id",
  cursorType: "string" | "number" = "string",
): Promise<{ data: unknown[]; error: unknown }> {
  const data: unknown[] = [];
  let after: string | number | null = null;
  for (;;) {
    const base = query() as PagedQuery;
    const scoped: PagedQuery = after === null ? base : base.gt(cursorColumn, after);
    const page: { data: unknown; error: unknown } = await scoped.order(cursorColumn, { ascending: true }).limit(PAGE_SIZE);
    if (page.error || !Array.isArray(page.data)) return { data: [], error: page.error ?? "unreadable_page" };
    if (page.data.length === 0) return { data, error: null };
    const last: unknown = (page.data[page.data.length - 1] as Record<string, unknown>)[cursorColumn];
    // A cursor that does not advance would loop forever or repeat a page.
    const valid = cursorType === "string" ? typeof last === "string" && last.length > 0
      : typeof last === "number" && Number.isSafeInteger(last);
    if (!valid || last === after) return { data: [], error: "cursor_stalled" };
    for (const row of page.data) data.push(row);
    after = last as string | number;
  }
}

/**
 * Read every dead key on this instance.
 *
 * Cross-tenant by construction — a public list is not scoped to anyone — so it
 * takes the service-role client and selects only revocation and ownership evidence.
 * Nothing here reads a name, a budget, a scope, or a user id.
 *
 * ── Every filter below is a cost control, not a tidy-up ──────────────────────
 *
 * This endpoint is unauthenticated and, on a self-hosted instance, uncached. An
 * unbounded scan per request would be a free amplification primitive against
 * the tenant database of an identity product. So:
 *
 *   · revocations and rotations are two narrow queries, not one broad one.
 *     `agent.update` is written on every budget, scope, expiry and mode change,
 *     so that table grows with ordinary use — filtering `metadata->>rotated`
 *     server-side keeps the handful of rows that can produce an entry instead
 *     of fetching all of them to discard almost all of them.
 *   · ownership is read only for the agent ids named by those audit rows, in
 *     small batches, rather than scanning the whole fleet on every request.
 *   · the tombstone tables hold nothing but what is published, so they are read whole.
 *
 * Narrow is not short: each read is followed to its end (readToEnd below).
 */
export async function loadRevocationEntries(
  db: Pick<SupabaseClient, "from">,
  clientIp: string
): Promise<RevocationLoadResult> {
  // Fails CLOSED: this public lookup's only throttle is Redis, so an unreadable limiter
  // must not hand the database to anyone (owner decision 2026-11-25, Codex b5 #2).
  const limit = await rateLimit(
    `revocations:${clientIp}`,
    REVOCATION_LIST_LIMIT,
    REVOCATION_LIST_WINDOW_SECONDS,
    { failClosed: true }
  );
  if (limit.unreadable) return { ok: false, reason: "unavailable" };
  if (!limit.success) return { ok: false, reason: "throttled" };

  // `id` is the paging cursor. Neither builder publishes it.
  const columns = "id, action, target_id, created_at, metadata";
  const [revocations, rotations, delegationRevokes, dead, deadLinks, deadBefore] = await Promise.all([
    readToEnd(() => db
      .from("admin_audit")
      .select(columns)
      .eq("action", "agent.revoke")
      .eq("target_type", "agent")),
    readToEnd(() => db
      .from("admin_audit")
      .select(columns)
      .eq("action", "agent.update")
      // The retired key is carried in the metadata, so this is the only shape
      // that can yield an entry. A rotation predating that field is filtered
      // out here rather than fetched and dropped later.
      .eq("metadata->>rotated", "true")),
    // P2.4: both kinds of delegation revocation, each with the passports it covered.
    // It grows with revocations only, like the agent.revoke read above.
    readToEnd(() => db
      .from("admin_audit")
      .select(columns)
      .eq("action", DELEGATION_REVOCATION_ACTION)
      .eq("target_type", "agent")),
    // 0101: what outlives the account, and any audit write that was lost.
    readToEnd(() => db.from("passport_tombstones").select("id, passport_pubkey, not_valid_after")),
    readToEnd(() => db.from("delegation_tombstones").select("id, passport_pubkey, jti, revoked_at")),
    readToEnd(() => db.from("delegation_watermark_tombstones").select("id, passport_pubkey, valid_after")),
  ]);

  // A partial list is worse than no list: a verifier cannot tell a short answer
  // from a complete one, and would read a missing entry as "still valid".
  if (
    revocations.error || rotations.error || delegationRevokes.error ||
    dead.error || deadLinks.error || deadBefore.error
  ) {
    return { ok: false, reason: "unavailable" };
  }

  const targetIds = [...new Set(
    [...revocations.data, ...rotations.data, ...delegationRevokes.data]
      .map(raw => (raw as RevocationAuditRow).target_id)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
  )];
  const agents: { data: unknown[] } = { data: [] };
  for (let offset = 0; offset < targetIds.length; offset += OWNERSHIP_BATCH_SIZE) {
    const batch = targetIds.slice(offset, offset + OWNERSHIP_BATCH_SIZE);
    // Still page each batch: a self-hosted PostgREST cap can be below 200.
    const page = await readToEnd(() => db.from("agents")
      .select("id, passport_pubkey, passport_owned_at, previous_passport_pubkey, previous_owned")
      .in("id", batch));
    if (page.error) return { ok: false, reason: "unavailable" };
    agents.data.push(...page.data);
  }

  // Only evidence for this same agent and key can authorize an audit entry.
  // Swept/deleted keys are covered by owned-only tombstones, not by guessing
  // ownership from a different account that later registered the public key.
  const owned = new Map<string, Set<string>>();
  for (const raw of agents.data) {
    const a = raw as RevocationAgentRow & { passport_owned_at?: string | null; previous_passport_pubkey?: string | null; previous_owned?: boolean };
    const keys = new Set<string>();
    if (a.passport_pubkey && a.passport_owned_at) keys.add(a.passport_pubkey);
    if (a.previous_passport_pubkey && a.previous_owned) keys.add(a.previous_passport_pubkey);
    owned.set(a.id, keys);
  }
  const ownedAgents = (agents.data as RevocationAgentRow[]).filter(a => a.passport_pubkey && owned.get(a.id)?.has(a.passport_pubkey));
  const ownedRotations = (rotations.data as RevocationAuditRow[]).filter(r =>
    typeof r.metadata?.from === "string" && owned.get(r.target_id ?? "")?.has(r.metadata.from));
  const ownedDelegations = (delegationRevokes.data as RevocationAuditRow[]).map(r => ({
    ...r, metadata: { ...r.metadata, passports: (recordedPassports(r.metadata ?? {}) ?? []).filter(k => owned.get(r.target_id ?? "")?.has(k)) },
  }));

  return {
    ok: true,
    ...buildDelegationRevocations(
      ownedDelegations,
      deadLinks.data as DelegationTombstoneRow[],
      deadBefore.data as WatermarkTombstoneRow[]
    ),
    entries: buildRevocationEntries(
      [
        ...((revocations.data ?? []) as RevocationAuditRow[]),
        ...ownedRotations,
      ],
      ownedAgents,
      dead.data as PassportTombstoneRow[]
    ),
  };
}
