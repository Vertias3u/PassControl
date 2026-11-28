// One attempt, one durable record of what it reserved.
//
// ── The problem this replaces ────────────────────────────────────────────────
//
// The gateway used to hold money in two per-request marker keys with a TTL, and
// every consumer of that reservation guessed at the rest. Three defects fell out
// of the same root:
//
//   * The reconcile cron `SET` `spent:` from a lagged RPC total, erasing live
//     spend settled inside the lag window, and rebuilt `reserved:` from a
//     non-atomic SCAN+MGET that raced concurrent reservations.
//   * Settlement ran as a raw pipeline with nothing keyed on the attempt, while
//     `Redis.fromEnv()` took @upstash/redis's default `retries ?? 5` (now one,
//     `REDIS_RETRY` in redis.ts) — so a fetch that threw AFTER the server had
//     executed replayed the whole delta.
//   * A stream that broke after delivering content settled at zero, refunding
//     the entire hold for tokens the provider had actually generated.
//
// ── The rule that replaces them ─────────────────────────────────────────────
//
// EVERY TRANSITION IS ONE LUA EVAL, IDEMPOTENT ON THE ATTEMPT ID. That is the
// whole design. Redis executes a script atomically, so a transition cannot
// interleave with another; keying it on the attempt makes a replay a no-op
// rather than a second delta; and computing the release from the STORED estimate
// means settlement can no longer be handed an estimate that disagrees with what
// was actually reserved.
//
// AN OPEN HOLD NEVER EXPIRES. Expiry must never be the thing that releases
// money — self-heal-by-expiry *was* the bug. A hold gets a TTL only once it is
// terminal, and then only so that a replayed settle reads as "already settled"
// rather than as a settle against a hold that never existed. 900s is far past
// any transport retry or `waitUntil` window.
//
// The counters `spent:` / `reserved:` are written here and, for `spent:` only,
// by the monotone raise in lib/reconcile.ts. Nothing else may SET them. That is
// why `getSpent`/`setSpent`/`setReserved` are gone rather than kept "just in
// case": they were the non-atomic escape hatches this module exists to close.
import type { Redis } from "@upstash/redis";
import { redis } from "./redis";
import { serviceClient } from "../supabase";
import { periodKeys, type PeriodKind, type PeriodLimit } from "../period";

/**
 * The client a call should use.
 *
 * The hot path always wants the shared one. `runReconcile` is handed a client by
 * its caller so the cron stays testable, and passing it through keeps that
 * contract honest rather than having one function in the module quietly reach
 * for a different connection than the one it was given.
 */
type Client = Pick<Redis, "eval" | "zcard" | "mget" | "pipeline">;
const on = (client?: Client): Client => client ?? redis();

/**
 * How long a terminal hold's record survives, so a replayed settle is LEGIBLE.
 *
 * This is not a release mechanism and must never become one. It exists so that
 * a settle arriving twice — a transport retry, a re-run `waitUntil` — finds the
 * record and returns "already settled" instead of finding nothing and being
 * indistinguishable from a settle against an attempt that never opened. The
 * latter is an anomaly worth counting; the former is routine.
 */
export const HOLD_TOMBSTONE_TTL_S = 900;

/**
 * How many open holds one rebuild reads. Only the seed branch depends on the
 * sum being complete, and an agent with this many abandoned attempts has a
 * problem a rebuild is not the answer to.
 */
export const REBUILD_HOLD_SCAN_LIMIT = 1000;

export class TooManyOpenHoldsError extends Error {
  constructor(limit: number) {
    super(`budget rebuild refused: too many open holds (more than ${limit}); no counters written`);
    this.name = "TooManyOpenHoldsError";
  }
}

const k = {
  reserved: (agid: string) => `reserved:${agid}`,
  spent: (agid: string) => `spent:${agid}`,
  reservedCost: (agid: string) => `reserved_cost:${agid}`,
  spentCost: (agid: string) => `spent_cost:${agid}`,
  hold: (agid: string, attemptId: string) => `hold:${agid}:${attemptId}`,
  holds: (agid: string) => `holds:${agid}`,
  epoch: (agid: string) => `epoch:${agid}`,
  /**
   * The ACCOUNTING FORMAT TAG. Present only on state written by a version that
   * seeds all four counters at mint.
   *
   * Without it a missing counter is undecidable: `reserved:` is created by
   * INCRBY on the first successful open, so an agent that minted and was then
   * refused by its cap legitimately has none — and refusing that agent would
   * brick it forever. The tag is what lets "this counter was never written" be
   * told apart from "this counter was lost".
   */
  fmt: (agid: string) => `acctfmt:${agid}`,
  /**
   * THE PERIOD SNAPSHOT (K1, migration 0073). A hash: `ep` the generation it
   * belongs to, `pk` the period it describes ("d:2026-09-26" / "m:2026-09"),
   * `bc` the value of `spent_cost:` when that period began, `cap` the periodic
   * limit last enforced, in micro-cents.
   *
   * NOT A SECOND COUNTER. Period usage is derived — `spent_cost − bc`, plus the
   * reservations in flight — from the one cumulative counter every transition
   * already moves atomically, so nothing here can drift from it. See
   * `periodLimit` on openHold for the rules.
   */
  pbase: (agid: string) => `pbase:${agid}`,
  /** C(b): new sub-ledgers opened this hour, for the bound on declared ids. */
  slnew: (agid: string, hour: number) => `slnew:${agid}:${hour}`,
};

// ── C(b): a dollar cap per sub-agent per session ────────────────────────────
//
// One SUB-LEDGER per (agent, declared session, declared sub-agent): a hash with
// `r` (reserved µ¢) and `s` (spent µ¢). OPEN_LUA checks it and reserves on it in
// the same eval as the agent's own hold, all-or-nothing, and stamps its key on
// the hold (`sl`), so settle moves exactly that key whatever a caller says later
// (plans/delegation-design.md §7, owner 2026-10-10).
//
// A MISSING LEDGER READS AS ZERO, deliberately and unlike the agent's counters,
// which refuse when lost. The ids are DECLARED by the client: a fresh ledger is
// always one new id away, so this is a guard rail against a misbehaving model,
// not a boundary against a lying process, and the agent's own limits stay the
// hard ones. Settle never recreates a missing ledger (an INCRBY on a missing key
// would write a negative reservation). Because the ids are declared, the number
// of NEW ledgers an agent may open per hour is bounded too: keys and commands are
// both metered on the free tier.

/** A sub-ledger idles out after this long without a call. A new one starts at zero. */
export const SUBAGENT_LEDGER_TTL_S = 24 * 3600;
/** New sub-ledgers one agent may open per hour. Generous: Claude Code spawns tens. */
export const SUBAGENT_NEW_LEDGERS_PER_HOUR = 200;
/** The declared-id rule (lib/client-lineage.ts DECLARED); nothing else becomes a key. */
const DECLARED_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function subLedgerKey(agentId: string, session: string, subAgent: string): string {
  if (!DECLARED_ID.test(session) || !DECLARED_ID.test(subAgent)) throw new Error("invalid_declared_id");
  // '%' is outside DECLARED_ID, so escaping delimiters is injective and leaves
  // every colon-free ledger at its existing key across deploys.
  return `sl:${agentId}:${session.replaceAll(":", "%3A")}:${subAgent.replaceAll(":", "%3A")}`;
}

// ── Bet D: a delegation's caps, one ledger per link ─────────────────────────
//
// Same shape as the sub-ledger (`r` reserved, `s` spent, µ¢), checked and moved in
// the same eval as the agent's own hold, all-or-nothing, stamped on the hold (`dl`)
// so settle moves exactly those keys (plans/delegation-design.md §7, §13).
//
// THE OPPOSITE MISSING-LEDGER RULE: a missing delegation ledger REFUSES. The jti is
// signed by the parent's key, not declared, so a worker cannot mint a fresh one; and
// only the first exchange of a link (an insert into delegation_exchanges that CREATED
// the row) creates its ledger. A ledger lost to eviction is therefore never recreated
// at zero, which would hand the worker its whole cap again: the delegation is refused
// until it expires (24 h at most) and the parent delegates anew.

const DELEGATION_JTI = /^[A-Za-z0-9_-]{16,64}$/;
/** A ledger outlives its link by this long, so a call open at expiry still settles. */
export const DELEGATION_LEDGER_GRACE_S = 3600;

export function delegationLedgerKey(agentId: string, jti: string): string {
  if (!DELEGATION_JTI.test(jti)) throw new Error("invalid_delegation_jti");
  return `dl:${agentId}:${jti}`;
}

const CREATE_LEDGER_LUA = `
redis.call('HSETNX', KEYS[1], 'r', '0')
redis.call('HSETNX', KEYS[1], 's', '0')
redis.call('EXPIREAT', KEYS[1], ARGV[1])
return 1
`;

/**
 * Create a link's ledger at zero. ONLY for the exchange whose first-exchange insert
 * created the row; never resets a ledger that exists.
 */
export async function createDelegationLedger(agentId: string, jti: string, expSeconds: number): Promise<void> {
  await redis().eval(CREATE_LEDGER_LUA, [delegationLedgerKey(agentId, jti)], [String(Math.floor(expSeconds) + DELEGATION_LEDGER_GRACE_S)]);
}

// ── Periods (K1) ───────────────────────────────────────────────────────────
// The pure half lives in lib/period.ts, so a caller that mocks this module (the
// proxy's suites all do) still gets real period arithmetic.
export { periodKeys, periodStart, secondsUntilPeriodEnd } from "../period";
export type { PeriodKind, PeriodLimit } from "../period";

/** The only accounting format this build can reason about. */
const ACCT_FORMAT = "1";

/**
 * The hold hash. Short field names because every one of them is written on the
 * hot path, and the meanings live here rather than in the Lua.
 *
 *   st — state: open | settled | released | resolved
 *   et/ec — ESTIMATE, tokens and micro-cents. What was reserved.
 *   kt/kc — KNOWN. What the provider actually reported, as observed.
 *   at/ac — APPLIED. What actually moved into `spent:`.
 *   oc — outcome that closed it.
 *   cr — created, epoch ms.
 *
 * `at`/`ac` are load-bearing rather than redundant: operator resolution computes
 * its delta from the stored record, and without the applied figures ALONGSIDE
 * the estimate the arithmetic is underdetermined — a resolution would have to
 * guess whether a previous transition had already moved money, and guessing
 * wrong double-applies or under-applies.
 */
export type HoldState = "open" | "settled" | "released" | "resolved";

/** Why an attempt ended. Decides what gets applied; see `settle` below. */
export type HoldOutcome =
  /** Usage was reported and the accounting is confirmed complete. */
  | "complete"
  /** The attempt may have been billed and nobody can say for how much. */
  | "usage_unknown"
  /** Provably never sent upstream. Nothing was consumed. */
  | "not_dispatched"
  /** An operator decided, through the control plane. */
  | "resolved";

export interface OpenHoldResult {
  ok: boolean;
  /**
   * `tokens` / `cost` are CAP denials — the agent is out of budget, answered
   * 402. `state` is not: it means the hot-path counters were lost and the
   * gateway declines to invent a starting balance, answered 503. They must
   * never be conflated. An agent told 402 reads it as "I am out of budget" and
   * stops retrying, which is the wrong response to an operator-recoverable
   * infrastructure fault. See the early return in the proxy.
   */
  reason?: "tokens" | "cost" | "state" | "period" | "subagent" | "subagent_ledgers" | "delegation" | "delegation_state";
  /**
   * The agent has a periodic limit and no valid snapshot of when this period
   * began (a new limit, a changed period, a new generation, or a lost key).
   * Nothing was reserved. The caller reads the ledger's spend so far this period
   * and opens again with `periodSeedMicrocents`; it must still persist
   * `epochToPersist` first, exactly as for a denial.
   */
  needsPeriodSeed?: boolean;
  /** With needsPeriodSeed: the spend counter at that reply, to pass back on the retry. */
  periodSeedObservedMicrocents?: number;
  /** On a `delegation` or `delegation_state` refusal: which of `delegation.links` (1-based). */
  link?: number;
  reserved?: number;
  reservedMicrocents?: number;
  /** True when this exact attempt id had already opened — a transport replay. */
  replay?: boolean;
  /**
   * The epoch REDIS NOW HOLDS for this agent, present only while Postgres has
   * not yet recorded that budget state was established. The caller owes Postgres
   * exactly this value — never a freshly generated one.
   *
   * That distinction is the whole point of the field. Two calls can race the
   * first initialisation, and a call can arrive after a mint whose Postgres
   * write was lost; in both cases an epoch already exists and the correct action
   * is to persist THAT. Persisting anything else makes Postgres and Redis
   * disagree permanently, and the next call refuses on a mismatch the operator
   * cannot explain — an agent bricked by its own first request.
   *
   * Until this lands in Postgres a Redis flush for this agent is not detectable.
   * That window is deliberately the one in which the agent has spent nothing,
   * and it closes when the write lands AND the agent-policy cache is purged.
   */
  epochToPersist?: string;
}

export interface SettleResult {
  /** False when the transition was a no-op: a replay, or no hold at all. */
  applied: boolean;
  appliedTokens: number;
  appliedMicrocents: number;
  /**
   * A settle arrived for an attempt with NO hold record at all — not an open
   * one, not a tombstone. Never produces a delta. Worth counting because it
   * means an attempt settled twice more than 900s apart, or settled against an
   * id that never opened, and both say something is wrong upstream of here.
   */
  anomaly?: boolean;
  /** A transition contradicted immutable attempt state and moved no money. */
  conflict?: boolean;
  /**
   * The hold closed, but this agent's counters were gone, so NOTHING was added
   * to them. The charge is still in the audit row and `appliedTokens` /
   * `appliedMicrocents` still say what it was — the debit is deferred to
   * `rebuildBudgetState`, which sums the ledger. Until an operator runs that
   * rebuild the agent cannot open another hold at all, so this is loud and
   * fail-closed rather than silent; it is a page, not a metric.
   */
  degraded?: boolean;
  /** A replay of a hold an operator resolved (not one the gateway settled). */
  operatorResolved?: boolean;
}

// ── open ─────────────────────────────────────────────────────────────────────
//
// KEYS: reserved, spent, reserved_cost, spent_cost, hold, holds, epoch
// ARGV: 1 tokenCap  2 tokenEstimate  3 costCap  4 costEstimate
//       5 attemptId 6 nowMs          7 expectedEpoch  8 dbEstablished
//       9 mintEpoch 10 provider      11 model
//
// `provider` and `model` are WRITTEN AND NEVER READ by any transition. They are
// there for one reader: the operator resolving a hold that no ending ever
// closed. That case has no agent_logs row and therefore no receipt — the row is
// written by the settlement path, which is exactly the path that did not run —
// and the attempt id appears nowhere else in the product. Without these two
// fields the recovery surface hands a human a uuid, a timestamp and two
// estimates, and asks them to find the matching line on a provider's billing
// dashboard. With them it is a lookup.
//
// Returns { code, reservedTokens, reservedCost, liveEpoch }:
//    1 opened   2 replay   -1 token cap   -2 cost cap   -3 budget state lost
//   -4 period snapshot needed (nothing reserved; retry with a ledger seed)
//   -5 periodic limit (K1)
//
// K1 adds KEYS[9] = pbase and ARGV 13–18: periodMode (skip|none|set|unknown),
// periodKind (day|month|''), dayKey, monthKey, periodCap (µ¢, -1 unset) and
// periodSeed (the ledger's spend so far this period in µ¢, or '').
//
// `liveEpoch` is the epoch REDIS ACTUALLY HOLDS, not the one this call offered.
// The caller persists that value and nothing else. Returning the offered mint
// instead was a real defect: on the branch where an epoch already existed but
// Postgres had not recorded it yet, the caller wrote a DIFFERENT uuid to
// Postgres, and every later call then compared that against the live one,
// mismatched, and refused — bricking the agent permanently through an ordinary
// first-init retry.
const OPEN_LUA = `
local tokenCap      = tonumber(ARGV[1])
local tokenEstimate = tonumber(ARGV[2])
local costCap       = tonumber(ARGV[3])
local costEstimate  = tonumber(ARGV[4])
local attemptId     = ARGV[5]
local nowMs         = ARGV[6]
local expectedEpoch = ARGV[7]
local dbEstablished = ARGV[8]
local mintEpoch     = ARGV[9]
local provider      = ARGV[10]
local model         = ARGV[11]
local fmtVersion    = ARGV[12]
local periodMode    = ARGV[13] or 'skip'
local periodKind    = ARGV[14] or ''
local dayKey        = ARGV[15] or ''
local monthKey      = ARGV[16] or ''
local periodCap     = tonumber(ARGV[17] or '-1')
local periodSeed    = ARGV[18] or ''
-- C(b): KEYS[10] the sub-ledger, KEYS[11] this hour's new-ledger counter, only
-- when the call declares a capped sub-agent.
local subCap        = tonumber(ARGV[19] or '-1')
local subKey        = nil
if subCap >= 0 then subKey = KEYS[10] end
local subTtl        = tonumber(ARGV[20] or '0')
local subNewMax     = tonumber(ARGV[21] or '0')
-- Bet D: the chain's ledgers are the LAST dlN keys, their caps ARGV[23..].
local dlN           = tonumber(ARGV[22] or '0')
local dlBase        = #KEYS - dlN

-- Integers as integer strings. A Lua number handed to redis.call is formatted
-- with %.14g, which turns a large micro-cent figure into "1.2345678901234e+14";
-- every value this script WRITES from arithmetic goes through here.
local function istr(x) return string.format('%.0f', x) end
-- Negate as (0 - x), never -x: -0 formats as "-0", which HINCRBY refuses, so a free
-- call (estimate 0) under a sub-agent or delegation cap failed to settle (2026-11-24).

-- BUDGET-STATE CHECK FIRST, before the replay short-circuit. State loss is a
-- fact about the agent, not about this attempt, so it must be answered the same
-- way whether or not this particular attempt has been seen before.
--
-- Only for agents that are actually budgeted; the caller passes
-- dbEstablished = '-' for the rest, and an unbudgeted agent has nothing to
-- enforce and no counters worth protecting.
local epochOut = ''
-- The generation this hold belongs to, stamped onto the record so every later
-- transition can be checked against it. Empty for an unbudgeted agent, which
-- has no generation and nothing to fence.
local holdEpoch = ''
-- One atomic snapshot, reused for presence checks AND cap arithmetic. Nothing
-- escapes this EVAL, so a concurrent reserve/settle cannot change it underneath us.
local balances = redis.call('MGET', KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[7], KEYS[8])
local function present(i)
  if balances[i] ~= false then return true end
  -- MGET returns false for a wrong-type key too. Presence must retain EXISTS
  -- semantics; balance() below retains GET's error IF this path reads it.
  return redis.call('EXISTS', KEYS[i]) == 1
end
local function fmt()
  if balances[6] == false then return redis.call('GET', KEYS[8]) end
  return balances[6]
end
local initialized = false
if dbEstablished ~= '-' then
  local liveEpoch = balances[5]
  if liveEpoch == false then liveEpoch = redis.call('GET', KEYS[7]) end
  if dbEstablished == '1' then
    -- Postgres says counters for this agent were established once. So an absent
    -- or disagreeing epoch means they were LOST, and re-seeding from any mirror
    -- would hand back the difference as spendable capacity. Refuse instead; an
    -- operator rebuilds from the audit trail, which is authoritative.
    if liveEpoch == false or liveEpoch ~= expectedEpoch then
      return {-3, 0, 0, ''}
    end
    -- The epoch agreeing proves the generation, not the counters. Eviction
    -- takes keys one at a time, and a counter defaulted to zero on a missing
    -- key is a silent refund of everything the agent had spent. Refuse
    -- instead; an operator recovers explicitly.
    if fmt() ~= fmtVersion then
      -- State written before this format existed, or by a newer one. Either
      -- way this build cannot vouch for what the counters mean.
      return {-3, 0, 0, ''}
    end
    if not present(1) or not present(2) or not present(3) or not present(4) then
      return {-3, 0, 0, ''}
    end
    holdEpoch = liveEpoch
  elseif dbEstablished == '2' then
    -- LEGACY CUTOVER (0057). Postgres records that this agent was already
    -- spending before generations existed: established_at is set and the epoch
    -- is still NULL, a pair no writer produces. So there IS state to protect,
    -- and no generation to compare it against. The rule is therefore: adopt
    -- what is actually here, and refuse if what the caps enforce is gone.
    --
    -- Absent format tag is the pre-0055 state, whose two spend counters carry
    -- exactly the meaning this build reads them with -- that is the only prior
    -- format. A DIFFERENT tag is one it cannot vouch for.
    local liveFmt = fmt()
    if liveFmt ~= false and liveFmt ~= fmtVersion then
      return {-3, 0, 0, ''}
    end
    -- Only the dimensions this agent is actually capped on. The cost counters
    -- arrived in 0010, so a token-only agent dormant since before that never
    -- had spent_cost and must not be refused for its absence; an agent WITH a
    -- cost cap and no counter has lost the number that cap is enforced against.
    if tokenCap >= 0 and not present(2) then
      return {-3, 0, 0, ''}
    end
    if costCap >= 0 and not present(4) then
      return {-3, 0, 0, ''}
    end
    if liveEpoch == false then
      redis.call('SET', KEYS[7], mintEpoch)
      epochOut = mintEpoch
      holdEpoch = mintEpoch
    else
      -- The mint landed on an earlier call and Postgres has not read it back.
      -- Report what EXISTS, never what this call offered.
      epochOut = liveEpoch
      holdEpoch = liveEpoch
    end
    -- NX, so the counters found above keep the agent's real history. This only
    -- fills the dimensions the legacy format never wrote, which is what makes
    -- the four-counter presence check safe on every call after this one.
    redis.call('SET', KEYS[1], istr(0), 'NX')
    redis.call('SET', KEYS[2], istr(0), 'NX')
    redis.call('SET', KEYS[3], istr(0), 'NX')
    redis.call('SET', KEYS[4], istr(0), 'NX')
    redis.call('SET', KEYS[8], fmtVersion)
    initialized = true
  elseif liveEpoch == false then
    -- Postgres has no record that state was ever established, so there is
    -- nothing to protect yet and this is a genuine first initialisation. Mint,
    -- and seed both dimensions at zero: an agent newly given a budget starts
    -- enforcement at zero deliberately, whatever its prior agent_logs history.
    -- Enforcement begins when the budget does.
    redis.call('SET', KEYS[7], mintEpoch)
    -- ALL FOUR, not just the two spend counters. The reservation counters used
    -- to spring into existence on the first INCRBY, which left a minted agent
    -- that was refused by its cap holding two of four — indistinguishable from
    -- an agent that had lost two. Seeding here is what makes the presence check
    -- above safe to enforce.
    redis.call('SET', KEYS[1], istr(0), 'NX')
    redis.call('SET', KEYS[2], istr(0), 'NX')
    redis.call('SET', KEYS[3], istr(0), 'NX')
    redis.call('SET', KEYS[4], istr(0), 'NX')
    redis.call('SET', KEYS[8], fmtVersion)
    initialized = true
    epochOut = mintEpoch
    holdEpoch = mintEpoch
  else
    -- An epoch is already here while Postgres still says nothing — the mint
    -- landed and the Postgres write did not, or has not been read back yet.
    -- Report the LIVE value so the caller persists what actually exists. Minting
    -- a second one here, or reporting the one this call offered, is what bricks
    -- the agent.
    --
    -- BUT AN EPOCH BEING HERE MEANS INITIALISATION ALREADY HAPPENED, so this is
    -- no longer a first call and the counters are no longer worthless. The
    -- caller's established flag rides in the agent-policy CACHE, whose purge
    -- after the first call is a fire-and-forget whose result the route ignores —
    -- so a stale 'false' can arrive here for an agent that has been spending for
    -- days. Without the checks below, one evicted counter then read as a zero
    -- balance and the agent got its whole spend back as capacity.
    --
    -- Identical to the established == '1' branch above, deliberately: which
    -- state is protected must not depend on how fresh a cache entry happens to
    -- be. The ONLY thing that decides whether counters are protected is whether
    -- an epoch exists, and it does.
    if fmt() ~= fmtVersion then
      return {-3, 0, 0, ''}
    end
    if not present(1) or not present(2) or not present(3) or not present(4) then
      return {-3, 0, 0, ''}
    end
    epochOut = liveEpoch
    holdEpoch = liveEpoch
  end
end

-- Initialisation may have filled absent counters. Refresh only on that cold
-- path; NX kept any existing history, so assuming zero here would be a refund.
if initialized then
  balances = redis.call('MGET', KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[7], KEYS[8])
end
local function balance(i)
  -- A transport replay reads only its two reservation counters, just as before.
  -- Defer wrong-type errors until the exact path actually consumes the value.
  if balances[i] == false then return tonumber(redis.call('GET', KEYS[i]) or '0') end
  return tonumber(balances[i] or '0')
end

-- A hold that already exists is a TRANSPORT REPLAY of this same attempt. Return
-- what is there and touch no counter. This is the property that makes the whole
-- client-side retry default (retries ?? 5) harmless.
if redis.call('EXISTS', KEYS[5]) == 1 then
  local rt = balance(1)
  local rc = balance(3)
  return {2, rt, rc, epochOut}
end

local spentTokens = balance(2)
local spentCost   = balance(4)
local reservedTokens = balance(1) + tokenEstimate
local reservedCost   = balance(3) + costEstimate

-- ── THE PERIOD (K1) ─────────────────────────────────────────────────────────
-- Period usage = (spent_cost now − spent_cost when the period began) + every
-- reservation in flight. One snapshot, no second counter: whatever moves
-- spent_cost: moves period usage with it, atomically.
local periodLimit = -1
local periodBase = 0
if periodMode == 'none' then
  -- The owner removed the limit. Delete the snapshot, so the "last enforced
  -- limit" an unknown read falls back to can never be one they removed.
  redis.call('DEL', KEYS[9])
elseif periodMode == 'set' or periodMode == 'unknown' then
  -- A period can only be fenced to a generation. The caller treats a
  -- period-limited agent as budgeted precisely so there is one; a call that
  -- arrives without one is a caller defect, and it refuses rather than runs
  -- unfenced.
  if holdEpoch == '' then
    return {-3, 0, 0, epochOut}
  end
  local pep = redis.call('HGET', KEYS[9], 'ep')
  local ppk = redis.call('HGET', KEYS[9], 'pk')
  -- Valid only for THIS generation: a rebuild writes a new epoch and rewrites
  -- the snapshot with it, so a stale one is never read as current.
  local valid = pep ~= false and ppk ~= false and pep == holdEpoch
  local prefix = ''
  if periodMode == 'set' then
    prefix = (periodKind == 'day') and 'd:' or 'm:'
    -- A day snapshot says nothing about a month, and vice versa.
    if valid and string.sub(ppk, 1, 2) ~= prefix then valid = false end
  elseif valid then
    prefix = string.sub(ppk, 1, 2)
  end

  if periodMode == 'set' or valid then
    local cur = (prefix == 'd:') and dayKey or monthKey
    if not valid then
      -- NO SNAPSHOT IS NOT ZERO USAGE. Reading it as zero would hand this
      -- period's spend back as capacity — after a new limit, a kind change, a
      -- rebuild's missing write or a lost key alike. Ask for the ledger's
      -- figure instead; nothing is reserved on this reply.
      -- The reply carries the spend counter as it is NOW, and the retry brings it
      -- back beside the ledger's figure ('seed:observed'). The baseline is taken
      -- from that observation, not from the counter at the retry: a call that
      -- settled between this reply and the retry was not in the ledger read, and
      -- reading it off the later counter counted it as before the period (whole-repo
      -- review 2026-11-25, Codex b3 #2). Something both logged and settled in the
      -- gap counts twice, which refuses sooner, never later. A counter that went
      -- DOWN in between (a rebuild) falls back to the counter as it is.
      if periodSeed == '' then
        return {-4, 0, 0, epochOut, istr(spentCost)}
      end
      local seedValue, observed = string.match(periodSeed, '^(%d+):(%d+)$')
      if seedValue == nil then seedValue = periodSeed end
      local at = spentCost
      if observed ~= nil and tonumber(observed) <= spentCost then at = tonumber(observed) end
      redis.call('DEL', KEYS[9])
      redis.call('HSET', KEYS[9],
        'ep', holdEpoch,
        'pk', cur,
        'bc', istr(at - tonumber(seedValue)),
        'cap', istr(periodCap))
    elseif ppk < cur then
      -- FORWARD ONLY. A caller whose clock is behind the stored period is
      -- judged against the newer period and never moves it back.
      redis.call('HSET', KEYS[9], 'pk', cur, 'bc', istr(spentCost))
    end
    if periodMode == 'set' then
      if redis.call('HGET', KEYS[9], 'cap') ~= istr(periodCap) then
        redis.call('HSET', KEYS[9], 'cap', istr(periodCap))
      end
      periodLimit = periodCap
    else
      periodLimit = tonumber(redis.call('HGET', KEYS[9], 'cap') or '-1')
    end
    periodBase = tonumber(redis.call('HGET', KEYS[9], 'bc') or '0')
  end
end

-- A cap of ZERO refuses unconditionally, including an estimate of zero. A call
-- that is forwarded can always spend, so "you may spend nothing" cannot mean
-- "you may make free calls" — and the arithmetic alone would admit it, since
-- 0 > 0 is false.
-- THE EPOCH RIDES OUT ON A DENIAL TOO. A first call refused by its cap has
-- still minted, and if Postgres never learns that epoch the loss check cannot
-- fire on the calls that follow. The caller persists whatever comes back here
-- regardless of the verdict.
if tokenCap >= 0 and (tokenCap == 0 or (reservedTokens + spentTokens) > tokenCap) then
  return {-1, 0, 0, epochOut}
end
if costCap >= 0 and (costCap == 0 or (reservedCost + spentCost) > costCap) then
  return {-2, 0, 0, epochOut}
end
-- After the cumulative caps, so a call both would refuse is told the more final
-- reason. Zero refuses unconditionally, for the reason given above.
if periodLimit >= 0 and (periodLimit == 0 or (spentCost - periodBase) + reservedCost > periodLimit) then
  return {-5, 0, 0, epochOut}
end
-- ── THE DELEGATION'S LEDGERS (Bet D) ───────────────────────────────────────
-- Before the sub-agent block, whose new-ledger counter has a side effect: every
-- refusal here moves nothing. A missing ledger refuses (see the TS header).
for i = 1, dlN do
  local key = KEYS[dlBase + i]
  local cap = tonumber(ARGV[22 + i])
  -- The second element names the refusing link (1-based), so a mission's cap after a
  -- delegation's is not reported as the delegation's (1.8.0 review R11-05).
  if redis.call('EXISTS', key) == 0 then
    return {-8, i, 0, epochOut}
  end
  local cur = redis.call('HMGET', key, 'r', 's')
  if cap == 0 or (tonumber(cur[2] or '0') + tonumber(cur[1] or '0') + costEstimate) > cap then
    return {-9, i, 0, epochOut}
  end
end
-- ── THE SUB-AGENT'S LEDGER (C(b)) ──────────────────────────────────────────
-- After the agent's own limits, so a call both would refuse gets the agent's
-- reason. A missing ledger is zero (see the TS header); zero refuses everything.
local subFresh = false
if subKey then
  local cur = redis.call('HMGET', subKey, 'r', 's')
  local subR = tonumber(cur[1] or '0')
  local subS = tonumber(cur[2] or '0')
  if subCap == 0 or (subS + subR + costEstimate) > subCap then
    return {-6, 0, 0, epochOut}
  end
  subFresh = redis.call('EXISTS', subKey) == 0
  if subFresh then
    -- A new declared id: bounded per hour, since the client can mint them.
    local n = redis.call('INCR', KEYS[11])
    if n == 1 then redis.call('EXPIRE', KEYS[11], istr(3600)) end
    if n > subNewMax then
      redis.call('DECR', KEYS[11])
      return {-7, 0, 0, epochOut}
    end
  end
end

redis.call('INCRBY', KEYS[1], istr(tokenEstimate))
redis.call('INCRBY', KEYS[3], istr(costEstimate))
-- NO TTL. An open hold outlives everything; only a terminal one gets one.
redis.call('HSET', KEYS[5],
  'st', 'open',
  -- ph is deliberately separate from terminal state. A hold may be open
  -- while dispatch permission has been consumed: it is then ambiguous, so an
  -- operator must never turn it into a not-dispatched release.
  'ph', 'pre_dispatch',
  'et', istr(tokenEstimate),
  'ec', istr(costEstimate),
  'cr', nowMs,
  'ep', holdEpoch,
  'pv', provider,
  'md', model)
redis.call('ZADD', KEYS[6], nowMs, attemptId)
if subKey then
  redis.call('HINCRBY', subKey, 'r', istr(costEstimate))
  redis.call('EXPIRE', subKey, istr(subTtl))
  -- Immutable attempt state: settle moves exactly this ledger.
  redis.call('HSET', KEYS[5], 'sl', subKey)
end
if dlN > 0 then
  local stamped = {}
  for i = 1, dlN do
    local key = KEYS[dlBase + i]
    redis.call('HINCRBY', key, 'r', istr(costEstimate))
    stamped[i] = key
  end
  redis.call('HSET', KEYS[5], 'dl', table.concat(stamped, ','))
end
return {1, reservedTokens, reservedCost, epochOut}
`;

// ── settle ───────────────────────────────────────────────────────────────────
//
// KEYS: reserved, spent, reserved_cost, spent_cost, hold, holds, epoch, pbase
// ARGV: 1 attemptId 2 outcome 3 knownTokens 4 knownMicrocents 5 tombstoneTtl
//       6 token certainty (known|unknown) 7 money certainty (known|unknown)
//       8 dayKey 9 monthKey (K1: the periods current at the settle)
//
// Returns { code, appliedTokens, appliedMicrocents }:
//    1 applied   0 replay (already terminal)   -1 no hold at all
//   -2 refused (wrong generation, or relabelling a dispatched attempt)
//    3 hold closed but NO counter moved -- this generation's counters are gone.
//      Returned again on every replay, so the caller's ledger write is retryable.
const SETTLE_LUA = `
local function istr(x) return string.format('%.0f', x) end
local attemptId    = ARGV[1]
local outcome      = ARGV[2]
local knownTokens  = tonumber(ARGV[3])
local knownCost    = tonumber(ARGV[4])
local tombstoneTtl = tonumber(ARGV[5])
local tokenCertainty = ARGV[6]
local moneyCertainty = ARGV[7]
local dayKey       = ARGV[8] or ''
local monthKey     = ARGV[9] or ''
local subTtl       = tonumber(ARGV[10] or '0')

-- Immutable estimates/ledger bindings and the current phase/state, read once
-- inside the transition. HMGET retains HGET's wrong-type failure behaviour.
local hold = redis.call('HMGET', KEYS[5], 'st', 'et', 'ec', 'ep', 'ph', 'sl', 'dl', 'at', 'ac', 'dg')
local state = hold[1]

-- NO HOLD ⇒ NO DELTA, EVER. Not even a "safe-looking" one: a settle with
-- nothing to settle against cannot know what was reserved, and guessing is how
-- the old code created capacity. The caller counts this as an anomaly.
if state == false then
  return {-1, 0, 0}
end

-- Already terminal ⇒ this is a replay. Return what the first transition applied,
-- so the caller sees the same answer it saw the first time.
if state ~= 'open' then
  local at = tonumber(hold[8] or '0')
  local ac = tonumber(hold[9] or '0')
  -- A REPLAY OF A DEGRADED SETTLE IS STILL DEGRADED, and saying so is what makes
  -- the caller's ledger write retryable. That write is the only record of this
  -- charge -- the counters it would have moved are gone -- so if it fails, the
  -- operator has to be able to run the same resolve again and have it retried.
  -- Reporting a plain replay here would tell them it was already handled.
  if hold[10] == '1' then return {3, at, ac} end
  -- An operator's decision says so, so the resolve route can retry ITS record and never
  -- write one for a hold the gateway settled itself.
  if state == 'resolved' then return {4, at, ac} end
  return {0, at, ac}
end

-- THE RELEASE COMES FROM THE STORED ESTIMATE, never from the caller. This is
-- what makes it impossible to settle against an estimate that disagrees with
-- what was reserved — the defect class that let reserved: drift.
local estTokens = tonumber(hold[2] or '0')
local estCost   = tonumber(hold[3] or '0')

-- THE GENERATION THIS HOLD BELONGS TO MUST STILL BE THE CURRENT ONE. A rebuild
-- writes a new epoch and recomputes both counters from the record; a worker that
-- opened before it and settles after it would otherwise apply a debit against
-- counters that no longer describe its reservation, or release capacity the
-- rebuild has already accounted for.
--
-- An EMPTY stamp is not fenced. Unbudgeted agents have no generation, and holds
-- written before this field existed carry none — refusing those would strand
-- money in holds that could never close, which is the failure this subsystem is
-- supposed to prevent rather than cause.
--
-- A DAMAGED GENERATION IS NOT HEALED HERE, and this is why the same presence
-- check that guards admission has to guard settlement too. DECRBY and INCRBY
-- both CREATE a missing key: a settle against counters that were lost wrote
-- spent: back at what this one attempt cost, and reserved: back at MINUS its
-- estimate. Admission's check then saw four counters present again and let the
-- agent spend its whole cap a second time -- so the guard above it held for
-- exactly as long as it took the in-flight request to finish.
--
-- Only for a stamped hold. An empty stamp means an unbudgeted agent, which was
-- never seeded any counters and whose settle legitimately creates spent: on
-- first use; enforcing presence there would refuse every settle it ever makes.
local degraded = 0
local holdEpoch = hold[4]
if holdEpoch and holdEpoch ~= false and holdEpoch ~= '' then
  local counters = redis.call('MGET', KEYS[7], KEYS[1], KEYS[2], KEYS[3], KEYS[4])
  if counters[1] == false then counters[1] = redis.call('GET', KEYS[7]) end
  -- EXCEPT AN OPERATOR'S RESOLVE. A rebuild keeps every open hold's estimate in
  -- reserved: (kept as it was, or recomputed from the open holds), so releasing it
  -- here is exact, and the operator states the charge. Fencing them too left a hold
  -- open across a rebuild unclosable, its estimate reserved forever (whole-repo
  -- review 2026-11-25, Gemini b3 #5 / Codex b3 #6). A worker's settle stays fenced.
  if counters[1] ~= holdEpoch and outcome ~= 'resolved' then
    return {-2, 0, 0}
  end
  for i = 1, 4 do
    -- A false MGET slot can be a wrong-type key. EXISTS distinguishes that
    -- from loss; the original INCRBY/DECRBY will still error on wrong types.
    if counters[i + 1] == false and redis.call('EXISTS', KEYS[i]) == 0 then
      degraded = 1
      break
    end
  end
end

-- Once dispatch permission is consumed, a human or a late error handler cannot
-- relabel the attempt as "never sent". The winner may have reached upstream
-- before its acknowledgement was lost; that ambiguity retains capacity.
if outcome == 'not_dispatched' and hold[5] ~= 'pre_dispatch' then
  return {-2, 0, 0}
end

local function applied(known, estimate, certainty)
  if certainty == 'known' then return known end
  return known > estimate and known or estimate
end

-- ── THE PERIOD ROLLS BEFORE THIS SETTLE'S OWN DELTA (K1) ────────────────────
-- A call counts toward the period in which it SETTLES. If this is the first
-- transition since the boundary, the snapshot moves to the new period at the
-- counter's value BEFORE this charge lands, so the charge is the new period's.
-- Only on a counted, fenced settle: a degraded one moves no counter, and a
-- refused one returned above. Forward only, as in OPEN_LUA.
if degraded == 0 and holdEpoch and holdEpoch ~= false and holdEpoch ~= '' then
  if redis.call('HGET', KEYS[8], 'ep') == holdEpoch then
    local ppk = redis.call('HGET', KEYS[8], 'pk')
    if ppk ~= false then
      local cur = (string.sub(ppk, 1, 2) == 'd:') and dayKey or monthKey
      if cur ~= '' and ppk < cur then
        redis.call('HSET', KEYS[8], 'pk', cur,
          'bc', istr(tonumber(redis.call('GET', KEYS[4]) or '0')))
      end
    end
  end
end

local appliedTokens, appliedCost, newState
if outcome == 'complete' then
  -- A provider can report complete tokens while the cost cannot be priced (for
  -- example, a custom endpoint). Settling that money dimension at zero would
  -- invent a free call, so certainty is deliberately independent.
  appliedTokens = applied(knownTokens, estTokens, tokenCertainty)
  appliedCost = applied(knownCost, estCost, moneyCertainty)
  newState = 'settled'
elseif outcome == 'usage_unknown' then
  -- UNCERTAINTY FAILS CLOSED. The provider may have billed for work we cannot
  -- measure, so charge the greater of what we saw and what we reserved. A
  -- partial tally must never become a refund of the difference.
  appliedTokens = knownTokens > estTokens and knownTokens or estTokens
  appliedCost   = knownCost   > estCost   and knownCost   or estCost
  newState = 'settled'
elseif outcome == 'not_dispatched' then
  -- Provably never sent upstream. This is the ONLY outcome that releases the
  -- whole hold, and it is reserved for attempts that cannot have been billed.
  appliedTokens, appliedCost, newState = 0, 0, 'released'
else
  appliedTokens, appliedCost, newState = knownTokens, knownCost, 'resolved'
end

-- THE HOLD STILL CLOSES. Refusing the transition instead would leave an open
-- hold that no later call can ever settle -- a rebuild rewrites the epoch, and
-- from then on the fence above refuses this attempt forever, in both operator
-- directions -- which is the money-stranded-in-an-unclosable-hold failure this
-- subsystem exists to prevent. What is skipped is the counter movement, and
-- only that: the charge is in the audit row either way, and rebuild_agent_spend
-- sums the ledger, so the debit is deferred to the recovery rather than lost.
if degraded == 0 then
  redis.call('DECRBY', KEYS[1], istr(estTokens))
  redis.call('DECRBY', KEYS[3], istr(estCost))
  if appliedTokens > 0 then redis.call('INCRBY', KEYS[2], istr(appliedTokens)) end
  if appliedCost   > 0 then redis.call('INCRBY', KEYS[4], istr(appliedCost)) end
end

-- C(b): the sub-agent's ledger stamped at open, moved whether or not the agent's
-- own counters are degraded (it is independent of them). Never recreated when it
-- has idled out: an INCRBY on a missing key would write a negative reservation.
local subKey = hold[6]
if subKey and subKey ~= false and subKey ~= '' and redis.call('EXISTS', subKey) == 1 then
  redis.call('HINCRBY', subKey, 'r', istr(0 - estCost))
  if appliedCost > 0 then redis.call('HINCRBY', subKey, 's', istr(appliedCost)) end
  redis.call('EXPIRE', subKey, istr(subTtl))
end

-- Bet D: the delegation ledgers stamped at open, moved the same way. Their expiry
-- was set when they were created and is left alone; a ledger already gone is not
-- recreated.
local dlKeys = hold[7]
if dlKeys and dlKeys ~= false and dlKeys ~= '' then
  for key in string.gmatch(dlKeys, '[^,]+') do
    if redis.call('EXISTS', key) == 1 then
      redis.call('HINCRBY', key, 'r', istr(0 - estCost))
      if appliedCost > 0 then redis.call('HINCRBY', key, 's', istr(appliedCost)) end
    end
  end
end

redis.call('HSET', KEYS[5],
  'st', newState,
  'kt', istr(knownTokens),
  'kc', istr(knownCost),
  'at', istr(appliedTokens),
  'ac', istr(appliedCost),
  'oc', outcome)
if degraded == 1 then redis.call('HSET', KEYS[5], 'dg', '1') end
redis.call('EXPIRE', KEYS[5], istr(tombstoneTtl))
redis.call('ZREM', KEYS[6], attemptId)
return {degraded == 1 and 3 or 1, appliedTokens, appliedCost}
`;

// ── dispatch permission ────────────────────────────────────────────────────
//
// Opening a hold reserves capacity; it does not license every observer of a
// retried request to send upstream. Exactly one caller atomically changes the
// attempt from pre_dispatch to dispatch_may_have_happened immediately before
// fetch. A lost reply is therefore conservative: the caller cannot know whether
// it won, so it keeps the hold and must not send again.
const DISPATCH_LUA = `
local hold = redis.call('HMGET', KEYS[1], 'st', 'ph')
local state = hold[1]
if state == false then return {-1} end
if state ~= 'open' then return {-2} end
if hold[2] ~= 'pre_dispatch' then return {0} end
redis.call('HSET', KEYS[1], 'ph', 'dispatch_may_have_happened')
return {1}
`;

/**
 * Raise `spent:` toward a floor, never lower it. Both dimensions, one eval.
 *
 * The `max` is done SERVER-SIDE deliberately. A read-then-set from the edge
 * races a concurrent settle and can lower the counter — which is the original
 * bug wearing a different hat. This can only ever recover a settle whose Redis
 * write was lost; it can never create capacity.
 */
// ── rebase (operator rebuild) ────────────────────────────────────────────────
//
// KEYS: epoch, spent, spent_cost, reserved, reserved_cost, fmt, pbase
// ARGV: 1 epoch 2 spentTokens 3 spentMicrocents 4 seedReserved 5 seedReservedCost
//       6 fmt 7 periodKind (day|month|'') 8 periodKey 9 periodSpent (µ¢, the
//       ledger's this period) 10 periodCap (µ¢)
//
// Returns { liveReservedTokens, liveReservedCost, seeded }.
//
// The reserved writes are NX and the spend writes are not. See
// rebuildBudgetState for why that asymmetry is the whole safety property.
const REBASE_LUA = `
local function istr(x) return string.format('%.0f', x) end
local seeded = 0
-- THE FORMAT TAG IS PART OF THE REBUILD, not an afterthought. This is the
-- sanctioned operator recovery from lost accounting; if it wrote counters
-- without the tag, the very next call would see established-but-untagged state
-- and refuse — a recovery path whose output its own admission check rejects.
redis.call('SET', KEYS[6], ARGV[6])
redis.call('SET', KEYS[1], ARGV[1])
-- WHAT SETTLED SINCE THE ROUTE'S READING IS KEPT (whole-repo review 2026-11-25,
-- Codex b3 #5). The route reads the counters (ARGV[11], ARGV[12]) before it asks the
-- ledger, so a call that settles in between is in neither the ledger figure nor
-- lost: it is added on top. A counter that is missing or went DOWN since says the
-- reading is not comparable, and the ledger figure is written as it always was.
local function keep(key, ledger, observed)
  if observed == nil or observed == '' then return ledger end
  local cur = tonumber(redis.call('GET', key) or '')
  local obs = tonumber(observed)
  if cur == nil or obs == nil or cur < obs then return ledger end
  return istr(tonumber(ledger) + (cur - obs))
end
local spentTokens = keep(KEYS[2], ARGV[2], ARGV[11])
local spentCost = keep(KEYS[3], ARGV[3], ARGV[12])
redis.call('SET', KEYS[2], spentTokens)
redis.call('SET', KEYS[3], spentCost)
if redis.call('SET', KEYS[4], ARGV[4], 'NX') then seeded = 1 end
if redis.call('SET', KEYS[5], ARGV[5], 'NX') then seeded = seeded + 2 end
-- THE PERIOD SNAPSHOT IS PART OF THE REBUILD TOO (K1). The new epoch makes the
-- old snapshot invalid, and a rebuild that left it for the next call to reseed
-- would be trusting a later ledger read to be as complete as this one. Written
-- here, from the same ledger figures, so a rebuild never hands back a period.
redis.call('DEL', KEYS[7])
if ARGV[7] == 'day' or ARGV[7] == 'month' then
  redis.call('HSET', KEYS[7],
    'ep', ARGV[1],
    'pk', ARGV[8],
    'bc', istr(tonumber(ARGV[3]) - tonumber(ARGV[9])),
    'cap', ARGV[10])
end
local rt = tonumber(redis.call('GET', KEYS[4]) or '0')
local rc = tonumber(redis.call('GET', KEYS[5]) or '0')
return {rt, rc, seeded}
`;

const RAISE_LUA = `
local function istr(x) return string.format('%.0f', x) end
local floorTokens = tonumber(ARGV[1])
local floorCost   = tonumber(ARGV[2])
-- A MISSING COUNTER IS NOT A ZERO ONE, and this is the one path allowed to
-- write spend. Reading an absent key as zero would make max(0, floor) = floor
-- and WRITE it, establishing lost accounting from a lagged, incomplete
-- agent_logs total. That is exactly what "never initialize from an incomplete
-- audit sum" forbids, arriving through the cron, on a schedule, unnoticed.
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('EXISTS', KEYS[2]) == 0 then
  return {0, 0, 0}
end
local curTokens = tonumber(redis.call('GET', KEYS[1]) or '0')
local curCost   = tonumber(redis.call('GET', KEYS[2]) or '0')
local raised = 0
if floorTokens > curTokens then redis.call('SET', KEYS[1], istr(floorTokens)) raised = 1 end
if floorCost   > curCost   then
  redis.call('SET', KEYS[2], istr(floorCost))
  raised = 1
  -- THE PERIOD (K1). Everything this raise recovers was written before the
  -- cron's cutoff. If the period snapshot has already rolled past the cutoff's
  -- period, that spend belongs to an EARLIER period, so the snapshot's baseline
  -- moves by the same amount and the current period's usage is unchanged. When
  -- they are the same period the recovered spend counts in it, as it should.
  -- No cutoff (ARGV[3] == '') keeps the behaviour from before periods.
  local cutDay = ARGV[3] or ''
  local cutMonth = ARGV[4] or ''
  if cutDay ~= '' and redis.call('HGET', KEYS[3], 'ep') ~= false
     and redis.call('HGET', KEYS[3], 'ep') == redis.call('GET', KEYS[4]) then
    local ppk = redis.call('HGET', KEYS[3], 'pk')
    if ppk ~= false then
      local cut = (string.sub(ppk, 1, 2) == 'd:') and cutDay or cutMonth
      if ppk > cut then
        local bc = tonumber(redis.call('HGET', KEYS[3], 'bc') or '0')
        redis.call('HSET', KEYS[3], 'bc', istr(bc + (floorCost - curCost)))
      end
    end
  end
end
return {raised, curTokens, curCost}
`;

const int = (v: number | null | undefined, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
};

/**
 * An ESTIMATE as a whole number, failing toward refusal. `int` turns a non-finite
 * number into 0, which for an estimate means "reserve nothing": an output-limit alias
 * of 1e308 made the estimate Infinity and the hold passed every cap at zero (whole-repo
 * review 2026-11-25, Gemini b3, CRITICAL). Anything that is not a finite number here
 * reserves the most a counter can hold, so any cap refuses it.
 */
const estimateInt = (v: number | null | undefined): number => {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) return Number.MAX_SAFE_INTEGER;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(n)));
};

/**
 * Normalise a script's reply to a fixed triple.
 *
 * A TUPLE rather than an array, so destructuring cannot hand a caller
 * `number | undefined` and quietly turn a missing element into `NaN` inside an
 * amount that is about to move money. Redis returns integers here; the coercion
 * is belt-and-braces against a transport that hands back strings.
 */
const codes = (res: unknown): [number, number, number] => {
  const a = Array.isArray(res) ? res : [res];
  return [Number(a[0]) || 0, Number(a[1]) || 0, Number(a[2]) || 0];
};

/**
 * Open a hold for one attempt, or refuse.
 *
 * `attemptId` is the idempotence key and must be unique per ATTEMPT, not per
 * request: a failover makes two attempts under one visa, and they are two
 * separate holds against the same budget.
 */
export async function openHold(params: {
  agentId: string;
  attemptId: string;
  estimate: number;
  estimateMicrocents?: number;
  capTokens: number | null; // null = unlimited
  capMicrocents?: number | null; // null = no cost cap
  /**
   * The agent's budget epoch as Postgres has it, and whether Postgres records
   * that counters were ever established. Both ride in the agent-policy cache
   * the proxy already reads per call, so the check costs no extra round trip
   * and cannot race a concurrent flush — it is evaluated inside the same script
   * that moves the money.
   *
   * Pass `established: false` for an agent Postgres has no record of, which is
   * also the correct posture during the cutover window. Omit the whole object
   * for an unbudgeted agent.
   */
  budgetState?: { epoch: string | null; established: boolean };
  /**
   * What this attempt is about to call. Recorded on the hold and read by nothing
   * in the hot path — see OPEN_LUA. It exists so an operator resolving an
   * abandoned hold can find the call on the provider's own dashboard, which for
   * that population is the only evidence there is.
   */
  provider?: string;
  model?: string;
  /**
   * The agent's periodic limit (K1). Omitted means `skip`: the snapshot is not
   * read or written, which is exactly the behaviour before periods existed.
   * A `set` or `unknown` limit requires `budgetState` — a period is fenced to a
   * generation like every other counter.
   */
  periodLimit?: PeriodLimit;
  /**
   * The ledger's spend so far in the current period, in micro-cents, supplied
   * only on the retry after `needsPeriodSeed`. Ignored when a valid snapshot
   * already exists — a second caller racing the first seed uses the first one.
   */
  periodSeedMicrocents?: number;
  /** The spend counter the `needsPeriodSeed` reply observed; pass it back with the seed. */
  periodSeedObservedMicrocents?: number;
  /**
   * C(b): the call's DECLARED session and sub-agent, and that sub-agent's cap per
   * session in micro-cents. Only for a sub-agent call on an agent whose policy
   * sets a cap. `newPerHour` overrides SUBAGENT_NEW_LEDGERS_PER_HOUR (tests).
   */
  subLedger?: { session: string; agent: string; capMicrocents: number; newPerHour?: number };
  /**
   * Bet D: a worker's call. Every link of its chain, root first, with that link's cap
   * in micro-cents (the visa's `dc`). Each link's ledger must already exist.
   */
  delegation?: { links: { jti: string; capMicrocents: number }[] };
  /** The clock, for tests. Decides the period and the hold's `cr`. */
  nowMs?: number;
}): Promise<OpenHoldResult> {
  const tokenCap = params.capTokens == null ? -1 : Math.max(0, Math.floor(params.capTokens));
  const costCap = params.capMicrocents == null ? -1 : Math.max(0, Math.round(params.capMicrocents));
  const tokenEstimate = estimateInt(params.estimate);
  const costEstimate = estimateInt(params.estimateMicrocents ?? 0);
  const tracksCost = params.estimateMicrocents != null || params.capMicrocents != null;
  // '-' rather than a boolean: the script has to tell "not budgeted, do not
  // check" apart from "budgeted and not yet established", and those two take
  // different branches.
  // '-' not budgeted, nothing to enforce. '0' budgeted and never established:
  // genuine first-init, seed zero. '1' established WITH a generation to fence
  // against. '2' established with none — 0057's cutover marker for an agent
  // that was already spending before generations existed, whose counters are
  // adopted if present and refused if lost.
  const established = params.budgetState
    ? params.budgetState.established
      ? params.budgetState.epoch
        ? "1"
        : "2"
      : "0"
    : "-";
  const mintEpoch = crypto.randomUUID();
  const nowMs = params.nowMs ?? Date.now();
  const keys = periodKeys(nowMs);
  const period = params.periodLimit ?? { mode: "skip" as const };
  const dlLinks = params.delegation?.links ?? [];
  // A delegation chain has at most two links; an enforcing mission's ledger rides after
  // them as a third (idea 11), so a depth-2 worker on a mission brings three. Four is a bug.
  if (dlLinks.length > 3) throw new Error("a hold carries at most three ledger links");

  const res = await redis().eval(
    OPEN_LUA,
    [
      k.reserved(params.agentId),
      k.spent(params.agentId),
      k.reservedCost(params.agentId),
      k.spentCost(params.agentId),
      k.hold(params.agentId, params.attemptId),
      k.holds(params.agentId),
      k.epoch(params.agentId),
      k.fmt(params.agentId),
      k.pbase(params.agentId),
      ...(params.subLedger
        ? [
            subLedgerKey(params.agentId, params.subLedger.session, params.subLedger.agent),
            k.slnew(params.agentId, Math.floor(nowMs / 3_600_000)),
          ]
        : []),
      ...dlLinks.map((l) => delegationLedgerKey(params.agentId, l.jti)),
    ],
    [
      String(tokenCap),
      String(tokenEstimate),
      String(costCap),
      String(costEstimate),
      params.attemptId,
      String(nowMs),
      params.budgetState?.epoch ?? "",
      established,
      mintEpoch,
      params.provider ?? "",
      params.model ?? "",
      ACCT_FORMAT,
      period.mode,
      period.mode === "set" ? period.kind : "",
      keys.day,
      keys.month,
      period.mode === "set" ? String(Math.max(0, Math.round(period.capMicrocents))) : "-1",
      params.periodSeedMicrocents == null
        ? ""
        : params.periodSeedObservedMicrocents == null
          ? String(int(params.periodSeedMicrocents))
          : `${int(params.periodSeedMicrocents)}:${int(params.periodSeedObservedMicrocents)}`,
      params.subLedger ? String(Math.max(0, Math.round(params.subLedger.capMicrocents))) : "-1",
      String(SUBAGENT_LEDGER_TTL_S),
      String(params.subLedger?.newPerHour ?? SUBAGENT_NEW_LEDGERS_PER_HOUR),
      String(dlLinks.length),
      ...dlLinks.map((l) => String(Math.max(0, Math.round(l.capMicrocents)))),
    ]
  );

  const [code, reserved, reservedCost] = codes(res);
  // Read before the denials return, because a FIRST call refused by its cap has
  // still minted an epoch and Postgres still has to learn it. Dropping it here
  // is how an agent ends up with live counters that the loss check can never
  // protect, since that check only enforces for agents Postgres calls
  // established.
  const liveEpoch = Array.isArray(res) ? String(res[3] ?? "") : "";
  const denied = (reason: NonNullable<OpenHoldResult["reason"]>): OpenHoldResult =>
    liveEpoch ? { ok: false, reason, epochToPersist: liveEpoch } : { ok: false, reason };
  if (code === -1) return denied("tokens");
  if (code === -2) return denied("cost");
  if (code === -5) return denied("period");
  if (code === -6) return denied("subagent");
  if (code === -7) return denied("subagent_ledgers");
  // -8/-9 carry the refusing link's 1-based position in `delegation.links`.
  if (code === -8 || code === -9) {
    const out = denied(code === -8 ? "delegation_state" : "delegation");
    const link = Number(reserved);
    return Number.isInteger(link) && link >= 1 && link <= dlLinks.length ? { ...out, link } : out;
  }
  // Not a denial: nothing was decided and nothing reserved. The epoch still
  // rides out, because a first call may have minted one on this very reply.
  if (code === -4) {
    const observed = Array.isArray(res) && res[4] != null ? Number(res[4]) : NaN;
    const seedAt = Number.isFinite(observed) ? { periodSeedObservedMicrocents: observed } : {};
    return liveEpoch
      ? { ok: false, needsPeriodSeed: true, epochToPersist: liveEpoch, ...seedAt }
      : { ok: false, needsPeriodSeed: true, ...seedAt };
  }
  // A state refusal deliberately carries NO epoch: the whole point is that this
  // build cannot vouch for what is in Redis, so it must not ask Postgres to
  // record any of it. The script returns an empty string on that branch anyway;
  // this says why rather than relying on it.
  if (code === -3) return { ok: false, reason: "state" };

  const out: OpenHoldResult = tracksCost
    ? { ok: true, reserved, reservedMicrocents: reservedCost }
    : { ok: true, reserved };
  if (code === 2) out.replay = true;
  // Straight from the script, so it is what Redis holds rather than what this
  // call offered. Non-empty only while Postgres has yet to record the agent's
  // budget state — see the field's doc comment for why the difference matters.
  if (liveEpoch) out.epochToPersist = liveEpoch;
  return out;
}

async function settle(
  agentId: string,
  attemptId: string,
  outcome: HoldOutcome,
  knownTokens: number,
  knownMicrocents: number,
  tokenCertainty: "known" | "unknown" = outcome === "complete" ? "known" : "unknown",
  moneyCertainty: "known" | "unknown" = outcome === "complete" ? "known" : "unknown",
  nowMs: number = Date.now()
): Promise<SettleResult> {
  const keys = periodKeys(nowMs);
  const res = await redis().eval(
    SETTLE_LUA,
    [
      k.reserved(agentId),
      k.spent(agentId),
      k.reservedCost(agentId),
      k.spentCost(agentId),
      k.hold(agentId, attemptId),
      k.holds(agentId),
      k.epoch(agentId),
      k.pbase(agentId),
    ],
    [
      attemptId,
      outcome,
      String(int(knownTokens)),
      String(int(knownMicrocents)),
      String(HOLD_TOMBSTONE_TTL_S),
      tokenCertainty,
      moneyCertainty,
      keys.day,
      keys.month,
      String(SUBAGENT_LEDGER_TTL_S),
    ]
  );
  const [code, appliedTokens, appliedMicrocents] = codes(res);
  if (code === -1) return { applied: false, appliedTokens: 0, appliedMicrocents: 0, anomaly: true };
  if (code === -2) return { applied: false, appliedTokens: 0, appliedMicrocents: 0, conflict: true };
  // THE FIGURES SURVIVE EVEN THOUGH THE COUNTERS DID NOT, and they have to.
  // Callers write them to the audit row as the enforced amount, and
  // `agent_log_spend_rows` reads `coalesce(enforced_tokens, observed)` — so
  // reporting zero here would record a free call in the one place the rebuild
  // reads, turning lost Redis state into permanently lost money.
  if (code === 3)
    return { applied: false, appliedTokens, appliedMicrocents, degraded: true };
  if (code === 4) return { applied: false, appliedTokens, appliedMicrocents, operatorResolved: true };
  return { applied: code === 1, appliedTokens, appliedMicrocents };
}

/**
 * The attempt completed and the provider reported its usage. Charge exactly what
 * was reported.
 */
export function settleKnown(params: {
  agentId: string;
  attemptId: string;
  tokens: number;
  microcents: number;
  /** Defaults to known; unpriceable money is settled conservatively instead. */
  tokenCertainty?: "known" | "unknown";
  moneyCertainty?: "known" | "unknown";
  /** The clock, for tests. Decides which period the charge lands in. */
  nowMs?: number;
}): Promise<SettleResult> {
  return settle(
    params.agentId,
    params.attemptId,
    "complete",
    params.tokens,
    params.microcents,
    params.tokenCertainty,
    params.moneyCertainty,
    params.nowMs
  );
}

export interface DispatchPermissionResult {
  granted: boolean;
  reason?: "already_dispatched" | "terminal" | "missing";
}

/**
 * Atomically consume this attempt's one-use provider-dispatch permission.
 *
 * Call this as the final operation before `fetch`. A `false` reply is never a
 * license to retry the upstream request: the winning caller may already have
 * sent it, even if its response was lost.
 */
export async function consumeDispatchPermission(params: {
  agentId: string;
  attemptId: string;
}): Promise<DispatchPermissionResult> {
  const res = await redis().eval(
    DISPATCH_LUA,
    [k.hold(params.agentId, params.attemptId)],
    [params.attemptId]
  );
  const [code] = codes(res);
  if (code === 1) return { granted: true };
  if (code === 0) return { granted: false, reason: "already_dispatched" };
  if (code === -1) return { granted: false, reason: "missing" };
  return { granted: false, reason: "terminal" };
}

/**
 * The attempt ended without a confirmed accounting — a broken stream, a clean
 * close that never reported usage, a dispatch that got no answer. Charges
 * `max(observed, estimate)` and CLOSES the hold.
 *
 * Closing it is the decision that was taken deliberately: the held capacity
 * stays consumed, which is what protects the budget, while the record stops
 * being an open liability an operator has to resolve by hand. The open-hold path
 * is reserved for attempts where no ending ever ran at all.
 */
export function settleUnknown(params: {
  agentId: string;
  attemptId: string;
  /** What was observed, if anything. The script keeps the greater figure. */
  tokens: number;
  microcents: number;
  nowMs?: number;
}): Promise<SettleResult> {
  return settle(
    params.agentId,
    params.attemptId,
    "usage_unknown",
    params.tokens,
    params.microcents,
    undefined,
    undefined,
    params.nowMs
  );
}

/**
 * The attempt provably never reached a provider, so nothing can have been
 * billed. The only full release in the system.
 */
export function releaseUndispatched(params: {
  agentId: string;
  attemptId: string;
}): Promise<SettleResult> {
  return settle(params.agentId, params.attemptId, "not_dispatched", 0, 0);
}

/**
 * An operator's decision about a hold that was never resolved by any ending.
 *
 * Goes through the SAME compare-and-set as every other transition, which is what
 * makes double-refunding structurally impossible rather than procedurally
 * discouraged: only a hold in state `open` moves, and a second call returns the
 * first call's result.
 */
export function resolveHold(params: {
  agentId: string;
  attemptId: string;
  tokens: number;
  microcents: number;
}): Promise<SettleResult> {
  return settle(params.agentId, params.attemptId, "resolved", params.tokens, params.microcents);
}

export interface OpenHoldRecord {
  attemptId: string;
  createdAtMs: number;
  ageMs: number;
  estimateTokens: number;
  estimateMicrocents: number;
  /** What the attempt was about to call. Empty on holds opened before 0055's
   *  recovery surface existed, and on the demo path. */
  provider: string;
  model: string;
  /**
   * True once this attempt consumed its one-use dispatch permission — the
   * gateway may have reached the provider and may have been billed.
   *
   * THIS DECIDES WHETHER A FULL RELEASE IS EVEN AVAILABLE. SETTLE_LUA refuses a
   * `not_dispatched` outcome for any hold past that line, so an operator who
   * cannot see this field learns it only by attempting the release and reading
   * the refusal. False means the attempt provably never left, which is the one
   * case where releasing the whole hold is honest.
   */
  mayHaveDispatched: boolean;
}

/**
 * Every hold still open for one agent, oldest first.
 *
 * Reads the sorted-set index rather than SCANning for keys. SCAN is not a
 * snapshot — it can miss a key that exists throughout the scan and return one
 * twice — which is exactly why the old reservation rebuild raced concurrent
 * reserves. This is a report, never an input to a counter.
 */
export async function listOpenHolds(agentId: string, limit = 200, requireComplete = false): Promise<OpenHoldRecord[]> {
  // Recovery must detect a cut-short index read before computing any seed.
  // Inspect the raw IDs, including missing tombstones that hydration omits.
  const ids = (await redis().zrange<string[]>(k.holds(agentId), 0, requireComplete ? limit : limit - 1)) ?? [];
  if (requireComplete && ids.length > limit) {
    throw new TooManyOpenHoldsError(limit);
  }
  const now = Date.now();
  const out: OpenHoldRecord[] = [];
  for (const attemptId of ids) {
    const h = await redis().hgetall<Record<string, string>>(k.hold(agentId, attemptId));
    // Indexed but absent: the hold was settled and its tombstone has since
    // expired, while the ZREM was lost. Report nothing rather than a zero-value
    // hold an operator would try to resolve.
    if (!h || !h.st) continue;
    const createdAtMs = Number(h.cr) || 0;
    out.push({
      attemptId,
      createdAtMs,
      ageMs: createdAtMs ? now - createdAtMs : 0,
      estimateTokens: Number(h.et) || 0,
      estimateMicrocents: Number(h.ec) || 0,
      provider: h.pv ? String(h.pv) : "",
      model: h.md ? String(h.md) : "",
      // Anything that is not explicitly still pre-dispatch is treated as
      // possibly dispatched. A hold written before this field existed has no
      // `ph` at all, and the conservative reading of an unknown phase is the
      // one that does not offer a refund.
      mayHaveDispatched: h.ph !== "pre_dispatch",
    });
  }
  return out;
}

/** How many holds are open for an agent. Cheap enough for the cron to report. */
export async function countOpenHolds(agentId: string, client?: Client): Promise<number> {
  return Number(await on(client).zcard(k.holds(agentId))) || 0;
}

/** Both reservation counters, for drift reporting only. Never an input. */
export async function readReserved(
  agentId: string,
  client?: Client
): Promise<{ tokens: number; microcents: number }> {
  const [t, c] = await on(client).mget<[number | null, number | null]>(
    k.reserved(agentId),
    k.reservedCost(agentId)
  );
  return { tokens: Number(t) || 0, microcents: Number(c) || 0 };
}

export interface ReservedBudgetSummary {
  tokens: number;
  microcents: number;
  openHolds: number;
}

/** Read a fleet's live reservations in bounded Redis pipelines. This is a
 * presentation read only; admission and settlement continue to use the atomic
 * scripts above. */
export async function readReservedMany(
  agentIds: readonly string[],
  client?: Client
): Promise<Map<string, ReservedBudgetSummary>> {
  const out = new Map<string, ReservedBudgetSummary>();
  const source = on(client);
  for (let offset = 0; offset < agentIds.length; offset += 200) {
    const ids = agentIds.slice(offset, offset + 200);
    if (!ids.length) continue;
    const pipe = source.pipeline();
    pipe.mget(...ids.flatMap((id) => [k.reserved(id), k.reservedCost(id)]));
    for (const id of ids) pipe.zcard(k.holds(id));
    const replies = await pipe.exec() as unknown[];
    const counters = Array.isArray(replies[0]) ? replies[0] as unknown[] : [];
    ids.forEach((id, index) => {
      out.set(id, {
        tokens: Number(counters[index * 2]) || 0,
        microcents: Number(counters[index * 2 + 1]) || 0,
        openHolds: Number(replies[index + 1]) || 0,
      });
    });
  }
  return out;
}

export interface PeriodUsage {
  /**
   * tracked     — a snapshot for this generation and kind exists; `used` is exact.
   * not_started — no snapshot yet. The next call seeds it from the ledger, so
   *               the gateway has no figure of its own to show until then.
   */
  state: "tracked" | "not_started";
  kind: PeriodKind;
  /** Settled spend this period, micro-cents. 0 when the snapshot is from an earlier period. */
  usedMicrocents: number;
  /** Reservations in flight — counted against the period until they settle. */
  heldMicrocents: number;
  openHolds: number;
}

/**
 * Period usage for presentation, derived exactly as OPEN_LUA derives it.
 *
 * A PRESENTATION READ, like readReservedMany: it never seeds, rolls or writes,
 * and admission never consults it. A snapshot from an earlier period reads as
 * zero used, because the first transition of this period will roll it there.
 */
export async function readPeriodUsageMany(
  agents: readonly { id: string; kind: PeriodKind }[],
  nowMs: number = Date.now(),
  client?: Pick<Redis, "pipeline">
): Promise<Map<string, PeriodUsage>> {
  const out = new Map<string, PeriodUsage>();
  const keys = periodKeys(nowMs);
  const source = client ?? redis();
  for (let offset = 0; offset < agents.length; offset += 100) {
    const batch = agents.slice(offset, offset + 100);
    if (!batch.length) continue;
    const pipe = source.pipeline();
    for (const agent of batch) {
      pipe.hgetall(k.pbase(agent.id));
      pipe.mget(k.epoch(agent.id), k.spentCost(agent.id), k.reservedCost(agent.id));
      pipe.zcard(k.holds(agent.id));
    }
    const replies = (await pipe.exec()) as unknown[];
    batch.forEach((agent, index) => {
      const snapshot = (replies[index * 3] ?? null) as Record<string, unknown> | null;
      const counters = (Array.isArray(replies[index * 3 + 1]) ? replies[index * 3 + 1] : []) as unknown[];
      const openHolds = Number(replies[index * 3 + 2]) || 0;
      const [epoch, spentCost, reservedCost] = counters;
      const heldMicrocents = Number(reservedCost) || 0;
      const current = agent.kind === "day" ? keys.day : keys.month;
      const pk = snapshot && snapshot.pk != null ? String(snapshot.pk) : null;
      const valid =
        snapshot != null &&
        pk != null &&
        epoch != null &&
        String(snapshot.ep) === String(epoch) &&
        pk.slice(0, 2) === current.slice(0, 2);
      if (!valid) {
        out.set(agent.id, { state: "not_started", kind: agent.kind, usedMicrocents: 0, heldMicrocents, openHolds });
        return;
      }
      const used = pk! < current ? 0 : Math.max(0, (Number(spentCost) || 0) - (Number(snapshot!.bc) || 0));
      out.set(agent.id, { state: "tracked", kind: agent.kind, usedMicrocents: used, heldMicrocents, openHolds });
    });
  }
  return out;
}

/**
 * Raise `spent:` to at least these figures. Used by the reconcile cron in place
 * of the unconditional `SET` that erased live spend settled inside its lag
 * window.
 */
export async function raiseSpentFloor(params: {
  agentId: string;
  tokens: number;
  microcents: number;
  /**
   * The ledger cutoff the floor was computed up to (K1). Recovered spend that
   * predates a period the agent has already moved into is kept out of that
   * period. Omitted: the raise does not consider periods at all.
   */
  cutoffMs?: number;
}, client?: Client): Promise<{ raised: boolean }> {
  const cut = params.cutoffMs === undefined ? null : periodKeys(params.cutoffMs);
  const res = await on(client).eval(
    RAISE_LUA,
    [k.spent(params.agentId), k.spentCost(params.agentId), k.pbase(params.agentId), k.epoch(params.agentId)],
    [String(int(params.tokens)), String(int(params.microcents)), cut?.day ?? "", cut?.month ?? ""]
  );
  const [raised] = codes(res);
  return { raised: raised === 1 };
}

/**
 * Read the epoch Redis holds for an agent. Diagnostics and the control plane;
 * the hot path checks it inside the open script instead, where it cannot race.
 */
export async function readEpoch(agentId: string): Promise<string | null> {
  const v = await redis().get<unknown>(k.epoch(agentId));
  return v === null || v === undefined ? null : String(v);
}

export interface RebuildResult {
  /** What `reserved:` actually holds after the rebuild, live from Redis. */
  reservedTokens: number;
  reservedMicrocents: number;
  /** The sum of the estimates on holds still open, computed by this call. */
  computedReservedTokens: number;
  computedReservedMicrocents: number;
  openHolds: number;
  /** True when the counter was absent and this rebuild seeded it. */
  seededReserved: boolean;
  /** Successful rebuilds are complete; retained for response compatibility. */
  truncated: boolean;
}

/**
 * Point Redis at a known epoch and rebase the counters onto it. THE ONLY
 * SANCTIONED LOWERING OF A SPEND COUNTER IN THE SYSTEM, reachable exclusively
 * from the audited control endpoint.
 *
 * ── Why `reserved:` is seeded and not set ───────────────────────────────────
 *
 * The first version of this read the open holds, summed their estimates, and
 * SET `reserved:` to the total. That is the SCAN-then-write shape the whole
 * plan deleted from lib/reconcile.ts, wearing a rebuild's clothes: a hold that
 * opens between the read and the write has its INCRBY overwritten, and when it
 * later settles the DECRBY takes `reserved:` BELOW ZERO — which widens
 * available capacity, on the one route whose entire justification is that it is
 * the only place capacity may ever be handed back, deliberately, by a human.
 *
 * So the write is NX. `reserved:` moves exclusively through the atomic hold
 * transitions, and INCRBY creates the key, so:
 *
 *   * If any hold is open — including one that opened a microsecond ago — the
 *     key exists, the seed no-ops, and the atomically-maintained value stands.
 *     It is by construction the correct one.
 *   * If the counter was genuinely lost while hold records survived, the key is
 *     absent and this seeds the sum. That is the only case a rebuild can
 *     improve, and it is the case it exists for.
 *
 * Both figures are reported, so an operator can SEE a disagreement rather than
 * having it silently overwritten — the same posture lib/reconcile.ts takes with
 * `reservedDrift`, and for the same reason: a mismatch means an invariant broke,
 * and quietly correcting it is how the original defect stayed invisible.
 *
 * `spent:` is set unconditionally, because that is the lowering this route is
 * for and it has just been computed from the record.
 */
/**
 * The agent's spend counters as they are now, or null if either is missing. A rebuild
 * reads them BEFORE the ledger total, so a settle landing in between is kept.
 */
export async function readSpendCounters(agentId: string): Promise<{ tokens: number; microcents: number } | null> {
  const [t, c] = (await redis().mget<(string | number | null)[]>(k.spent(agentId), k.spentCost(agentId))) ?? [];
  if (t == null || c == null) return null;
  const tokens = Number(t), microcents = Number(c);
  return Number.isFinite(tokens) && Number.isFinite(microcents) ? { tokens, microcents } : null;
}

export async function rebuildBudgetState(params: {
  agentId: string;
  epoch: string;
  spentTokens: number;
  spentMicrocents: number;
  /**
   * The agent's periodic limit and the ledger's spend so far this period.
   * Omitted (no limit) deletes the snapshot.
   */
  period?: { kind: PeriodKind; capMicrocents: number; spentMicrocents: number };
  /** The spend counters as read BEFORE the ledger total (readSpendCounters). */
  observedBefore?: { tokens: number; microcents: number } | null;
  nowMs?: number;
}): Promise<RebuildResult> {
  const keys = periodKeys(params.nowMs ?? Date.now());
  const open = await listOpenHolds(params.agentId, REBUILD_HOLD_SCAN_LIMIT, true);
  const computedReservedTokens = open.reduce((sum, h) => sum + h.estimateTokens, 0);
  const computedReservedMicrocents = open.reduce((sum, h) => sum + h.estimateMicrocents, 0);

  const res = await redis().eval(
    REBASE_LUA,
    [
      k.epoch(params.agentId),
      k.spent(params.agentId),
      k.spentCost(params.agentId),
      k.reserved(params.agentId),
      k.reservedCost(params.agentId),
      k.fmt(params.agentId),
      k.pbase(params.agentId),
    ],
    [
      params.epoch,
      String(int(params.spentTokens)),
      String(int(params.spentMicrocents)),
      String(computedReservedTokens),
      String(computedReservedMicrocents),
      ACCT_FORMAT,
      params.period?.kind ?? "",
      params.period ? (params.period.kind === "day" ? keys.day : keys.month) : "",
      String(int(params.period?.spentMicrocents ?? 0)),
      String(int(params.period?.capMicrocents ?? 0)),
      params.observedBefore ? String(int(params.observedBefore.tokens)) : "",
      params.observedBefore ? String(int(params.observedBefore.microcents)) : "",
    ]
  );
  const [reservedTokens, reservedMicrocents, seeded] = codes(res);

  return {
    reservedTokens,
    reservedMicrocents,
    computedReservedTokens,
    computedReservedMicrocents,
    openHolds: open.length,
    seededReserved: seeded !== 0,
    truncated: false,
  };
}

/**
 * Record in Postgres that this agent's hot-path budget counters now exist.
 *
 * The other half of `openHold`'s `epochToPersist`. Until this lands, a Redis
 * flush for the agent is undetectable — so it is written eagerly, on the first
 * budgeted call, rather than lazily.
 *
 * ONLY EVER WRITES A ROW THAT HAS NO EPOCH YET (`is null` on `budget_epoch`).
 * The guard was on the TIMESTAMP until 0057 gave "timestamp set, epoch null" a
 * meaning — the cutover marker for an agent that was spending before
 * generations existed. Such an agent mints an epoch like any other and has to
 * be able to record it; a timestamp guard matched no row and left it minting a
 * fresh epoch on every call, permanently unfenced. Both consequences below hold
 * identically on the epoch:
 *
 *   * Concurrent first-inits converge. Whichever call wins writes the epoch it
 *     read from Redis; the others match no row and change nothing. Since all of
 *     them read the SAME live epoch out of the open script, they would write the
 *     same value anyway — the guard makes that a fact rather than a hope.
 *   * It can never overwrite an established agent's epoch. An overwrite is
 *     exactly what a rebuild is for, and a rebuild is audited; this path is not,
 *     so it must not be able to perform one.
 *
 * THROWS ON A FAILED WRITE, and the caller depends on that. The proxy awaits
 * this and forwards nothing if it rejects: a matching durable generation, or no
 * upstream call. This comment used to say the opposite — "best-effort, it must
 * never fail the request" — which was true of the version that ran inside
 * `waitUntil`, and became false when the call site was hardened around it while
 * this function was left alone.
 *
 * What made the drift invisible is that supabase-js RESOLVES a failed statement
 * with `{ error }` rather than throwing. A statement timeout, an RLS denial or a
 * dead connection all returned normally here, so the caller's catch could not
 * fire and the request went upstream believing the generation was durable. For
 * a first-init that is the whole hole again: Postgres keeps saying "never
 * established", so a later Redis loss is undetectable, and the agent's spend
 * history is handed back as fresh capacity.
 */
export async function establishBudgetState(agentId: string, epoch: string): Promise<void> {
  const db = serviceClient();
  const { error } = await db
    .from("agents")
    .update({ budget_epoch: epoch, budget_state_established_at: new Date().toISOString() })
    .eq("id", agentId)
    .is("budget_epoch", null);
  // Matching no row is SUCCESS, not failure: it is the guard doing its job on a
  // row that already carries an epoch. Only a real error rejects.
  if (error) {
    throw new Error(`budget state not established: ${error.code ?? "unknown"} ${error.message ?? ""}`.trim());
  }
}
