// Flow C — identity-aware reverse proxy.
//
// /v1/:provider/*  (OpenAI/Anthropic-shaped SDK traffic, Authorization: Bearer <visa>)
//
// Pipeline (target <15ms overhead before upstream on the cache-hit path):
//   1 verify visa  2 kill switch  3 scope + endpoint  4 current policy
//   5 budget reserve (atomic)  6 resolve key (encrypted cache | Vault RPC)
//   7 inject + forward  8 stream tee  9 waitUntil reconcile + audit log
export const runtime = "edge";

import { issuerOrRequestOrigin, parseIssuer } from "@/lib/issuer";
import { waitUntil } from "@vercel/functions";
import { schedulePauseCascade } from "@/lib/standing/cascade";
import { hasPeriodSnapshot } from "@/lib/state/period-snapshot";
import { readClientLineage, sessionStoppedMessage, subagentCapMessage } from "@/lib/client-lineage";
import { verifyVisa } from "@/lib/auth/visa";
import { isBlocked, readKillState, withRecordedSessionStop } from "@/lib/state/killswitch";
import { passKillOptions } from "@/lib/state/pass-revocation";
import {
  isSuspended,
  getCachedEndpoint,
  getCachedKey,
  readCredentialFence,
  setCachedEndpoint,
  setCachedKey,
  purgeAgentPolicy,
} from "@/lib/state/redis";
import {
  openHold,
  settleKnown,
  settleUnknown,
  releaseUndispatched,
  consumeDispatchPermission,
  establishBudgetState,
  type SettleResult,
  type DispatchPermissionResult,
} from "@/lib/state/holds";
import { readDelegationRevocation } from "@/lib/state/delegation";
import { readCurrentAgentPolicyAndShadow } from "@/lib/state/policy";
import { pauseLine, pauseMessage, pauseReached, readPauseView, type PauseLine } from "@/lib/budget-pause";
import { claimStopPoll, pausePromptOpen, readPauseLift, stopPromptOpen } from "@/lib/state/pause";
import { seal, open } from "@/lib/crypto/aesgcm";
import { sealContext } from "@/lib/crypto/seal-context";
import { serviceClient } from "@/lib/supabase";
import { noteUnknownCoverage } from "@/lib/injection-coverage";
import { findInjectionTells, injectionHmacKey, injectionReceiptClaim, injectionScanFailed, type InjectionFinding } from "@/lib/injection-guard";
import { PROXY_TAINT_WAIT_MS } from "@/lib/injection-hold";
import { recordInjectionFindings, redisSeenStore, type FindingsDb } from "@/lib/injection-findings";
import { taintFromFindings } from "@/lib/state/taint";
import {
  canonicalEndpointPath,
  isModelListingIndex,
  // Shared since Ollama's metadata calls settle through it (it also feeds the
  // workspace-allowance exemption in the private block).
  isModelListing,
  isOllamaNativeEndpoint,
  isRootRelativeEndpoint,
  isEmbeddingsEndpoint,
  isResponsesEndpoint,
  secretGuardMode,
  injectionGuardMode,
  subagentAllowlist,
  subagentSessionCapCents,
  sessionAlertCents,
  loopBreakerRepeats,
  sessionCaps,
} from "@/lib/scope";
import { SESSION_STATE_MESSAGE, loopFingerprint, loopPausedMessage, sessionCapMessage, sessionLedgerJti } from "@/lib/runaway";
import { checkLoop, checkSessionCaps } from "@/lib/state/runaway";
import { filterModelListingToScope } from "@/lib/providers/model-listing";
import {
  POLICY_UNREADABLE,
  evaluateGate,
  type GateInput,
  type GatePolicyInput,
  type GateRateLimitInput,
} from "@/lib/gate";
import {
  costMicrocents,
  costMicrocentsForUsage,
  demoCostMicrocents,
  estimateEmbeddingUsage,
  estimateTokenUsage,
  holdMicrocents,
  isPricedEndpoint,
  MICROCENTS_PER_CENT,
  requestsLongCacheWrite,
  unpricedRequestOption,
} from "@/lib/pricing";
import {
  createUsageTransform,
  usageFromJson,
  NO_USAGE,
  type Usage,
  type UsageProtocol,
} from "@/lib/usage/parseStream";
import { writeLog, mirrorSpend, type AuthMethod } from "@/lib/log";
import { outputLimitShape, requestedOutputTokens } from "@/lib/output-limit";
import { serverSideToolUse, serverToolLabel, serverToolRefusalMessage } from "@/lib/providers/server-side-tools";
import { periodStart, secondsUntilPeriodEnd, type PeriodKind, type PeriodLimit } from "@/lib/period";
import { livePolicyRevision, shadowRevision, stampShadowVerdict } from "@/lib/policy-shadow";
import { signReceipt, type OwnerClaim } from "@/lib/receipt";
import { readCurrentOwner } from "@/lib/owner/current";
import {
  isProvider,
  upstreamBaseUrl,
  authHeaders,
  providerAttributionHeaders,
  usesOpenAiUsageShape,
  providerRequiresEndpoint,
  type ProviderId,
} from "@/lib/providers";
import { classifyUpstreamFailure, isClassifiableStatus } from "@/lib/providers/exhaustion";
import { buildAlternatives } from "@/lib/providers/alternatives";
import { readProvidersWithKeys } from "@/lib/providers/available";
import {
  MAX_FALLBACKS,
  failoverReasonFor,
  mayHaveBeenBilled,
  type FailoverReason,
  type FallbackEntry,
} from "@/lib/providers/fallbacks";
import { readCurrentAgentFallbacks } from "@/lib/state/fallbacks";
import { budgetNoticeSent, claimBudgetNotice, markBudgetNotice } from "@/lib/state/budget-notice";
import { noteHeadsUp } from "@/lib/budget-headsup";
import { readPeriodCounted } from "@/lib/budget-view";
import type { SenderProofObservation } from "@/lib/sender-constraint";
import {
  endpointPolicy,
  forwardableUpstreamSearch,
  isEndpointAllowedFor,
  joinUpstream,
  versionlessUpstreamPath,
  serverRootOf,
} from "@/lib/providers/endpoint";
import { rateLimit } from "@/lib/ratelimit";
import { readBoundedBody } from "@/lib/http/bounded-body";
import { readBounded, SERVICE_INSPECT_MAX_BYTES } from "@/lib/services/wire";
import { scheduleTripwireSeen } from "@/lib/tripwire/gateway";
import { captureError as captureUnredactedError, captureGuardEvent, captureSecurityEvent, logFailOpen } from "@/lib/observability";
import { alertForGatewayStatus, notifyWorkspace } from "@/lib/alerts/workspace";
import { pollTelegramDecisions } from "@/lib/alerts/approvals";
import { noteSessionSpend } from "@/lib/alerts/session-spend";
import { redactProviderError, redactSecretsInText, redactingStream, secretsToRedact } from "@/lib/providers/secret-redaction";
import {
  createSecretWatchStream,
  findSecrets,
  redactSecrets,
  redactSecretsInText as redactGuardedText,
  secretKinds,
  secretRefusalMessage,
} from "@/lib/secret-guard";
import { forwardableAnthropicBeta } from "@/lib/providers/anthropic-beta";
import { anthropicMessageControls } from "@/lib/providers/anthropic-message-controls";
import { openrouterHoldMicrocents, openrouterModelSelectionField, withMaxPrice } from "@/lib/providers/openrouter";
import { openrouterCeilingFor } from "@/lib/providers/openrouter-price";
import { withReportedServiceTier } from "@/lib/providers/service-tier";
import {
  hostedToolPlan,
  hostedToolReserve,
  hostedToolTokens,
  requestAdvisors,
  totalWithHostedTools,
  withDefaultToolCaps,
} from "@/lib/providers/hosted-tools";
import { err, errMessage } from "@/lib/gateway/responses";
import {
  authenticateGatewayRequest,
  enforceSenderConstraint,
  principalSuspended,
  type PassportAuthMethod,
  type VisaScope,
} from "@/lib/gateway/authenticate";
import { dispatchStopChecker, passportExpiryRefusal } from "@/lib/gateway/dispatch-stops";
import { PROXY_RATE_LIMIT, PROXY_RATE_WINDOW_S } from "@/lib/gateway/limits";
import { resolveCallMission, type CallMission } from "@/lib/mission/gate";
import { MISSION_REQUIRED_MESSAGE } from "@/lib/mission/messages";
import { missionOnlyOf } from "@/lib/mission/only";
import { missionModelDecision } from "@/lib/mission/enforce";
import { UPSTREAM_TIMEOUT_MESSAGE, upstreamFirstByteDeadlineMs } from "@/lib/providers/upstream-deadline";
import { recordMissionDecision } from "@/lib/state/mission";
import { approvalWaitMs, awaitApproval } from "@/lib/approvals/gate";
import { approvalFingerprint } from "@/lib/approvals/fingerprint";
import type { ReceiptMissionDecision } from "@/lib/receipt";
import { unpricedUnderPeriodLimitMessage } from "@/lib/new-agent-spend-limit";


const KEY_CACHE_TTL_S = 60;
const POLICY_RATE_WINDOW_S = 60 * 60;
// RESERVE_MARKER_TTL_S is deliberately GONE, not merely unused. It existed so a
// crashed reconcile would "self-heal" when its marker expired — and that
// mechanism was the bug: it released real money on a timer, for calls that had
// genuinely been billed. A hold now never expires while it is open. If you find
// yourself wanting a TTL back on the hot path, read lib/state/holds.ts first;
// tests/holds.redis.test.ts asserts `TTL == -1` on an open hold precisely so
// this cannot come back as hygiene.
// Generous cap for an LLM request body (large prompts are legitimate) while still
// bounding memory/CPU against an oversized payload DoS.
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// A provider error body is a few hundred bytes. A provider that DECLARES a larger
// one is not sending something the exhaustion classifier could match, so it
// streams through unread. This bounds the declared case only — see the gate at
// the !upstream.ok branch for why an undeclared length is still inspected.
const MAX_ERROR_BODY_BYTES = 64 * 1024;
// The primary plus every configured fallback. Enforced in the loop independently
// of the list's own length cap, so one client request can never fan out across
// providers even if a longer list reaches the column some other way.
const MAX_ATTEMPTS = 1 + MAX_FALLBACKS;

// Body-only guidance shared by provider and demo budget refusals; never use
// request headers or URL to choose the dashboard's public origin.
function budgetRefusalBody(error: "blocked_budget" | "blocked_budget_period" | "blocked_budget_pause", agentId: string, detail?: string) {
  const messages = {
    blocked_budget: "This call would exceed this agent's cumulative spending limit; the owner can raise it on the agent's page.",
    blocked_budget_period: "This call would exceed this agent's spending limit for this period; the owner can raise it on the agent's page or wait for the period to reset.",
    blocked_budget_pause: "This agent reached its budget pause line; the owner can temporarily lift the pause on the agent's page while the spending limit still applies.",
  };
  const origin = parseIssuer(process.env.PASSCONTROL_ISSUER);
  return {
    error,
    message: detail ?? messages[error],
    ...(origin ? { dashboard: `${origin}/dashboard/agents/${encodeURIComponent(agentId)}#agent-operate` } : {}),
  };
}


interface Ctx {
  params: Promise<{ provider: string; path: string[] }>;
}

type ServiceDatabase = ReturnType<typeof serviceClient>;
type GateBaseInput = Omit<
  GateInput,
  "policy" | "policyFailClosed" | "policyRateLimit" | "budget"
>;

const BLOCKED_POLICY_STATUS = "blocked_policy" satisfies Parameters<typeof writeLog>[0]["status"];

/**
 * The custom endpoint for this (agent, provider), or null for the built-in host.
 *
 * Three properties worth stating, because each is a decision.
 *
 * IT IS RE-VALIDATED, NOT TRUSTED. A row written while `PROVIDER_ENDPOINT_MODE`
 * allowed something must not be reached after the operator narrowed it, and a
 * value stored under an older rule must not be honoured by a newer one. Validate
 * on write AND on read, and let them agree.
 *
 * IT SHORT-CIRCUITS WHEN THE GATE IS OFF. That is the default, so on a
 * deployment that has not opted in this costs no Redis read and no database read
 * at all — the feature is absent rather than merely disabled.
 *
 * ITS CACHE IS UNSEALED. An endpoint is an address, not secret material, so it
 * does not go through lib/crypto/aesgcm.ts, and the empty string is a real
 * cached value meaning "this credential has none" — caching that absence is what
 * keeps the common case off the database.
 */
type EndpointResolution =
  /**
   * A real answer: the endpoint to use (null meaning the provider's own host),
   * and WHICH credential said so. That id is what step 6 fetches the secret for,
   * so the key and the address cannot come from two different rows. It is null
   * when the tenant has no credential for this provider at all.
   */
  | {
      known: true;
      endpoint: string | null;
      /**
       * The credential HAS a stored address and the current policy does not admit
       * it. `endpoint` is then null, and that null must NOT be read as "use the
       * provider's own host": the key belongs to that other server (cloud review
       * 2026-11-03, A1). The call is refused before the key is fetched.
       */
      refused: boolean;
      credentialId: string | null;
      /**
       * The credential invalidation fence as it stood when this resolution
       * began. Two jobs: it conditions the cache fill, and step 6 re-reads it
       * before dispatch so a rotation landing between the address and the secret
       * refuses the call instead of pairing them. Read in every mode since A1;
       * null when the fence itself could not be read.
       */
      fence: string | null;
    }
  /** No answer at all. NOT the same thing as "no endpoint", and must not become it. */
  | { known: false };

/**
 * The sealed secret inside a credential-bound cache bundle, or null.
 *
 * Null on anything unexpected — a different credential, an unparseable value, a
 * bare string left by a build that did not bind them. Every one of those is a
 * cache MISS, which costs one RPC. The alternative is using key material whose
 * origin cannot be established, next to an address that names a specific server.
 */
function unbindCachedKey(raw: string, credentialId: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { c?: unknown; k?: unknown };
    if (parsed?.c !== credentialId) return null;
    return typeof parsed.k === "string" ? parsed.k : null;
  } catch {
    return null;
  }
}

async function resolveEndpoint(
  db: ServiceDatabase,
  userId: string,
  agentId: string,
  provider: string
): Promise<EndpointResolution> {
  const policy = endpointPolicy();
  // Read on EVERY deployment, the gate off included (cloud review 2026-11-03, A1,
  // owner's call). Off used to short-circuit here with "no endpoint" and never read
  // the row, so a key saved with its own address (stored while the gate was on, or
  // under a wider mode) went to the provider's public host instead. Off admits no
  // address except Azure's own suffixes (`isEndpointAllowedFor`); a stored one it
  // does not admit is now `refused`. The cost is the gate-on cost: the fence and
  // the endpoint cache, and one query on a miss.

  // Read FIRST, before the cache and before the row, because this value has to
  // predate everything it will later be compared against. Taken on the hit path
  // as well as the miss path: step 6 uses it to prove the address and the secret
  // belong to the same generation, and an address served from cache is exactly
  // the case where they can have drifted apart.
  //
  // One Redis GET, paid only by deployments that turned custom endpoints on.
  let fence: string | null = null;
  try {
    fence = await readCredentialFence(agentId, provider);
  } catch {
    fence = null;
  }

  const admit = (value: string | null, credentialId: string | null): EndpointResolution => {
    const allowed = Boolean(value) && isEndpointAllowedFor(provider, value, policy);
    return { known: true, endpoint: allowed ? value : null, refused: Boolean(value) && !allowed, credentialId, fence };
  };

  try {
    const cached = await getCachedEndpoint(agentId, provider);
    // A cached endpoint carries the credential it came from, after `|`. An entry
    // without one is from a build that did not bind them and is treated as a
    // miss: re-reading costs one query, and pairing a secret with an address
    // whose origin is unknown is the defect this is here to prevent.
    if (cached !== null && cached.includes("|")) {
      const [id, ...rest] = cached.split("|");
      return admit(rest.join("|") || null, id || null);
    }
  } catch {
    // A cache read failure falls through to the source of truth.
  }

  let stored: string | null = null;
  let credentialId: string | null = null;
  try {
    // `error` is read, and that is the whole point of this block.
    //
    // supabase-js reports a query failure by RETURNING `{ data: null, error }`,
    // not by throwing — so the catch below never sees one, and destructuring
    // only `data` made a failed read indistinguishable from a credential that
    // has no endpoint. The consequence of that guess was to send a real provider
    // credential to the built-in provider host: for a key provisioned for
    // someone else's server (LiteLLM, vLLM, an internal gateway) that is the
    // wrong destination, not a safe default. It also CACHED the guess, so one
    // transient blip pinned the wrong host for the whole TTL.
    // Scoped by the credential's OWN tenant column, and no embed.
    //
    // This read used to select `endpoint_base_url, agents!inner(id)` and filter
    // `agents.id`, which PostgREST cannot plan: `provider_credentials` and
    // `agents` have no foreign key between them — each references `users`. Real
    // PostgREST answers PGRST200 / HTTP 400, the `error` branch below correctly
    // reads that as "unknown", and the caller correctly refuses. All three of
    // those behaved as designed; the query was simply impossible, so with the
    // gate ON every call 502'd, for every provider, custom endpoint or not. The
    // endpoint cache could never mask it either: setCachedEndpoint has exactly
    // one call site, at the tail of this function, so a warm entry required a
    // read that never once succeeded.
    //
    // `userId` is the agent's owner, re-derived from the agents row at issuance
    // (mintVisa takes `agent.user_id`) or read live by the direct-key RPC — the
    // same identity kill state, policy and allowance are already read with in
    // this handler. `get_provider_key` re-derives ownership independently, so
    // the key and this address are chosen by two different readings of the same
    // fact; see S-01 in daybreakblue-1 for why that pairing is not yet bound.
    //
    // `.maybeSingle()` is a guarantee, not an assumption: 0027's partial unique
    // index on `(user_id, provider) where is_active` allows at most one active
    // credential per tenant per provider.
    const { data, error } = await db
      .from("provider_credentials")
      .select("id, endpoint_base_url")
      .eq("user_id", userId)
      .eq("provider", provider)
      // The SAME selection rule get_provider_key uses — the chosen credential,
      // else the legacy oldest-first pick. This used to filter `is_active = true`
      // instead, which disagrees with the decrypt path for a tenant that has
      // never marked one active: the key came from the oldest row while this read
      // found nothing and reported "no custom endpoint", sending that key to the
      // provider's own host. One rule, or they drift apart again.
      .order("is_active", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    const row = data as { id?: unknown; endpoint_base_url?: unknown } | null;
    stored = typeof row?.endpoint_base_url === "string" ? row.endpoint_base_url : null;
    credentialId = typeof row?.id === "string" ? row.id : null;
  } catch {
    // Not knowing where a credential goes is a reason to refuse the call, and
    // the caller does exactly that. Deliberately NOT cached: caching an unknown
    // as an absence is how one blip outlives itself by a minute.
    //
    // This is the same direction as the direct-key rule in CLAUDE.md invariant
    // 3 — an unreadable credential was not authenticated — and the opposite of
    // the kill switch, which fails open because Redis suspend is its backstop.
    // There is no backstop for a destination.
    return { known: false };
  }

  // An empty result with no error IS an answer: this credential has no endpoint.
  // Caching that absence is what keeps the common case off the database.
  waitUntil(
    setCachedEndpoint(
      agentId,
      provider,
      `${credentialId ?? ""}|${stored ?? ""}`,
      KEY_CACHE_TTL_S,
      fence
    )
  );
  return admit(stored, credentialId);
}

/**
 * What the LIVE policy's hourly counter was asked, and what it answered.
 *
 * `cap` is the limit the reading was taken FOR. Without it a `{success:true}`
 * is just a boolean with no question attached, and handing it to a candidate
 * that caps something else asserts an answer nobody computed.
 */
interface HourlyObservation {
  cap: number | null;
  reading?: GateRateLimitInput;
}

/**
 * What the shadow policy WOULD have decided for this call.
 *
 * Four rules, and every one of them is the difference between a diagnostic and
 * a liability:
 *
 *  1. It is the SAME evaluateGate, called a second time with the candidate
 *     value. Not a reimplementation — a second implementation could disagree
 *     with enforcement, and a shadow verdict that does not predict the real one
 *     is worse than no shadow verdict, because an operator would promote on it.
 *
 *  2. It does NOT take the rate limit again. `rateLimit()` mutates a counter, so
 *     a shadow evaluation that charged it would make observing the system change
 *     it — the operator's hourly cap would be consumed twice as fast for having
 *     switched shadow mode on. The reading the live gate already took is passed
 *     straight through.
 *
 *  3. It only uses that reading when it answers the CANDIDATE's question. The
 *     reading is a boolean decided against the live cap: `{success:true}` at a
 *     cap of 10 says nothing about a draft that caps at 1, and a draft that caps
 *     anything while the live policy caps nothing has no reading in existence at
 *     all — the counter was never touched. In both cases there is no observation
 *     to report, so this returns null and the attempt is recorded with NO
 *     verdict. "No measurement" is the true answer; "allow" is a confident false
 *     one, on precisely the rule the operator is trialling. Predicting a
 *     different cap would need a second, real counter, and creating one would
 *     break rule 2.
 *
 *  4. It cannot throw. This runs on the path that resolves a provider
 *     credential; diagnostics that can 500 a proxied call are strictly worse
 *     than no diagnostics.
 *
 * Returns null when the shadow policy decided nothing worth recording — which
 * includes the case where an earlier gate (kill, suspend, scope, endpoint)
 * denied. Those inputs are identical in both runs, so the shadow policy was
 * never reached and recording its "deny" would attribute someone else's refusal
 * to a rule being trialled.
 */
function shadowVerdict(
  shadow: unknown,
  base: GateBaseInput,
  hourly: HourlyObservation
): string | null {
  try {
    if (shadow === null || shadow === undefined) return null;
    const policy: GatePolicyInput = { kind: "value", value: shadow };
    // The DRAFT's sub-agent allowlist, not the live one: otherwise the counts
    // would report "allow" for sub-agent calls the draft would refuse, and an
    // operator would promote it on that evidence. A refusal by it is recorded as
    // the draft's deny, which is what it is.
    if (base.subagent) base = { ...base, subagent: { agent: base.subagent.agent, allow: subagentAllowlist(shadow) } };
    const draftDeniedSubagent = (g: ReturnType<typeof evaluateGate>) =>
      g.deniedBy === "scope" && g.steps.some((s) => s.rule === "scope:subagent_no_match");
    const policyFailClosed = process.env.POLICY_FAIL_CLOSED === "true";

    // First pass with no reading, exactly as the live evaluation begins. It
    // answers two questions at once: whether a rule (deny, window, malformed)
    // decides before the counter is ever consulted, and — if not — which cap the
    // candidate would need a reading for.
    const first = evaluateGate({ ...base, policy, policyFailClosed });
    if (draftDeniedSubagent(first)) return "deny:policy";
    const needs = first.policyRateLimitRequired;
    if (needs === null) {
      if (first.deniedBy === "policy") return "deny:policy";
      return first.verdict === "allow" ? "allow" : null;
    }
    if (hourly.reading === undefined || hourly.cap !== needs) return null;

    const second = evaluateGate({ ...base, policy, policyFailClosed, policyRateLimit: hourly.reading });
    if (second.deniedBy === "policy") return "deny:policy";
    return second.verdict === "allow" ? "allow" : null;
  } catch {
    // Never observable to the caller, by construction.
    return null;
  }
}

async function evaluateCurrentPolicyGate(
  db: ServiceDatabase,
  userId: string,
  agentId: string,
  base: GateBaseInput,
  budget: { tokens: number | null; microcents: number | null; period?: { kind: PeriodKind; microcents: number } },
  current?: Awaited<ReturnType<typeof readCurrentAgentPolicyAndShadow>>,
  policyFailClosed = process.env.POLICY_FAIL_CLOSED === "true"
): Promise<{
  gate: ReturnType<typeof evaluateGate>;
  policy: GatePolicyInput;
  policyRateLimit?: GateRateLimitInput;
  /** The candidate document itself, so each fallback can be judged by it too. */
  shadow: unknown;
  /** Which candidate it is. Stamped onto every verdict; see lib/policy-shadow.ts. */
  shadowRev: string | null;
  /** Which complete live rule set this call evaluated. Signed into its receipt. */
  liveRev: string;
  /** The live counter question and its answer, for shadowVerdict's rule 3. */
  hourly: HourlyObservation;
  shadowWould?: string;
  /**
   * What Postgres knows about this agent's budget counters, carried out of the
   * read that already happened. Rides to the open script as an argument so the
   * loss check costs no extra round trip and is evaluated inside the same
   * atomic script that moves the money.
   */
  budgetState: { epoch: string | null; established: boolean };
}> {
  const { policy: currentPolicy, shadow, budgetState } =
    current ?? (await readCurrentAgentPolicyAndShadow(db, userId, agentId));
  const policy: GatePolicyInput =
    currentPolicy === POLICY_UNREADABLE
      ? { kind: POLICY_UNREADABLE }
      : { kind: "value", value: currentPolicy };
  const liveRev = effectiveLivePolicyRevision(
    currentPolicy,
    base.scopes ?? [],
    budget,
    policyFailClosed
  );

  if (currentPolicy === POLICY_UNREADABLE) {
    logFailOpen("policy_read");
  }

  let gate = evaluateGate({
    ...base,
    policy,
    policyFailClosed,
  });
  let policyRateLimit: GateRateLimitInput | undefined;
  // The cap the LIVE policy required, which is the question the counter was
  // asked. Carried alongside the answer so a candidate with a different cap
  // cannot be judged by it.
  const liveCap = gate.policyRateLimitRequired;
  if (!gate.deniedBy && liveCap !== null) {
    policyRateLimit = await rateLimit(
      `policy-hour:${userId}:${agentId}`,
      liveCap,
      POLICY_RATE_WINDOW_S
    );
    gate = evaluateGate({
      ...base,
      policy,
      policyFailClosed,
      policyRateLimit,
    });
  }

  const hourly: HourlyObservation = {
    cap: liveCap,
    ...(policyRateLimit ? { reading: policyRateLimit } : {}),
  };
  const shadowRev = shadowRevision(shadow);
  // After the live gate is final, so it can be handed the reading that gate
  // actually used rather than taking one of its own.
  const would = shadowVerdict(shadow, base, hourly);
  const shadowWould = would === null ? undefined : stampShadowVerdict(would, shadowRev);

  return {
    gate,
    policy,
    ...(policyRateLimit ? { policyRateLimit } : {}),
    shadow,
    shadowRev,
    liveRev,
    hourly,
    budgetState,
    ...(shadowWould ? { shadowWould } : {}),
  };
}

function effectiveLivePolicyRevision(
  policy: unknown,
  scopes: readonly VisaScope[],
  budget: {
    tokens: number | null;
    microcents: number | null;
    period?: { kind: PeriodKind; microcents: number };
  },
  policyFailClosed: boolean
): string {
  return livePolicyRevision({
    policy:
      policy === POLICY_UNREADABLE
        ? { state: "unreadable" }
        : { state: "value", value: policy },
    scopes,
    budget,
    policyFailClosed,
  });
}

/**
 * The ledger's spend so far this period, in micro-cents, for the one open that
 * finds no period snapshot (K1). Service role: agent_period_spend is not granted
 * to tenants. Null on ANY failure — every caller refuses rather than guesses.
 */
async function readLedgerPeriodSpend(agentId: string, kind: PeriodKind, nowMs: number): Promise<number | null> {
  try {
    const { data, error } = await serviceClient().rpc("agent_period_spend", {
      p_agent_id: agentId,
      p_since: periodStart(kind, nowMs).toISOString(),
    });
    if (error) return null;
    const row = (Array.isArray(data) ? data[0] : data) as { spent_microcents?: unknown } | undefined;
    const value = Number(row?.spent_microcents);
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** The live row's periodic limit, as the hold script's vocabulary. */
function periodFromRead(
  read: { known: true; kind: PeriodKind | null; cents: number | null } | { known: false } | undefined
): Exclude<PeriodLimit, { mode: "skip" }> {
  if (!read || !read.known) return { mode: "unknown" };
  if (read.kind === null || read.cents === null) return { mode: "none" };
  return {
    mode: "set",
    kind: read.kind,
    capMicrocents: Math.round(read.cents * MICROCENTS_PER_CENT),
  };
}

/**
 * The caps a receipt's `pol` attests to, with the periodic limit ADDED ONLY
 * WHEN SET — so every agent without one keeps a byte-identical revision.
 */
function withPeriod(
  budget: { tokens: number | null; microcents: number | null },
  period: PeriodLimit
): { tokens: number | null; microcents: number | null; period?: { kind: PeriodKind; microcents: number } } {
  return period.mode === "set"
    ? { ...budget, period: { kind: period.kind, microcents: period.capMicrocents } }
    : budget;
}

function policyBlockDetails(gate: ReturnType<typeof evaluateGate>): {
  reason: "deny" | "window" | "malformed" | "rate_limit" | "unreadable" | "output_limit";
  rule: string;
  status: 403 | 429;
  /** The output ceiling, on an `output_limit` refusal only. */
  limit?: number;
} {
  const step = gate.steps.find((candidate) => candidate.name === "policy");
  const rule = step?.rule ?? "policy:malformed";
  if (rule.startsWith("max_output_tokens:")) {
    return {
      reason: "output_limit",
      rule,
      status: 403,
      ...(step?.limit !== undefined ? { limit: step.limit } : {}),
    };
  }
  const reason =
    rule === "policy:unreadable"
      ? "unreadable"
      : rule === "max_requests_per_hour"
        ? "rate_limit"
        : rule === "policy:malformed"
          ? "malformed"
          : rule === "windows:no_match"
            ? "window"
            : "deny";
  return { reason, rule, status: step?.httpStatus === 429 ? 429 : 403 };
}

/**
 * The one policy refusal that names its rule to the agent (owner decision D3,
 * 2026-09-26). A deny rule or a window stays opaque — the caller learns only
 * `blocked_policy` — but an output ceiling is a CONTRACT the request has to
 * meet, and an agent told nothing cannot meet it: it would resend the same body
 * forever. So this says which rule, why, and the ceiling.
 */
function outputLimitRefusal(
  policy: ReturnType<typeof policyBlockDetails>,
  receiptId: string
): Response {
  const why = policy.rule.slice("max_output_tokens:".length);
  return new Response(
    JSON.stringify({
      error: "blocked_policy",
      rule: "max_output_tokens",
      reason: why,
      ...(policy.limit !== undefined ? { limit: policy.limit } : {}),
    }),
    {
      status: policy.status,
      headers: {
        "content-type": "application/json",
        "x-passcontrol-receipt-id": receiptId,
        "x-passcontrol-policy-rule": "max_output_tokens",
      },
    }
  );
}

// Claude Code probes `HEAD <base>/api/hello` on every start. Left to Next, a HEAD
// runs the GET handler, fails scope and writes a refusal row each session. A HEAD
// carries no body and is never forwarded, so it cannot be a model call: answered
// here with nothing verified, read, logged or sent. It says only that the gateway
// is up, which any request already says.
export async function HEAD() {
  return new Response(null, { status: 204 });
}

export async function POST(req: Request, ctx: Ctx) {
  return observedHandle(req, ctx);
}
export async function GET(req: Request, ctx: Ctx) {
  return observedHandle(req, ctx);
}

const captureError = captureUnredactedError;

async function observedHandle(req: Request, ctx: Ctx): Promise<Response> {
  let provider: string | undefined;
  const resolvedSecrets: string[] = [];
  try {
    const params = await ctx.params;
    provider = params.provider;
    return await handle(req, params, resolvedSecrets);
  } catch (error) {
    waitUntil(
      captureError(redactProviderError(error, resolvedSecrets), {
        route: "api.proxy",
        method: req.method,
        status: 500,
        provider,
        code: "internal_error",
      })
    );
    return err(500, "internal_error");
  }
}

async function handle(req: Request, params: { provider: string; path: string[] }, resolvedSecrets: string[]): Promise<Response> {
  // Includes earlier failover attempts; every capture in this request uses the
  // credentials resolved so far, including captures in the outer error handler.
  const captureError: typeof captureUnredactedError = (error, context) =>
    captureUnredactedError(redactProviderError(error, resolvedSecrets), context);
  const started = Date.now();
  const { provider: providerRaw, path } = params;

  // Keyless demo provider (local "try it" stack + CI). Env-gated OFF by default,
  // so production has ZERO extra surface. It runs the full real governance
  // pipeline (visa → kill → scope → policy → budget); only the Vault-key resolution +
  // upstream forward is replaced with a synthesized response — it never reaches
  // get_provider_key and never forwards anywhere.
  if (providerRaw === "demo") {
    return demoEnabled() ? handleDemo(req, path, started) : err(404, "unknown_provider");
  }

  if (!isProvider(providerRaw)) return err(404, "unknown_provider");
  const provider: ProviderId = providerRaw;

  // Defense-in-depth: the upstream URL is built by string-joining these segments
  // onto a fixed allowlisted host. Reject traversal/encoded-traversal segments so
  // the path can't be manipulated into an unexpected shape. (No filesystem is
  // touched — this only guards the constructed upstream path.)
  if (path.some((seg) => seg === ".." || seg.includes("/") || /%2e%2e/i.test(seg))) {
    return err(400, "invalid_path");
  }

  // ── 1. Authenticate passport visa or Direct Agent Key ─────────────────────
  // This route accepts a WORKER's visa (Bet D, ver 3): it is the one route that
  // enforces a delegation's revocations and caps, below. No other door opts in.
  const authenticatedAt = Date.now();
  const authentication = await authenticateGatewayRequest(req, provider, "api.proxy", { acceptDelegated: true });
  if (!authentication.ok) return authentication.response;
  const { principal, db, credentialToken } = authentication;
  const passportKill = principal.kind === "passport"
    ? authentication.kill ?? await readKillState(principal.userId, passKillOptions(principal))
    : undefined;
  const agentId = principal.agentId;
  const userId = principal.userId;
  const scopes = principal.scopes;
  // Observability already calls this field `jti`; for a direct call it carries
  // the per-call credential-use id, never a fabricated visa id.
  const credentialUseId = crypto.randomUUID();
  const jti = principal.kind === "passport" ? principal.visaJti : credentialUseId;
  // Named here so the id can travel in a response header before the log row —
  // and the signed receipt inside it — exists. The proof is built and signed
  // later, in waitUntil; the hot path costs one uuid and one header.
  const receiptId = crypto.randomUUID();
  // The caps AS THE CREDENTIAL CARRIES THEM. For a passport visa these are `bt`
  // and `bc`, minted when the visa was issued and authenticated ever since — so
  // on their own they are a snapshot up to a full visa lifetime old. They are
  // the fallback below, not the answer: see S3-04.
  const visaCapTokens: number | null = principal.budgetTokens;
  const visaCapMicrocents: number | null =
    principal.budgetCents == null
      ? null
      : Math.round(Number(principal.budgetCents) * MICROCENTS_PER_CENT);
  // `principal.spentTokens` / `.spentMicrocents` — the visa's `st`/`sc` claims —
  // are deliberately READ BY NOTHING NOW. They used to seed the hot-path spend
  // counters, and that seed was a way to create capacity: the claims are minted
  // from `agents.spent_*`, a best-effort mirror lib/log.ts drops silently on RPC
  // failure, so a cold instance re-seeded from an older, lower number.
  //
  // The claims stay IN the visa — removing them is a visa-shape change and out
  // of scope here — they simply stop deciding anything. Authoritative spend now
  // comes from Redis, which is rebuilt from `agent_logs` when it has to be.

  // A proof is authentication, so validate it before a stolen bearer can spend
  // the legitimate agent's request-rate allowance. Direct keys keep their old
  // ordering and remain bearer credentials.
  let currentPolicySnapshot:
    | Awaited<ReturnType<typeof readCurrentAgentPolicyAndShadow>>
    | null = null;
  // Wider than PassportAuthMethod: below, a worker's call becomes `delegated`.
  let passportAuthMethod: Exclude<AuthMethod, "direct_key"> = "passport";
  // Only ever set by observe mode. Rides to the audit row and stops there.
  let senderProofWould: SenderProofObservation | undefined;
  const passportBlocked = Boolean(passportKill && isBlocked(passportKill, agentId));
  if (principal.kind === "passport" && !passportBlocked) {
    currentPolicySnapshot = await readCurrentAgentPolicyAndShadow(db, userId, agentId);
    const senderConstraint = await enforceSenderConstraint(
      req,
      credentialToken,
      principal,
      currentPolicySnapshot,
      passportKill,
      db,
    );
    if (!senderConstraint.ok) return senderConstraint.response;
    passportAuthMethod = senderConstraint.authMethod;
    senderProofWould = senderConstraint.would;
  }
  // A worker acting under a signed delegation from this agent (Bet D). Same
  // enforcement as any passport call, recorded under its own method, because a
  // worker's call must never read as the agent's own (trust boundary 1).
  const delegation = principal.kind === "passport" ? principal.delegation : undefined;
  if (delegation) {
    passportAuthMethod = passportAuthMethod === "passport_proof_per_request" ? "delegated_proof_per_request" : "delegated";
  }

  // Built from the result of the authentication path, never from the flag.
  // This value is carried unchanged into both the signed receipt and audit row.
  // The session and sub-agent the client DECLARED (lib/client-lineage.ts). It is
  // NOT identity, and nothing decides on it: it rides inside the two objects below
  // only because they are spread into every receipt and log row this call writes,
  // refusals included, so no path can forget it. Read from the headers alone, so
  // a call refused before its body is read carries the same lineage as one that
  // completed.
  const lineage = readClientLineage(req.headers);
  const receiptIdentity =
    principal.kind === "passport" && delegation && (passportAuthMethod === "delegated" || passportAuthMethod === "delegated_proof_per_request")
      ? ({
          authMethod: passportAuthMethod,
          passportId: principal.passportId,
          visaJti: principal.visaJti,
          delegation: { actor: delegation.actor, jti: delegation.jti, depth: delegation.depth, chainHash: delegation.chainHash },
          lineage,
        } as const)
      : principal.kind === "passport"
      ? ({
          authMethod: passportAuthMethod === "passport_proof_per_request" ? "passport_proof_per_request" : "passport",
          passportId: principal.passportId,
          visaJti: principal.visaJti,
          lineage,
        } as const)
      : ({
          authMethod: "direct_key",
          agentAccessKeyId: principal.keyId,
          credentialUseId,
          lineage,
        } as const);
  const logIdentity =
    principal.kind === "passport"
      ? ({
          authMethod: passportAuthMethod,
          passportId: principal.passportId,
          jti: principal.visaJti,
          lineage,
          ...(delegation
            ? {
                delegation: {
                  jti: delegation.jti,
                  actor: delegation.actor,
                  chainHash: delegation.chainHash,
                  links: delegation.links.map((l) => l.dlg),
                },
              }
            : {}),
        } as const)
      : ({
          authMethod: "direct_key",
          agentAccessKeyId: principal.keyId,
          credentialUseId,
          lineage,
        } as const);

  // Names the receipt for a GOVERNED decision — one where the gate ran and a row
  // is written. Used only on paths that also call logBlocked/reconcile, so the
  // id in the header always resolves at /api/control/v1/receipts/{id}.
  //
  // Deliberately NOT used for malformed-request rejections (415/413/400) or the
  // rate limit: those write no row, so advertising an id there would hand the
  // caller a reference that 404s. The header's contract is "this id names a
  // decision the gateway recorded", and it has to stay true to be worth having.
  const errR = (status: number, code: string, message?: string) =>
    new Response(JSON.stringify(
      code === "blocked_budget" ? budgetRefusalBody(code, agentId) : message ? { error: code, message } : { error: code }
    ), {
      status,
      headers: { "content-type": "application/json", "x-passcontrol-receipt-id": receiptId },
    });

  // The revocation gate runs before the body is read, deliberately. A receipt
  // written from there has no request to digest, and must say so by omitting the
  // digest rather than reporting one over "". Assigned once the body is read.
  let capturedBody: string | null = null;

  // signReceipt already swallows its own failures, but this call sits INSIDE the
  // argument list of writeLog inside reconcile(). If it ever throws, the tasks
  // array is destroyed before Promise.all forms: the budget reservation is never
  // released and the audit row is lost. Never make a governance path depend on a
  // signing path staying well-behaved — belt and braces, one line.
  // Idea 11: the mission this call runs under, set once it is read (below). Declared
  // here, before every receipt path, because a refusal can sign before the read.
  let boundMission: Extract<CallMission, { kind: "bound" }> | null = null;
  const approvedMissionModels = new Set<string>();
  // Per ATTEMPT and computed at signing time from the attempt's own provider and
  // model, so a failover's receipt cannot carry another attempt's decision. The hash
  // is the revision this request read once; it never changes mid-request.
  const missionReceipt = (attemptProvider: string, model: string | undefined) => {
    if (!boundMission) return {};
    const { record, enforce } = boundMission;
    let decision: ReceiptMissionDecision;
    if (!model) decision = "na";
    else {
      const inside = missionModelDecision(record.document, attemptProvider, model).state === "inside";
      decision = enforce
        ? inside ? "in" : approvedMissionModels.has(`${attemptProvider}\n${model}`) ? "approved" : "out"
        : inside ? "shadow_in" : "shadow_out";
    }
    return { mission: { id: record.id, hash: record.currentHash, decision } };
  };
  const safeReceipt = (input: Parameters<typeof signReceipt>[0]): ReturnType<typeof signReceipt> => {
    try {
      return signReceipt({ ...input, ...missionReceipt(input.provider, input.model) });
    } catch {
      return null;
    }
  };

  // Read at most once per request, and only if a receipt is actually written.
  // Redis-cached for 300s, so the common case costs nothing; resolves to null on
  // any failure, because a receipt with no owner claim is still a valid receipt.
  let ownerRead: Promise<OwnerClaim | null> | null = null;
  const currentOwner = () =>
    (ownerRead ??= readCurrentOwner(db, userId).catch(() => null));

  let blockedLivePeriod: ReturnType<typeof periodFromRead> | undefined;
  let policyRevision: string | undefined;
  // Set once the policy gate has run, and read by the log helpers below —
  // which are defined first, so this is a `let` rather than a parameter on every
  // one of them. Stays undefined when the agent has no shadow policy, and the
  // key is then omitted from the insert entirely (see lib/log.ts).
  let shadowWould: string | undefined;
  // Set at the pause step (4d) when the call goes on with the owner's cheaper
  // model (1.6.0, L7): the model the agent asked for. Declared here, before the
  // log helpers that read it, for the reason `shadowWould` is.
  let switchedFrom: string | null = null;
  let switchedTo: string | null = null;

  const logBlocked = (
    status: Parameters<typeof writeLog>[0]["status"],
    model?: string,
    httpStatus = 403,
    /** blocked_budget_pause: what was reached, for the Telegram button prompt (L4b). */
    pause?: { reached: string; percent: number }
  ) => {
    // Workspace alerts (plans/workspace-alerts.md): after the refusal is
    // decided and answered, inside waitUntil, never awaited by the response.
    // The status filter costs nothing; notifyWorkspace then spends one Redis
    // SET NX before anything else and never throws.
    const alert = alertForGatewayStatus(status);
    if (alert) {
      waitUntil(
        notifyWorkspace({ userId, agentId, type: alert, status, model, origin: issuerOrRequestOrigin(req.url), ...(pause ? { pause } : {}) })
      );
    }
    // A budget pause also cancels the Actions runs this agent left going (idea 14, D3): at most
    // once per window, off the request's path, shadow unless both switches say Live.
    if (status === "blocked_budget_pause") schedulePauseCascade(userId, agentId);
    // The refusal says what a heads-up (L8) would have: this period's is spent.
    if ((status === "blocked_budget_pause" || status === "blocked_budget_period") && blockedLivePeriod?.mode === "set") {
      const kind = blockedLivePeriod.kind;
      waitUntil(markBudgetNotice(agentId, "headsup", kind, Date.now()).catch(() => undefined));
    }
    waitUntil(
      (async () => {
        const receipt = safeReceipt({
            receiptId,
            ...receiptIdentity,
            agentId,
            provider,
            model,
            method: req.method,
            path: path.join("/"),
            rawBody: capturedBody,
            inputTokens: 0,
            outputTokens: 0,
            costMicrocents: 0,
            status,
            httpStatus,
            startedAt: started,
            latencyMs: Date.now() - started,
            policyRevision,
            owner: await currentOwner(),
        });
        return writeLog({
          id: receiptId,
          receipt: receipt instanceof Promise ? await receipt : receipt,
          agentId,
          userId,
          ...logIdentity,
          provider,
          model,
          status,
          latencyMs: Date.now() - started,
          ...(shadowWould ? { policyShadowWould: shadowWould } : {}),
          ...(senderProofWould ? { senderProofWould } : {}),
          // A switched call refused later (a hard limit, a 503): the row says what it asked for.
          ...(switchedFrom && model && model !== switchedFrom ? { requestedModel: switchedFrom } : {}),
        });
      })()
    );
  };

  const captureBlocked = (code: string, status: number, controlScope?: string) =>
    waitUntil(
      captureSecurityEvent(`proxy.${code}`, {
        route: "api.proxy",
        method: req.method,
        status,
        provider,
        agentId,
        jti,
        code,
        controlScope,
      })
    );

  // A pass revocation already known at admission goes straight through
  // the blocked_killed path before reading policy or evaluating a sender proof.
  if (passportKill?.passRevoked) {
    logBlocked("blocked_killed");
    captureBlocked("blocked_killed", 403);
    return errR(403, "blocked_suspended");
  }

  // The passport path began this snapshot before the rate limiter because the
  // sender proof is authentication. Direct keys retain the previous ordering.
  const policyFailClosed = process.env.POLICY_FAIL_CLOSED === "true";
  currentPolicySnapshot ??= await readCurrentAgentPolicyAndShadow(db, userId, agentId);

  // ── The caps that actually gate this call ──────────────────────────────────
  //
  // The live row wins over the credential's snapshot. Lowering a budget used to
  // do nothing to an outstanding passport visa for up to 15 minutes: `verifyVisa`
  // authenticated the stale `bt` perfectly, the proxy passed it straight to
  // `openHold`, and the atomic Lua enforced it exactly — atomicity protecting
  // the wrong number. Direct Agent Keys never had this, because their
  // authentication RPC returns the current row on every request.
  //
  // It rides the policy read that already happens on every call, so it costs no
  // round trip; the same read's cache is invalidated by `updateAgentBudgets`, so
  // the delay is bounded by that purge rather than by a visa lifetime.
  //
  // `known: false` — an older schema, an entry written before this field, a
  // failed read — keeps the credential's claim, which is exactly what shipped
  // before. An unknown must not become a new denial path, and must not become
  // "no cap" either.
  const liveBudget = currentPolicySnapshot.budget;
  const capTokens: number | null = liveBudget.known ? liveBudget.tokens : visaCapTokens;
  const capMicrocents: number | null = liveBudget.known
    ? liveBudget.cents == null
      ? null
      : Math.round(Number(liveBudget.cents) * MICROCENTS_PER_CENT)
    : visaCapMicrocents;
  // The periodic limit (K1). No credential carries it, so an unreadable row has
  // no snapshot to fall back to here — the hold script falls back to the last
  // limit its own period snapshot enforced instead (see PeriodLimit).
  const livePeriod = periodFromRead(currentPolicySnapshot.period);
  blockedLivePeriod = livePeriod;
  // A DOLLAR limit, as opposed to a token cap: the cost cap or a periodic limit.
  // Two refusals hang off it and must agree — an unpriced model (the gate's
  // `endpoint:unpriced_model`) and an unpriced custom endpoint (step 5b) — so
  // both read this one value.
  // C(b), owner 2026-10-10: a DECLARED sub-agent's cap per session, from the live
  // policy. Only for a call that declares a sub-agent; the main agent is never
  // under it. It is a dollar limit like the others, so unpriced models and
  // endpoints are refused for that call, and the hold is fenced like K1's.
  const subagentCapCents = lineage?.agent ? subagentSessionCapCents(currentPolicySnapshot.policy) : null;
  const subLedger =
    subagentCapCents != null && lineage?.agent
      ? { session: lineage.session, agent: lineage.agent, capMicrocents: subagentCapCents * MICROCENTS_PER_CENT }
      : undefined;
  // Bet D: a worker's call always carries its delegation's caps, so it is
  // dollar-limited even when the parent agent has no $ limit. Otherwise an unpriced
  // model or endpoint would walk past the cap.
  const delegationLedger = delegation
    ? { links: delegation.links.map((l) => ({ jti: l.dlg, capMicrocents: l.cap })) }
    : undefined;
  // Idea 11: the agent's mission. Read HERE because its money cap joins the hold
  // below; ACTED ON only after the kill switch (step 2a), which always wins. An
  // enforcing mission's cap is one more delegation-shaped ledger in the same atomic
  // eval as the agent's own budget, under a 128-bit server-made id the agent never
  // sees; a missing ledger refuses, exactly as a delegation's does.
  //
  // Mission-only (R11-01) comes from the same snapshot, at no extra round trip. A flag a
  // FAILED read could not establish never becomes `between` (lib/mission/only.ts). Here it
  // is passed as false, because under fail-closed this proxy's own policy step refuses that
  // unreadable snapshot (403 blocked_policy, tests/proxy-direct-key.test.ts) before
  // anything is reserved or sent, and that answer is unchanged.
  const missionReadAt = Date.now();
  const callMission = await resolveCallMission({
    db,
    principal,
    nowS: Math.floor(Date.now() / 1000),
    missionOnly: missionOnlyOf(currentPolicySnapshot, policyFailClosed) === true,
  });
  boundMission = callMission.kind === "bound" ? callMission : null;
  const missionLedger =
    boundMission?.enforce && boundMission.record.ledgerId
      ? { jti: boundMission.record.ledgerId, capMicrocents: boundMission.record.document.money }
      : undefined;
  const holdDelegation =
    delegationLedger || missionLedger
      ? { links: [...(delegationLedger?.links ?? []), ...(missionLedger ? [missionLedger] : [])] }
      : undefined;
  // The mission's ledger is the LAST link, so a refusal naming that position is the
  // mission's, even when a delegation's links come first (1.8.0 review R11-05).
  const missionLink = missionLedger && holdDelegation ? holdDelegation.links.length : null;
  const refusedByMission = (link: number | undefined) =>
    missionLink != null && (link === missionLink || (link === undefined && !delegationLedger));
  // 1.9.0: the per-session caps, from the live policy, for a call that declares a session.
  // Read here because a money cap is a dollar limit like the others; enforced at step 4g.
  const liveSessionCaps = lineage ? sessionCaps(currentPolicySnapshot.policy) : null;
  const sessionMoneyCapped = liveSessionCaps?.cents != null;
  const dollarLimited =
    capMicrocents != null ||
    livePeriod.mode === "set" ||
    subLedger !== undefined ||
    delegationLedger !== undefined ||
    missionLedger !== undefined ||
    sessionMoneyCapped;
  // F1: when the periodic limit is the ONLY dollar limit, an unpriced refusal
  // says so and where it is removed. New dashboard agents start with one ($20 a
  // day), so the owner refused here usually never chose it. Any other dollar
  // limit keeps the bare code: removing the period would not admit the call.
  const unpricedReason =
    livePeriod.mode === "set" && capMicrocents == null && subLedger === undefined && delegationLedger === undefined && missionLedger === undefined && !sessionMoneyCapped
      ? unpricedUnderPeriodLimitMessage(livePeriod.kind, livePeriod.capMicrocents / MICROCENTS_PER_CENT)
      : undefined;
  // Candidate 3: the live policy's "session passed $X" threshold, in micro-cents.
  const sessionAlertCentsValue = lineage ? sessionAlertCents(currentPolicySnapshot.policy) : null;
  const sessionAlertThreshold = sessionAlertCentsValue == null ? null : sessionAlertCentsValue * MICROCENTS_PER_CENT;
  policyRevision = effectiveLivePolicyRevision(
    currentPolicySnapshot.policy,
    scopes,
    withPeriod({ tokens: capTokens, microcents: capMicrocents }, livePeriod),
    policyFailClosed
  );

  // ── 2. Kill switch (Redis: platform + this tenant + denylist; Redis per-agent suspend) ──
  // The declared session rides in the same read (sprint T8): "session" means its
  // owner stopped this one session, and the agent's other sessions run on.
  const [kill, suspendRead] = await Promise.all([passportKill ?? readKillState(userId), isSuspended(agentId, lineage?.session ?? null)]);
  // A kill read that just reloaded the tenant's stops from the record (Redis had
  // lost them) carries its session stops: the suspend read above ran in parallel
  // against the empty Redis, so this is the call that used to get through.
  const redisSuspended = withRecordedSessionStop(suspendRead, kill, agentId, lineage?.session ?? null);
  const sessionStopped = redisSuspended === "session" && !principalSuspended(principal);
  const suspended = redisSuspended !== false || principalSuspended(principal);
  const revocationGate = evaluateGate({
    agentId,
    killState: kill,
    suspended,
    provider,
    method: req.method,
    path,
    model: "",
  });
  if (revocationGate.deniedBy === "kill" || revocationGate.deniedBy === "suspend") {
    const blocked = revocationGate.deniedBy === "kill" ? "blocked_killed" : "blocked_suspended";
    // Log and alert on the control that actually fired; answer the wire with the
    // single opaque code so a caller still cannot probe which one it tripped.
    logBlocked(blocked);
    if (revocationGate.deniedBy === "suspend" && sessionStopped && lineage) {
      // Only this session was stopped, by the agent's owner: say so, so the
      // person in Claude Code sees why, and that a new session is not stopped.
      // Kill and agent-level suspension above stay opaque.
      captureBlocked(blocked, 403, "session");
      return errR(403, "blocked_suspended", sessionStoppedMessage(lineage.session));
    }
    captureBlocked(blocked, 403);
    return errR(403, "blocked_suspended");
  }

  // ── 2a. The agent's mission (idea 11) ──────────────────────────────────────
  // After the kill switch, before scope. A stale, ended or unreadable mission is
  // refused here, before anything is reserved (lib/mission/gate.ts fails closed).
  if (callMission.kind === "refuse") {
    logBlocked("blocked_policy", undefined, callMission.status);
    captureBlocked(callMission.code, callMission.status);
    return errR(callMission.status, callMission.code, callMission.message);
  }
  if (callMission.kind === "between") {
    // A mission-only agent with no mission in force (R11-01). Refused, not held: a model
    // call is one LLM turn, and an owner approval per turn is not a way to work
    // (plans/mission-only-design.md §4). Drafting a mission stays open, so this is
    // never a dead end.
    logBlocked("blocked_policy", undefined, 403);
    captureBlocked("mission_required", 403);
    return errR(403, "mission_required", MISSION_REQUIRED_MESSAGE);
  }
  if (holdDelegation && holdDelegation.links.length > 2) {
    // The hold carries at most two delegation-shaped ledgers (lib/state/holds.ts).
    // Dropping one would drop a cap, so a depth-2 worker under a mission is refused.
    logBlocked("blocked_policy", undefined, 403);
    captureBlocked("mission_unsupported_delegation_depth", 403);
    return errR(
      403,
      "mission_unsupported_delegation_depth",
      "This agent is on a mission, and a worker two delegations deep cannot run under one yet. Delegate one level only."
    );
  }

  // ── 2b. A worker's delegation: revoked, or past the agent's watermark ───────
  // Its own read, NOT the kill switch's: that one fails open by default, and an
  // unreadable revocation for a delegation fails CLOSED (owner decision P2.3). Kill
  // and suspend above already cover the whole tree, since `agid` is the parent.
  const delegationReadAt = Date.now();
  if (delegation) {
    let revoked: boolean;
    try {
      revoked = await readDelegationRevocation(agentId, delegation.links);
    } catch {
      waitUntil(
        captureError(new Error("delegation revocation unreadable"), {
          route: "api.proxy",
          method: req.method,
          status: 503,
          provider,
          agentId,
          jti,
          code: "delegation_state_unavailable",
        })
      );
      logBlocked("blocked_delegation_unavailable", undefined, 503);
      return errR(503, "delegation_state_unavailable");
    }
    if (revoked) {
      logBlocked("blocked_delegation_revoked");
      captureBlocked("blocked_delegation_revoked", 403);
      return errR(403, "delegation_revoked");
    }
  }

  const checkDispatchStops = dispatchStopChecker({
    db, principal, credentialToken, session: lineage?.session ?? null,
    missionOnly: missionOnlyOf(currentPolicySnapshot, policyFailClosed) === true,
    admissionMission: callMission, authenticatedAt, missionReadAt, delegationReadAt,
  });

  // ── 3. Per-agent request-rate limit (call-volume DoS / abuse guard) ─────────
  //
  // AFTER the revocation gate, and that order is the control. `rateLimit`
  // MUTATES a fixed-window counter — RATE_LIMIT_LUA increments and then decides
  // — so taking it first meant every call from a killed tenant or a suspended
  // agent spent the legitimate agent's allowance on its way to a 403. An
  // attacker holding a stopped credential could hold the counter above its
  // threshold for the length of an incident, so the moment the operator disarmed
  // the kill switch the honest traffic met 429s, and continued attacker traffic
  // kept it there. A kill switch you cannot cleanly come back from is not one.
  //
  // What must stay ABOVE it: the unauthenticated IP limiter (it protects the
  // database lookup itself) and sender-proof verification (an unproven sender
  // must not reach a counter keyed by the identity it has not proven).
  const rl = await rateLimit(`proxy:${agentId}`, PROXY_RATE_LIMIT, PROXY_RATE_WINDOW_S);
  if (!rl.success) {
    waitUntil(
      captureSecurityEvent("proxy.rate_limited", {
        route: "api.proxy",
        method: req.method,
        status: 429,
        provider,
        agentId,
        jti,
        code: "rate_limited",
      })
    );
    // No receipt id: the rate limit writes no row, so there would be nothing for
    // the id to name. (It no longer runs before every gate — revocation is
    // above it now — but it still records nothing of its own.)
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(PROXY_RATE_WINDOW_S) },
    });
  }

  // ── Read body once (small); extract model + stream; mutate for usage ─────────
  // POST bodies must be JSON (the proxy parses + re-serializes them); reject other
  // declared content types rather than silently parsing.
  if (req.method !== "GET") {
    const ct = (req.headers.get("content-type") ?? "").toLowerCase();
    if (ct && !ct.includes("application/json")) return err(415, "unsupported_media_type");
  }
  let bodyObj: any = {};
  // A real byte bound, applied while the bytes arrive (CP-02). The old shape —
  // `await req.text()` then a `.length` check — drained an unknown-length upload
  // in full before refusing it, and counted UTF-16 code units rather than bytes,
  // so multi-byte JSON went through several megabytes over the cap.
  const bounded = await readBoundedBody(req, MAX_BODY_BYTES);
  if (!bounded.ok) return err(413, "payload_too_large");
  const rawBody = bounded.text;
  // From here a receipt can bind what the client actually sent. Note this is
  // rawBody, never forwardBody: the proxy injects stream_options.include_usage
  // below and re-serialises, and the verifier holds the client's bytes.
  capturedBody = rawBody;
  if (rawBody) {
    try {
      bodyObj = JSON.parse(rawBody);
    } catch {
      return err(400, "invalid_body");
    }
  }
  // ── Idea 12: tripwire Seen. A registered decoy anywhere in what the agent is about to
  // hand a model (tool output, documents, its own words). Off the call's path, refuses
  // nothing, changes nothing forwarded; lib/tripwire/gateway.ts.
  scheduleTripwireSeen(req, db, { userId, agentId }, bodyObj, "proxy_body");
  const model: string = typeof bodyObj?.model === "string" ? bodyObj.model : "";
  const wantsStream = bodyObj?.stream === true;

  // ── 3. Scope + endpoint allowlist ────────────────────────────────────────────
  // Per-model scope applies to model-bound calls; the read-only model-listing
  // endpoint carries no model, so it is gated by the endpoint allowlist instead.
  const gateBase: GateBaseInput = {
    agentId,
    killState: kill,
    suspended,
    scopes,
    provider,
    method: req.method,
    path,
    model,
    now: new Date(),
    // For the policy's output ceiling (K2). Read from the client's own body for
    // the shape this route serves; the last path segment names it on every
    // allowlisted spelling. The gate exempts model listings by path.
    requestedOutput: requestedOutputTokens(outputLimitShape(provider, path), bodyObj),
    dollarLimited,
    // The sub-agent allowlist (sprint C(a)): only for a call that DECLARES a
    // sub-agent, and only from a readable live policy. Unreadable means unknown,
    // and the policy step's posture decides that call (fail open by default,
    // closed under POLICY_FAIL_CLOSED, as on Cloud).
    ...(lineage?.agent
      ? {
          subagent: {
            agent: lineage.agent,
            allow:
              currentPolicySnapshot.policy === POLICY_UNREADABLE ? null : subagentAllowlist(currentPolicySnapshot.policy),
          },
        }
      : {}),
  };
  const prePolicyGate = evaluateGate(gateBase);
  if (prePolicyGate.deniedBy === "scope") {
    logBlocked("blocked_scope", model);
    captureBlocked("blocked_scope", 403);
    // A sub-agent refusal says which sub-agent and which model, so Claude Code or
    // Codex shows the operator something they can act on. An ordinary scope miss
    // keeps its bare code, exactly as before.
    const scopeFail = prePolicyGate.steps.find((s) => s.name === "scope" && s.status === "fail");
    return scopeFail?.rule === "scope:subagent_no_match"
      ? errR(403, "blocked_scope", `PassControl refused this call. ${scopeFail.reason}`)
      : errR(403, "blocked_scope");
  }
  if (
    prePolicyGate.deniedBy === "endpoint" &&
    prePolicyGate.steps.some((step) => step.rule === "endpoint:unpriced_endpoint")
  ) {
    // A provider that can never be priced (Azure: a deployment name says nothing
    // about the model) under a dollar limit. The same answer S3-03 gives a custom
    // endpoint at step 5b, given here because it is known before the hold.
    logBlocked("blocked_unpriced_endpoint", model);
    captureBlocked("blocked_unpriced_endpoint", 402);
    return errR(402, "unpriced_endpoint", unpricedReason);
  }
  if (
    prePolicyGate.deniedBy === "endpoint" &&
    prePolicyGate.steps.some((step) => step.rule === "endpoint:unpriced_model")
  ) {
    // A model with no price row under a dollar limit (lib/gate.ts). Logged, like
    // its sibling `blocked_unpriced_endpoint`, so an operator sees which model
    // the agent tried and can add a price or change the limit.
    logBlocked("blocked_unpriced_model", model);
    captureBlocked("blocked_unpriced_model", 402);
    return errR(402, "unpriced_model", unpricedReason);
  }
  if (prePolicyGate.deniedBy === "endpoint") {
    logBlocked("blocked_endpoint", model);
    captureBlocked("blocked_endpoint", 403);
    return errR(403, "blocked_endpoint");
  }
  const upstreamPath = canonicalEndpointPath(provider, req.method, path);
  if (!upstreamPath) {
    // Defensive invariant: the shared evaluator and canonical path resolver use
    // the same allowlist and must never disagree.
    logBlocked("blocked_endpoint", model);
    captureBlocked("blocked_endpoint", 403);
    return errR(403, "blocked_endpoint");
  }
  // Detached Responses work outlives this request and cannot be reached by a
  // later stop. Only an absent, null, or explicitly false flag is clearly off.
  if (
    isResponsesEndpoint(provider, upstreamPath) &&
    bodyObj?.background !== undefined &&
    bodyObj.background !== null &&
    bodyObj.background !== false
  ) {
    logBlocked("blocked_policy", model, 400);
    captureBlocked("background_not_supported", 400);
    return errR(
      400,
      "background_not_supported",
      "Background responses are not supported through PassControl because a stop could not reach them. Send the request without background."
    );
  }
  // Embeddings are one JSON document, never a stream, and the response path
  // below reads them that way. A `stream: true` embeddings request is refused as
  // a malformed request — before the policy step, so it spends no hourly quota,
  // and before any hold, so there is nothing to release.
  const embeddings = isEmbeddingsEndpoint(provider, req.method, path);
  if (embeddings && wantsStream) return err(400, "stream_unsupported");
  // Hosted tools PassControl does not price are billed outside token usage, so no
  // budget here could hold them: refused before policy and hold
  // (lib/providers/server-side-tools.ts). LOGGED since P4 (2026-10-08): it used
  // to be unlogged like `invalid_body`, and Claude Code's advisor showed what that
  // costs — a bare 400 in the user's terminal and nothing on the owner's dashboard.
  const serverTool = serverSideToolUse(provider, bodyObj);
  if (serverTool !== null) {
    const tool = serverToolLabel(bodyObj, serverTool);
    logBlocked("blocked_server_tool", model, 400);
    captureBlocked("blocked_server_tool", 400);
    return new Response(
      JSON.stringify({ error: "server_side_tools_unsupported", tool, message: serverToolRefusalMessage(tool) }),
      { status: 400, headers: { "content-type": "application/json", "x-passcontrol-receipt-id": receiptId } }
    );
  }
  // OpenRouter fields that pick the model behind `model`'s back (`models`
  // fallbacks, `route`, a preset): scope judges the model it can read, so they are
  // refused, unlogged, and named (lib/providers/openrouter.ts).
  const openrouterField = provider === "openrouter" ? openrouterModelSelectionField(bodyObj) : null;
  if (openrouterField !== null) {
    return new Response(JSON.stringify({ error: "model_selection_unsupported", field: openrouterField }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  // A request option that bills above the model's table row (a paid service
  // tier, Anthropic fast mode or US-only inference) cannot be held to a dollar
  // limit either (lib/pricing.ts unpricedRequestOption). Refused before policy
  // and hold, unlogged like the hosted-tools refusal above, and named so the
  // agent's developer knows which field to drop. A fallback can be another
  // provider of the same shape, so each one is checked again for its own provider
  // (the fallback gate below).
  const pricedAbove = dollarLimited && isProvider(provider) ? unpricedRequestOption(provider, bodyObj) : null;
  if (pricedAbove !== null) {
    return new Response(JSON.stringify({ error: "unpriced_option", field: pricedAbove, ...(unpricedReason ? { message: unpricedReason } : {}) }), {
      status: 402,
      headers: { "content-type": "application/json" },
    });
  }

  // ── 4. Current per-agent policy ────────────────────────────────────────────
  // Policy is deliberately not a visa claim: an owner's change takes effect on
  // the next cache refresh rather than waiting for the visa TTL.
  const currentPolicyGate = await evaluateCurrentPolicyGate(
    db,
    userId,
    agentId,
    gateBase,
    withPeriod({ tokens: capTokens, microcents: capMicrocents }, livePeriod),
    currentPolicySnapshot,
    policyFailClosed
  );
  shadowWould = currentPolicyGate.shadowWould;
  if (currentPolicyGate.gate.deniedBy === "policy") {
    const policy = policyBlockDetails(currentPolicyGate.gate);
    logBlocked(BLOCKED_POLICY_STATUS, model, policy.status);
    captureBlocked(`blocked_policy_${policy.reason}`, policy.status, policy.rule);
    return policy.reason === "output_limit"
      ? outputLimitRefusal(policy, receiptId)
      : errR(policy.status, "blocked_policy");
  }

  // ── 4b. The advisor's model (P4, 2026-10-08) ───────────────────────────────
  // Anthropic's advisor is a second model the call reaches, so it passes the
  // agent's model gates: the scope and the live policy's deny rules. Otherwise
  // "deny Opus" would be one tool definition away from running Opus. NOT the
  // sub-agent allowlist (owner, 2026-10-08): Claude Code attaches the user's own
  // advisor to sub-agent calls too, and that list governs the model a sub-agent
  // chooses; checking the advisor against it refused every sub-agent call of a
  // user with an advisor picked (seen live). Pure evaluation: the policy's hourly
  // counter was already taken once for this call above.
  // Every advisor in tools[], not only the first (P6.3, 2026-10-10).
  for (const advisor of provider === "anthropic" ? requestAdvisors(bodyObj) : []) {
    const { subagent: _subagentList, ...agentGate } = gateBase;
    const advisorGate = evaluateGate({
      ...agentGate,
      model: advisor.model,
      policy: currentPolicyGate.policy,
      policyFailClosed,
    });
    if (advisorGate.deniedBy === "scope") {
      logBlocked("blocked_scope", model);
      captureBlocked("blocked_scope", 403);
      return errR(
        403,
        "blocked_scope",
        `PassControl refused this call: its advisor model ${advisor.model} is outside the models this agent may use. Pick another advisor (Claude Code: /advisor), or widen the agent's scope.`
      );
    }
    if (advisorGate.deniedBy === "policy") {
      const policy = policyBlockDetails(advisorGate);
      logBlocked(BLOCKED_POLICY_STATUS, model, policy.status);
      captureBlocked(`blocked_policy_${policy.reason}`, policy.status, policy.rule);
      return errR(
        policy.status,
        "blocked_policy",
        `PassControl refused this call: this agent's policy does not allow its advisor model ${advisor.model}.`
      );
    }
  }

  // ── 4c. The secret guard (2026-10-08, lib/secret-guard.ts) ──────────────────
  // Off unless the live policy sets `secret_guard`. After every model gate, before
  // any estimate, hold or key read: a refused call reserves and reveals nothing,
  // and a redacted body is the one every attempt is built from and sized by. An
  // unreadable policy applies no guard, under the policy step's posture. Nothing
  // here records a secret: findings are kinds and JSON paths.
  const guardMode =
    currentPolicySnapshot.policy === POLICY_UNREADABLE ? null : secretGuardMode(currentPolicySnapshot.policy);
  // Keyed per tenant and by the gateway's own secret, so a placeholder's
  // fingerprint tells two keys apart and reveals nothing about either.
  const guardKey = `secret-guard-v1:${userId}:${process.env.VISA_SECRET ?? ""}`;
  let secretsRedacted = 0;
  const reportSecrets = (event: string, code: string, kinds: readonly string[]) =>
    waitUntil(
      captureSecurityEvent(event, {
        route: "api.proxy",
        method: req.method,
        provider,
        agentId,
        jti,
        code: `${code}:${kinds.join(",")}`,
      })
    );
  if (guardMode === "block") {
    const findings = findSecrets(bodyObj);
    if (findings.length > 0) {
      logBlocked("blocked_secret", model);
      reportSecrets("proxy.secret_in_request", "blocked_secret", secretKinds(findings));
      return errR(403, "blocked_secret", secretRefusalMessage(findings));
    }
  } else if (guardMode === "redact") {
    const redacted = redactSecrets(bodyObj, guardKey);
    if (redacted.findings.length > 0) {
      bodyObj = redacted.value;
      secretsRedacted += redacted.findings.length;
      reportSecrets("proxy.secret_in_request", "redacted_secret", secretKinds(redacted.findings));
    }
  }
  const secretsHeader = (): Record<string, string> =>
    secretsRedacted > 0 ? { "x-passcontrol-secrets-redacted": String(secretsRedacted) } : {};

  // ── 4c'. The injection guard, monitor mode (2026-10-27, plans/injection-guard.md) ──
  // Off unless the live policy sets `injection_guard`. Reads only what tools handed the
  // model (lib/injection-blocks.ts), never the system prompt or the user's own words.
  // Refuses nothing and changes nothing forwarded. The scan waits for the next turn of
  // the event loop, so it runs while the call waits on the provider rather than in front
  // of it. Nothing about a finding reaches the client: a header or message naming what
  // matched would teach an attacker which wording got through. Only new blocks are
  // recorded (lib/injection-findings.ts). An unreadable policy applies no guard.
  //
  // `hold` (Phase 2) scans the same way and, on a new high finding, taints the agent
  // (lib/state/taint.ts). The model call is never refused: reading hostile text is not
  // the danger, acting on it is, and that is held at /svc and the sidecar's tool gate.
  //
  // The scan's result is kept for the attempt's receipt (an additive `inj` claim). The
  // receipt is signed in waitUntil after the upstream answers, so awaiting it there costs
  // the hot path nothing.
  const injectionMode =
    currentPolicySnapshot.policy === POLICY_UNREADABLE ? null : injectionGuardMode(currentPolicySnapshot.policy);
  let injectionScan: Promise<InjectionFinding[]> | null = null;
  // Hold mode only (owner, 2026-10-30, "3 fix"): an answer to a request carrying a strong
  // finding waits for that finding's taint, at most PROXY_TAINT_WAIT_MS. Otherwise an
  // action the answer prompts could reach /svc before the hold existed.
  let awaitInjectionTaint: () => Promise<void> = async () => {};
  // For the receipt. Never throws: it is awaited beside the settlement, and nothing about
  // the guard may cost the call its log row.
  const injectionClaim = async () => {
    try {
      return injectionReceiptClaim(injectionScan ? await injectionScan : null);
    } catch {
      return undefined;
    }
  };
  if (injectionMode) {
    const mode = injectionMode;
    const scanned = bodyObj;
    const scan = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        return findInjectionTells(scanned, injectionHmacKey(userId), {
          raw: rawBody,
          // Fire and forget: a format with no rule is the operator's news, never the call's.
          onUnknownTypes: (types) => waitUntil(noteUnknownCoverage(agentId, types)),
        });
      } catch {
        // A sensor fault never touches the call, nor its receipt; it is a gap (1.7.1), so
        // hold mode treats it as not checked rather than clean.
        return [injectionScanFailed(scanned, injectionHmacKey(userId), rawBody)];
      }
    })();
    injectionScan = scan;
    const recordAndTaint = (async () => {
        try {
          const findings = await scan;
          if (findings.length === 0) return;
          const outcome = await recordInjectionFindings({
            db: serviceClient() as unknown as FindingsDb,
            seen: redisSeenStore(),
            userId,
            agentId,
            provider,
            model,
            findings,
          });
          try {
            const taint = await taintFromFindings({ agentId, mode, outcome, surface: "proxy", now: Date.now() });
            if (taint) {
              await captureGuardEvent("proxy.injection_taint", {
                route: "api.proxy",
                method: req.method,
                provider,
                agentId,
                jti,
                code: `tainted:${[...taint.families, ...(taint.incomplete ? ["incomplete"] : [])].join(",")}`,
              });
            }
          } catch (error) {
            // A taint that cannot be set holds nothing; say so, and leave the call alone.
            await captureError(error, { route: "api.proxy", agentId, code: "injection_taint_failed" }).catch(() => {});
          }
          if (outcome.state !== "recorded") return;
          const families = [...new Set(outcome.recorded.flatMap((f) => f.families))];
          if (families.length > 0) {
            await captureGuardEvent("proxy.injection_tell", {
              route: "api.proxy",
              method: req.method,
              provider,
              agentId,
              jti,
              code: `recorded:${families.join(",")}`,
            });
          }
          // What could not be fully checked (external review P10): the gap's kind only.
          const gaps = [...new Set(outcome.recorded.flatMap((f) => (f.gap ? [f.gap] : [])))];
          if (gaps.length > 0) {
            await captureGuardEvent("proxy.injection_incomplete", {
              route: "api.proxy",
              method: req.method,
              provider,
              agentId,
              jti,
              code: `incomplete:${gaps.join(",")}`,
            });
          }
        } catch {
          // A sensor fault never touches the call.
        }
      })();
    waitUntil(recordAndTaint);
    if (mode === "hold") {
      awaitInjectionTaint = async () => {
        const findings = await scan;
        // A strong finding, or output it could not fully check (1.7.1): either taints.
        if (!findings.some((f) => f.severity === "high" || f.severity === "incomplete")) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = await Promise.race([
          recordAndTaint.then(() => false),
          new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), PROXY_TAINT_WAIT_MS))),
        ]);
        clearTimeout(timer);
        // The bounded fail-open (external review P5): the answer goes, the taint lands
        // behind it. Said, so how often a hold runs late is something the operator can see.
        if (expired) {
          await captureGuardEvent("proxy.injection_wait_expired", { route: "api.proxy", method: req.method, provider, agentId, jti }).catch(() => {});
        }
      };
    }
  }

  // ── 4d. The soft pause (1.6.0, L4, lib/budget-pause.ts) ─────────────────────
  // Off unless the live row sets `pause_percent` (0087) and there is a limit to
  // draw it on. ONCE, here, before the attempt loop, so a fallback cannot skip it
  // and a paused call reserves nothing. A SOFT limit: it reads the counters
  // `/self` shows, not the hold, so two racing calls can both pass the line; the
  // hard budget's atomic reserve below still decides the money either way, and a
  // lift skips only this check, never that one.
  //
  // Two unknowns with opposite answers, on purpose. A usage that cannot be read
  // never pauses: the hard budget decides, and it fails closed on its own state.
  // A lift that cannot be read, past the line, stays paused: the owner chose the
  // pause, and only the owner lets it go. Neither touches the kill switch.
  // L8b: while the heads-up's "Suspend it now" is out on Telegram, the agent's
  // calls read the owner's taps, entirely off the request path: Telegram never holds
  // a call up, and a tap read during a call suspends the agent from the call after
  // it. Only for an agent with a daily or monthly limit (the heads-up's only kind),
  // and one read per agent every ten seconds.
  if (livePeriod.mode === "set") {
    waitUntil(
      (async () => {
        try {
          if ((await stopPromptOpen(agentId)) && (await claimStopPoll(agentId))) await pollTelegramDecisions(userId, 0, 1500);
        } catch {
          // Unread taps are read on a later call, or by the next poll of any kind.
        }
      })()
    );
  }

  // 402 like the period refusal, never 429. `retry-after` only where waiting
  // alone can clear it: a periodic limit's next reset. A lifetime cap's pause
  // clears only when the owner says so.
  const pauseRefusal = (line: PauseLine, nowMs: number, message: string): Response =>
    new Response(JSON.stringify(budgetRefusalBody("blocked_budget_pause", agentId, message)), {
      status: 402,
      headers: {
        "content-type": "application/json",
        "x-passcontrol-receipt-id": receiptId,
        ...(line.period ? { "retry-after": String(secondsUntilPeriodEnd(line.period, nowMs)) } : {}),
      },
    });
  const pauseAt = currentPolicySnapshot.pause?.known ? currentPolicySnapshot.pause.percent : null;
  if (pauseAt != null && (capTokens != null || capMicrocents != null || livePeriod.mode === "set")) {
    const pauseNowMs = Date.now();
    const pauseView = await readPauseView(
      agentId,
      {
        capTokens,
        capMicrocents,
        period: livePeriod.mode === "set" ? { kind: livePeriod.kind, capMicrocents: livePeriod.capMicrocents } : null,
      },
      pauseNowMs
    ).catch(() => null);
    const line = pauseView ? pauseLine(pauseView, pauseAt) : null;
    const lifted = async () => readPauseLift(agentId).catch(() => false);
    // L4b: the owner may have tapped "Let it go on" in Telegram, and nothing else
    // waits on that tap (Ask-me-first's own waits do). While a button is out, read
    // the taps once, without waiting and for at most 1.5 s, then the lift again.
    // Only a paused call pays this; any failure leaves the agent paused.
    const drained = async () =>
      (await pausePromptOpen(agentId).catch(() => false)) &&
      (await pollTelegramDecisions(userId, 0, 1500).then(() => true, () => false)) &&
      (await lifted());
    // L7 (0088): the owner may have chosen a cheaper model over a pause. Only for
    // that provider, only for a call that names a model, and never for embeddings
    // (a different model writes vectors into a different space, with a 200).
    const switchTo = currentPolicySnapshot.pause?.known ? (currentPolicySnapshot.pause.switchTo ?? null) : null;
    const switchable = switchTo !== null && switchTo.provider === provider && model !== "" && !embeddings;
    // A call already on the cheaper model goes on as it is, and reads no lift.
    const alreadySwitched = switchable && model === switchTo.model;
    const paused = line !== null && !alreadySwitched && !(await lifted()) && !(await drained());
    if (line && paused && switchable) {
      // The switch never widens what the agent may call. The cheaper model meets
      // the gate the agent's own model met: the scope this call carries (narrowed
      // after the switch was saved, it refuses here), the endpoint and pricing
      // rules, the live policy and the sub-agent list. PURE: the policy's hourly
      // counter was taken once for this call at step 4, and is threaded, as
      // failover's `qualifies` threads it.
      const switchGate = evaluateGate({
        ...gateBase,
        model: switchTo.model,
        policy: currentPolicyGate.policy,
        policyFailClosed,
        ...(currentPolicyGate.policyRateLimit ? { policyRateLimit: currentPolicyGate.policyRateLimit } : {}),
      });
      if (!switchGate.deniedBy) {
        switchedFrom = model;
        switchedTo = switchTo.model;
        // The owner hears of it once a period, not on every switched call, and the
        // period's heads-up (L8) is spent: it would only say what this says.
        const switchedModel = switchTo.model;
        waitUntil(
          (async () => {
            try {
              if (!(await claimBudgetNotice(agentId, "switched", line.period ?? null, pauseNowMs))) return;
              await markBudgetNotice(agentId, "headsup", line.period ?? null, pauseNowMs);
              await notifyWorkspace({
                userId,
                agentId,
                type: "budget",
                status: "budget_pause_switched",
                model: switchedModel,
                origin: issuerOrRequestOrigin(req.url),
              });
            } catch {
              // Best-effort: the row's requested_model is the record.
            }
          })()
        );
      } else {
        const why =
          switchGate.deniedBy === "scope"
            ? `its switch to ${switchTo.model} is outside the models this agent may use`
            : switchGate.deniedBy === "policy"
              ? `this agent's policy does not allow its switch to ${switchTo.model}`
              : `its switch to ${switchTo.model} cannot be used for this call`;
        logBlocked("blocked_budget_pause", model, 402, { reached: pauseReached(line), percent: line.percent });
        captureBlocked("blocked_budget_pause", 402);
        return pauseRefusal(line, pauseNowMs, `${pauseMessage(line)} It was not switched: ${why}, so the call was not sent.`);
      }
    } else if (line && paused) {
      logBlocked("blocked_budget_pause", model, 402, { reached: pauseReached(line), percent: line.percent });
      captureBlocked("blocked_budget_pause", 402);
      return pauseRefusal(line, pauseNowMs, pauseMessage(line));
    }
  }

  // ── 4f. The loop breaker (1.9.0, lib/runaway.ts) ───────────────────────────
  // Only for an agent whose live policy sets `loop_breaker`: any other agent costs no
  // Redis command here. Once per call, not per attempt: a failover is the same request.
  // Before the hold, so a paused agent reserves nothing and no key is read. Fails OPEN
  // when Redis cannot answer: an accident guard, and the agent's own limits still hold.
  // Model discovery (`GET …/models`, `…/models/{id}`) is not a model call: an SDK lists
  // models on start, and that must neither count against a session nor look like a loop.
  const modelDiscovery = isModelListing(upstreamPath);
  const loopRepeats = loopBreakerRepeats(currentPolicySnapshot.policy);
  if (loopRepeats != null && !modelDiscovery) {
    const fingerprint = await loopFingerprint({ provider, method: req.method, path: `/${upstreamPath.join("/")}`, body: bodyObj });
    const loop = fingerprint ? await checkLoop(agentId, fingerprint, loopRepeats) : null;
    if (fingerprint && loop === null) logFailOpen("loop_breaker");
    if (loop && loop.state !== "ok") {
      logBlocked("blocked_loop", model, 429);
      captureBlocked("blocked_loop", 429);
      return new Response(JSON.stringify({ error: "blocked_loop", message: loopPausedMessage(loopRepeats, loop.retryAfterS) }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "x-passcontrol-receipt-id": receiptId,
          "retry-after": String(loop.retryAfterS),
        },
      });
    }
  }

  // ── 4g. Per-session caps (1.9.0, lib/runaway.ts) ───────────────────────────
  // Only for an agent whose live policy sets `session_caps`, and only for a call that
  // declares a session: anything else costs no Redis command here. Once per call: calls and
  // minutes are refused now, before the hold; a money cap becomes one more ledger link on
  // every attempt's hold (below), so the hold script checks it atomically with the agent's
  // own. Fails OPEN, joining no link: an accident guard, the agent's own limits still hold.
  let sessionLedger: { jti: string; capMicrocents: number } | undefined;
  if (liveSessionCaps && lineage && !modelDiscovery) {
    const ledgerJti = liveSessionCaps.cents != null ? await sessionLedgerJti(lineage.session) : undefined;
    const sessionCheck = await checkSessionCaps(agentId, lineage.session, {
      calls: liveSessionCaps.calls,
      minutes: liveSessionCaps.minutes,
      ...(ledgerJti ? { ledgerJti } : {}),
    });
    if (sessionCheck === null) logFailOpen("session_caps");
    else if (!sessionCheck.ok && sessionCheck.reason === "state") {
      // Its money record was lost while it lives: never remade at zero (lib/state/runaway.ts).
      logBlocked("blocked_budget_state", model, 503);
      captureBlocked("session_state_unavailable", 503);
      return errR(503, "session_state_unavailable", SESSION_STATE_MESSAGE);
    } else if (!sessionCheck.ok) {
      logBlocked("blocked_session_cap", model, 403);
      captureBlocked("blocked_session_cap", 403);
      return errR(403, "blocked_session_cap", sessionCapMessage(sessionCheck.reason, lineage.session, liveSessionCaps));
    } else if (ledgerJti && liveSessionCaps.cents != null) {
      sessionLedger = { jti: ledgerJti, capMicrocents: liveSessionCaps.cents * MICROCENTS_PER_CENT };
    }
  }
  // Every attempt's ledger links: the delegation's, then the mission's, then the session's.
  // The mission stays at its position (missionLink), and the session's is the last one.
  const attemptLedgers =
    holdDelegation || sessionLedger
      ? { links: [...(holdDelegation?.links ?? []), ...(sessionLedger ? [sessionLedger] : [])] }
      : undefined;
  const sessionLink = sessionLedger && attemptLedgers ? attemptLedgers.links.length : null;

  // ── 5–9, once per attempt ───────────────────────────────────────────────────
  //
  // Failover turns what was a straight line into a loop, so everything that
  // varies per attempt lives inside runAttempt. The list is exact, and every
  // item on it is a way to get this wrong: the reservation and its id, the
  // receipt id, the provider, the model, the cost estimate, the forwarded body,
  // the upstream path and the provider key. Anything left outside settles, bills
  // or signs for the wrong attempt.
  //
  // The checks above (visa, rate limit, kill, scope, endpoint, policy) ran for
  // the PRIMARY. A fallback is re-checked separately in `qualifies` below, and a
  // fallback that fails one of those is not an error to report — it is simply a
  // fallback that does not qualify. That is what leaves every existing
  // early-refusal path above exactly as it was.
  //
  // An embeddings call generates nothing, so its hold reserves input alone (E1).
  // A fallback is only ever an embeddings endpoint too: `canonicalEndpointPath`
  // denies this path on a provider with no embeddings row.
  // Chat and Responses calls are estimated per attempt, for that attempt's model.
  const embeddingsUsage = embeddings ? estimateEmbeddingUsage(bodyObj) : null;
  // `seedSpent` USED TO BE HERE, and its deletion is the point.
  //
  // It NX-seeded `spent:` from the visa's `st` claim, which is minted from
  // `agents.spent_tokens` — a best-effort mirror that lib/log.ts drops silently
  // on RPC failure. So after a Redis flush it re-initialised the counter from an
  // older, LOWER number and handed the difference back as spendable capacity,
  // on a schedule nobody could see.
  //
  // Nothing seeds from a mirror any more. Either Postgres has never recorded
  // budget state for this agent — in which case enforcement starts at zero,
  // deliberately, because enforcement begins when the budget does — or it has,
  // and a disagreeing epoch means loss, which is refused rather than guessed at.
  // The check rides into the open script as an argument, so it costs no extra
  // round trip and cannot race a concurrent flush.
  // A periodic limit alone makes an agent budgeted: its period is fenced to a
  // generation exactly like the cumulative counters it is derived from, so it
  // needs the same epoch and presence checks. Unknown metadata also passes
  // through the fenced hold so Lua consults the last enforced snapshot, even
  // when no other cap makes this agent budgeted. No snapshot means no limit;
  // an unknown read never deletes an existing snapshot.
  const budgetedOtherwise =
    capTokens != null ||
    capMicrocents != null ||
    livePeriod.mode === "set" ||
    subLedger !== undefined ||
    delegationLedger !== undefined ||
    missionLedger !== undefined ||
    sessionLedger !== undefined;
  // Review 2026-11-21, finding 1: "unknown" alone, for an agent whose budget state Postgres
  // never recorded, is budgeted only if Redis holds a last-enforced limit to consult. Without
  // one there is nothing to enforce, and the fenced hold would mint an epoch and write it to
  // the same database that just failed to answer: a 503 for an agent with no limits, or a
  // permanent "budgeted" mark. One EXISTS, and only on this degraded path.
  const budgeted =
    budgetedOtherwise ||
    (livePeriod.mode === "unknown" &&
      (currentPolicyGate.budgetState?.established === true || (await hasPeriodSnapshot(agentId))));
  const budgetState = budgeted ? currentPolicyGate.budgetState : undefined;
  const periodLimit: PeriodLimit | undefined = budgeted ? livePeriod : undefined;

  const readPeriodSeed = (kind: PeriodKind, nowMs: number): Promise<number | null> =>
    readLedgerPeriodSpend(agentId, kind, nowMs);

  // 402, never 429: the SDKs retry 429 (and 409) on their own, and a spent
  // period is not something a retry a second later can fix. `retry-after` says
  // when it can — the next UTC boundary.
  const periodRefusal = (nowMs: number): Response =>
    new Response(JSON.stringify(budgetRefusalBody("blocked_budget_period", agentId)), {
      status: 402,
      headers: {
        "content-type": "application/json",
        "x-passcontrol-receipt-id": receiptId,
        "retry-after": String(
          secondsUntilPeriodEnd(livePeriod.mode === "set" ? livePeriod.kind : "day", nowMs)
        ),
      },
    });


  interface Settlement {
    /** The budget release alone. The loop AWAITS this before the next reserve. */
    released: Promise<unknown>;
    /** Release + audit row + spend mirror. Handed to waitUntil. */
    done: Promise<unknown>;
  }
  interface AttemptTarget {
    provider: ProviderId;
    model: string;
    upstreamPath: readonly string[];
    receiptId: string;
    prev: string | null;
    why: FailoverReason | null;
    /**
     * What the shadow policy would have decided about THIS provider and model.
     * Per target, not per call: the live policy is re-evaluated for every
     * fallback, and a shadow verdict that did not follow it would report an
     * Anthropic attempt as one a draft allows when the draft denies Anthropic
     * by name. Undefined means no verdict was recorded for this attempt.
     */
    shadowWould?: string;
  }
  type AttemptOutcome =
    | { kind: "response"; response: Response }
    /** This fallback does not qualify, or could not run. Its reserve is already released. */
    | { kind: "skipped" }
    | {
        kind: "retryable";
        why: FailoverReason;
        receiptId: string;
        response: Response;
        settle: Settlement;
      };

    /**
     * What the failure net needs to know about an attempt in flight.
     *
     * Between opening a hold and settling it there are roughly eight places that
     * can throw — a receipt helper, a JSON parse, an unexpected null. Every one
     * of them used to leave the reservation open, and before this work that
     * merely meant waiting 960s for a marker to expire. Now an open hold NEVER
     * expires, so a leak here would consume the agent's budget until a human
     * resolved it by hand. The net has to be structural.
     */
  interface AttemptGuard {
    attemptId: string;
    /** Set the moment a settlement is started, so the net never double-settles. */
    settled: boolean;
    /**
     * Set IMMEDIATELY before the `fetch` call and nowhere else.
     *
     * The boundary is the opposite way round from the obvious reading: `fetch`
     * THROWING is `usage_unknown`, not `not_dispatched`, because the request may
     * have arrived and been served before the connection died. So this flips
     * before the call, not after it, and the ordinary network-failure catch
     * below keeps owning that case explicitly.
     */
    dispatched: boolean;
  }

  const runAttempt = async (
    target: AttemptTarget,
    opts: { primary: boolean }
  ): Promise<AttemptOutcome> => {
    // Per ATTEMPT, not per request. A failover makes two attempts under one
    // visa and they are two separate holds against the same budget, so an id
    // shared between them would make the second settle read as a replay of the
    // first and silently skip a real charge.
    const guard: AttemptGuard = {
      attemptId: crypto.randomUUID(),
      settled: false,
      dispatched: false,
    };
    try {
      return await attemptWithHold(target, opts, guard);
    } catch (error) {
      // THE HOLD CLOSES EVEN WHEN NOTHING ELSE WORKED. Deliberately not routed
      // through `reconcile`: that also writes an audit row and signs a receipt,
      // and this is the path where something in exactly that machinery just
      // threw. Settling directly keeps the money correct without depending on
      // the code that failed.
      //
      // Settling an attempt whose hold was never opened is a no-op that moves
      // nothing (the script refuses to guess), so this is safe to run
      // unconditionally on the un-settled path.
      if (!guard.settled) {
        waitUntil(
          guard.dispatched
            ? // It may have been sent and billed. Charge the estimate; the
              // script keeps the greater of that and the zero passed here.
              settleUnknown({ agentId, attemptId: guard.attemptId, tokens: 0, microcents: 0 })
            : releaseUndispatched({ agentId, attemptId: guard.attemptId })
        );
      }
      throw error;
    }
  };

  const attemptWithHold = async (
    target: AttemptTarget,
    { primary }: { primary: boolean },
    guard: AttemptGuard
  ): Promise<AttemptOutcome> => {
    const attemptProvider = target.provider;
    const attemptModel = target.model;
    // This attempt's own estimate (P1.6): the prompt is the primary's, but a
    // fallback's tokenizer may not be, and a new-tokenizer Claude model reads the
    // same bytes as a third more tokens. The hold stores it, and every settlement
    // of this attempt (charge-the-estimate paths included) reads it from the hold.
    const attemptUsage = embeddingsUsage ?? estimateTokenUsage(bodyObj, 1000, attemptModel);
    const attemptEstimate = attemptUsage.totalTokens;
    const attemptReceiptId = target.receiptId;
    const attemptId = guard.attemptId;

    // ── 4e. The mission's word on THIS attempt's model (idea 11) ──────────────
    // Per attempt, because a failover target is a model call like any other. A
    // fallback outside the mission is skipped, never asked about: the owner is asked
    // about the model the agent chose. Outside an enforcing mission the primary holds
    // through Ask me first; an approval sends this one call and widens nothing.
    if (boundMission && attemptModel) {
      const { record, enforce } = boundMission;
      const decision = missionModelDecision(record.document, attemptProvider, attemptModel);
      if (decision.state === "inside") {
        waitUntil(recordMissionDecision(record.id, "inside", undefined, record.document.expires));
      } else if (!enforce) {
        waitUntil(recordMissionDecision(record.id, "shadow_would_hold", "model", record.document.expires));
      } else {
        if (!primary) return { kind: "skipped" };
        const upstreamPath = `/${path.join("/")}`;
        const preview = `model ${attemptProvider}/${attemptModel}`;
        let approval: Awaited<ReturnType<typeof awaitApproval>>;
        try {
          const fingerprint = await approvalFingerprint({
            userId,
            agentId,
            service: attemptProvider,
            method: "MISSION_MODEL",
            upstreamPath,
            // Bound to this mission revision: an approval cannot outlive a narrowing.
            search: `?mission=${record.id}&rev=${record.currentHash}&model=${encodeURIComponent(attemptModel)}`,
            headers: new Headers(),
            body: null,
          });
          approval = await awaitApproval({
            request: { userId, agentId, service: attemptProvider, method: "POST", path: upstreamPath, preview, fingerprint, hold: "mission_outside" },
            prompt: {
              agentName: "This agent",
              serviceLabel: attemptProvider,
              method: "POST",
              path: upstreamPath,
              preview,
              dashboardUrl: `${issuerOrRequestOrigin(req.url)}/dashboard/approvals`,
              heldBecause: `Outside this agent's mission: ${decision.detail}. Approving sends this one call; widening the mission is done on the dashboard.`,
            },
            waitMs: approvalWaitMs(),
          });
        } catch {
          approval = { state: "unavailable" };
        }
        waitUntil(recordMissionDecision(record.id, approval.state === "approved" ? "approved" : "held", "model", record.document.expires));
        if (approval.state !== "approved") {
          captureBlocked(`approval_${approval.state}`, 403);
          if (approval.state === "unavailable") {
            logBlocked("blocked_policy", attemptModel, 503);
            return { kind: "response", response: errR(503, "approval_unavailable", "This call needs the owner's approval, which could not be checked. Try again shortly.") };
          }
          if (approval.state === "denied") {
            logBlocked("blocked_policy", attemptModel, 403);
            return { kind: "response", response: errR(403, "approval_denied", "The owner denied this model for this mission. Do not send it again unchanged.") };
          }
          if (approval.state === "full") {
            logBlocked("blocked_policy", attemptModel, 429);
            const full = errR(429, "approval_queue_full", "This workspace already has too many requests waiting for the owner's approval. Try again after they answer.");
            full.headers.set("retry-after", "60");
            return { kind: "response", response: full };
          }
          logBlocked("blocked_policy", attemptModel, 409);
          const held = errR(
            409,
            "approval_pending",
            `${attemptProvider}/${attemptModel} is outside this agent's mission, so the owner has been asked. Send the same request again in a little while: once they approve, it goes through once.`
          );
          held.headers.set("retry-after", "15");
          return { kind: "response", response: held };
        }
        approvedMissionModels.add(`${attemptProvider}\n${attemptModel}`);
      }
    }
    const usageProtocol: UsageProtocol = isEmbeddingsEndpoint(attemptProvider, req.method, path)
      ? "embeddings"
      : isResponsesEndpoint(attemptProvider, target.upstreamPath)
        ? "responses"
        : isOllamaNativeEndpoint(attemptProvider, req.method, path)
          ? "ollama"
          : "provider";

    // S5: ensure OpenAI-compatible streams report usage. Re-derived per attempt —
    // the flag is provider-shaped and the model in the body changes. A copy, not
    // a mutation of bodyObj, so one attempt cannot contaminate the next. The
    // model key is only set when the client sent one, so a model-listing GET
    // keeps the body it had.
    const attemptBody: Record<string, unknown> = model
      ? { ...bodyObj, model: attemptModel }
      : { ...bodyObj };
    if (usesOpenAiUsageShape(attemptProvider) && wantsStream && usageProtocol === "provider") {
      attemptBody.stream_options = {
        ...((bodyObj.stream_options as Record<string, unknown> | undefined) ?? {}),
        include_usage: true,
      };
    }
    // Hosted tools (DECISIONS 2026-10-07): under a dollar limit an uncapped one is
    // capped on this copy, and the hold below covers what the cap allows. Per
    // attempt, because a fallback's provider prices its tools differently.
    const cappedBody = withDefaultToolCaps(attemptProvider, attemptBody, dollarLimited);
    const toolPlan = hostedToolPlan(attemptProvider, cappedBody);
    // OpenRouter is priced per call (DECISIONS 2026-10-07, OpenRouter): its dearest
    // endpoint for this model prices the hold, on every call, so a call that ends
    // without a cost report keeps a priced estimate as every other provider's does,
    // rather than a confident $0. Under a dollar limit the same rates also go out as
    // `provider.max_price`, so routing cannot pick an endpoint dearer than what was
    // held, and a model that cannot be priced is refused after the hold opens
    // (below), like a custom endpoint at 5b. Without one, an unreadable price only
    // leaves the hold at zero. A model listing carries no model.
    const openrouterChat = attemptProvider === "openrouter" && !isModelListing(path);
    const openrouterPriced = openrouterChat && dollarLimited;
    const openrouterPrice = openrouterChat ? await openrouterCeilingFor(attemptModel) : null;

    // Where this attempt's credential goes, resolved BEFORE the hold opens: the
    // hold's cost estimate depends on it (a custom endpoint is unpriced, so it
    // reserves no money — T4-02 below), and `reconcile` prices the call from it.
    // Declaring it at the injection point instead put it in the temporal dead
    // zone of a closure TypeScript cannot order-prove, which the failover suite
    // caught as a 500 where a 402 belonged. Nothing it reads is a secret: the key
    // is still fetched at step 6, after every refusal.
    //
    // `resolveEndpoint` reads the stored address on every deployment (A1) and
    // re-validates it rather than trusting the row: a value stored while the gate
    // was wider must not be reached after an operator narrowed it, and must not
    // send its key to the provider's own host either (step 5a refuses it).
    const resolvedEndpoint = await resolveEndpoint(db, userId, agentId, attemptProvider);
    // Null both when there is genuinely no endpoint and when the read failed —
    // the failure is refused below, and pricing an unsent call is moot either way.
    const custom = resolvedEndpoint.known ? resolvedEndpoint.endpoint : null;
    // Built once the endpoint is known: OpenAI's own host is asked to report the
    // tier it used (lib/providers/service-tier.ts), a custom endpoint is not.
    const forwardBody = JSON.stringify(
      withReportedServiceTier(
        attemptProvider,
        openrouterPriced && openrouterPrice ? withMaxPrice(cappedBody, openrouterPrice) : cappedBody,
        usageProtocol,
        custom
      )
    );

    // T4-02: a call to a custom endpoint reserves NO money. Its price is unknown,
    // and since S3-03 a dollar limit (cumulative or periodic) refuses it at step
    // 5b before it is sent, so there is no cost cap for an estimate to protect.
    // Priced from the built-in table instead, it reserved the provider's highest
    // rate and settled it into the agent's spend: free local calls accumulated
    // "charged to budgets" that a cap added later would start from. Zero here
    // makes every exit agree (complete, usage unknown and refused all settle the
    // same zero), so the row needs no enforced figure and Postgres's definition
    // of spend matches the counter. Tokens are real wherever the call went and
    // are reserved as before.
    const toolReserve =
      toolPlan && isProvider(attemptProvider)
        ? hostedToolReserve(toolPlan, attemptModel, attemptProvider)
        : { tokens: 0, microcents: 0 };
    const estimateMicrocents = !isPricedEndpoint(custom)
      ? 0
      : attemptProvider === "openrouter"
        ? openrouterPrice
          ? openrouterHoldMicrocents(openrouterPrice, attemptUsage, bodyObj)
          : 0
        : // A request that asks Anthropic to cache holds its input at the write rate (P5.1).
          // A prompt-tiered row holds at its short tier when the prompt, plus what
          // hosted tools may add to it, is well under the line (2026-10-10).
          holdMicrocents(attemptModel, attemptUsage, attemptProvider, bodyObj, { addedPromptTokens: toolReserve.tokens }) +
          toolReserve.microcents;

    // ── 5. Open the attempt's hold (atomic) ────────────────────────────────────
    // One clock per attempt: it decides the period the hold is judged in, and
    // the ledger window a period seed is read over, so the two cannot disagree.
    const delegatedHoldExpiry = () => {
      if (principal.kind !== "passport" || !principal.delegation) return undefined;
      const refusal = passportExpiryRefusal(principal);
      if (!refusal) return undefined;
      captureBlocked(refusal.audit, refusal.status);
      logBlocked(refusal.audit, undefined, refusal.status);
      return { kind: "response" as const, response: errR(refusal.status, refusal.code, refusal.message) };
    };
    const beforeHold = delegatedHoldExpiry();
    if (beforeHold) return beforeHold;
    const attemptNowMs = Date.now();
    const holdArgs: Parameters<typeof openHold>[0] = {
      agentId,
      attemptId,
      // Hosted-tool results arrive as input tokens inside the call: a token cap
      // has to hold room for them as well.
      estimate: attemptEstimate + toolReserve.tokens,
      estimateMicrocents,
      capTokens,
      capMicrocents,
      // Recorded ON THE HOLD, read by nothing that moves money. It is the only
      // thing that identifies an abandoned attempt to the operator who has to
      // decide it: that attempt wrote no agent_logs row, so there is no receipt
      // and no other place the attempt id appears. Provider + model + started-at
      // is what makes the line findable on the provider's own billing page.
      provider: attemptProvider,
      ...(attemptModel ? { model: attemptModel } : {}),
      ...(budgetState ? { budgetState } : {}),
      ...(periodLimit ? { periodLimit } : {}),
      // Every attempt, failover included: a fallback must not carry the sub-agent past its cap.
      ...(subLedger ? { subLedger } : {}),
      // Every attempt, failover included: a fallback spends against the same chain.
      // Every attempt, failover included: the mission's cap is spent by the whole job.
      // Every attempt, failover included: the session's money cap covers the whole session.
      ...(attemptLedgers ? { delegation: attemptLedgers } : {}),
      nowMs: attemptNowMs,
    };
    let reserve = await openHold(holdArgs);

    // First budgeted call of this agent's life: Redis minted an epoch and
    // Postgres has to learn it, or the loss check can never fire. Purging the
    // policy cache alongside is NOT optional — it is what bounds the window in
    // which a flush would go undetected to this one call rather than to a full
    // cache TTL, because every read until then would keep reporting
    // `established: false` and skip the check entirely.
    //
    // A closure because a period seed (K1) can mean a second open, and that
    // reply owes Postgres the same thing on the same terms.
    const persistEpoch = async (epoch: string): Promise<AttemptOutcome | null> => {
      // AWAITED, NOT SCHEDULED. This used to run inside `waitUntil`, which calls
      // it before the send but does not wait for it — so a call could be
      // forwarded and billed with the marker still unwritten.
      //
      // That window is not a small one. `open` refuses a lost epoch only for an
      // agent Postgres says was established; until this row lands it says the
      // opposite. A Redis flush inside the window is therefore undetectable
      // FOREVER: the next call mints a fresh epoch, seeds both counters at zero,
      // and the agent's entire spend history is gone with its budget restored.
      // One database write on the first budgeted call of an agent's life is a
      // small price for the loss check being able to fire at all.
      //
      // Writing the SAME value again is the intended behaviour on a lost reply —
      // `epochToPersist` is the epoch Redis already holds, never a fresh mint —
      // so a retry converges rather than bricking the agent on a mismatch.
      try {
        await establishBudgetState(agentId, epoch);
      } catch (error) {
        // Cannot confirm the generation ⇒ nothing is forwarded. The contract is
        // two-sided: a matching durable generation, or no upstream call.
        //
        // The hold this attempt just opened is released FIRST, and before the
        // failover branch so both exits release exactly once. Nothing has been
        // dispatched — this returns above the send — so the one full release in
        // the system is the honest ending, and without it every transient
        // database error would strand a reservation that only an operator can
        // clear. Scheduled, not awaited: a failed release leaves an open hold,
        // which is recoverable, while a slower 503 is not better than a fast one.
        waitUntil(releaseUndispatched({ agentId, attemptId }));
        if (!primary) return { kind: "skipped" };
        waitUntil(
          captureError(error, {
            route: "api.proxy",
            method: req.method,
            status: 503,
            provider: attemptProvider,
            agentId,
            jti,
            code: "blocked_budget_state",
          })
        );
        logBlocked("blocked_budget_state", attemptModel, 503);
        captureBlocked("blocked_budget_state", 503);
        return { kind: "response", response: errR(503, "blocked_budget_state") };
      }
      // The purge stays scheduled: it bounds how long a stale `established:
      // false` can be read from cache, but the request does not depend on it
      // and a failed purge must not refuse a call whose epoch is durable.
      // The purge stays scheduled: it bounds how long a stale `established:
      // false` can be read from cache, but the request does not depend on it
      // and a failed purge must not refuse a call whose epoch is durable.
      waitUntil(purgeAgentPolicy(userId, agentId));
      return null;
    };
    if (reserve.epochToPersist) {
      const refused = await persistEpoch(reserve.epochToPersist);
      if (refused) return refused;
    }

    // ── 5a. The periodic limit has no snapshot yet (K1) ────────────────────────
    //
    // The open reserved nothing: the agent has a periodic limit and no record of
    // what this period has already spent — a newly set limit, a changed period,
    // a new generation, or a lost key. Reading that as zero would hand the
    // period's spend back as capacity, so the ledger is asked instead, ONCE,
    // and the open retried with its answer. A ledger that cannot answer refuses
    // the call: the gateway does not invent a starting balance here either.
    if (reserve.needsPeriodSeed) {
      const seed =
        periodLimit?.mode === "set" ? await readPeriodSeed(periodLimit.kind, attemptNowMs) : null;
      if (seed !== null) {
        // The ledger read can cross a signed expiry. The first open reserved
        // nothing; refuse before the retry can create a new reservation.
        const beforeRetry = delegatedHoldExpiry();
        if (beforeRetry) return beforeRetry;
        // The counter the first reply observed rides back with the seed (Codex b3 #2).
        reserve = await openHold({ ...holdArgs, periodSeedMicrocents: seed, periodSeedObservedMicrocents: reserve.periodSeedObservedMicrocents });
        if (reserve.epochToPersist) {
          const refused = await persistEpoch(reserve.epochToPersist);
          if (refused) return refused;
        }
      }
      if (seed === null || reserve.needsPeriodSeed) {
        if (!primary) return { kind: "skipped" };
        waitUntil(
          captureError(new Error("period spend unavailable"), {
            route: "api.proxy",
            method: req.method,
            status: 503,
            provider: attemptProvider,
            agentId,
            jti,
            code: "blocked_budget_state",
          })
        );
        logBlocked("blocked_budget_state", attemptModel, 503);
        captureBlocked("blocked_budget_state", 503);
        return { kind: "response", response: errR(503, "blocked_budget_state") };
      }
    }

    // A LOST-STATE REFUSAL IS NOT A CAP DENIAL, and it returns before the gate
    // so that it cannot become one. `evaluateGate` answers `deniedBy: "budget"`
    // with 402 `blocked_budget`, which an agent reads as "I am out of money" and
    // stops retrying for. This is an operator-recoverable infrastructure fault:
    // 503, retryable, fixed by a rebuild and not by raising a cap. Keeping it
    // out of the gate also keeps the gate's budget contract exactly "a cap
    // denied this" rather than widening it to a third meaning — so only
    // `tokens` / `cost` are ever passed in below.
    if (!reserve.ok && reserve.reason === "delegation_state" && sessionLink != null && reserve.link === sessionLink) {
      // The session's ledger was made moments ago at step 4g, so a missing one was evicted.
      // Not an empty budget: retryable, and the next call's step 4g makes it again.
      if (!primary) return { kind: "skipped" };
      logBlocked("blocked_budget_state", attemptModel, 503);
      captureBlocked("session_state_unavailable", 503);
      return { kind: "response", response: errR(503, "session_state_unavailable", SESSION_STATE_MESSAGE) };
    }
    if (!reserve.ok && reserve.reason === "delegation_state" && refusedByMission(reserve.link)) {
      // The mission's ledger is gone. Never recreated at zero: the job would get its
      // whole money cap again. Fails closed until the owner approves a new mission.
      if (!primary) return { kind: "skipped" };
      logBlocked("blocked_policy", attemptModel, 503);
      captureBlocked("mission_state_unavailable", 503);
      return { kind: "response", response: errR(503, "mission_state_unavailable") };
    }
    if (!reserve.ok && reserve.reason === "delegation_state") {
      // A link's ledger is gone. It is never recreated at zero (lib/state/holds.ts),
      // so this delegation is refused until it expires. Fails closed, like P2.3.
      if (!primary) return { kind: "skipped" };
      logBlocked("blocked_delegation_unavailable", attemptModel, 503);
      captureBlocked("blocked_delegation_unavailable", 503);
      return { kind: "response", response: errR(503, "delegation_state_unavailable") };
    }
    if (!reserve.ok && reserve.reason === "state") {
      // A fallback cannot rescue this: the counters are lost for the AGENT, not
      // for one provider, so every attempt would be refused identically.
      if (!primary) return { kind: "skipped" };
      waitUntil(
        captureError(new Error("budget state unavailable"), {
          route: "api.proxy",
          method: req.method,
          status: 503,
          provider: attemptProvider,
          agentId,
          jti,
          code: "blocked_budget_state",
        })
      );
      logBlocked("blocked_budget_state", attemptModel, 503);
      captureBlocked("blocked_budget_state", 503);
      return { kind: "response", response: errR(503, "blocked_budget_state") };
    }

    const finalGate = evaluateGate({
      ...gateBase,
      provider: attemptProvider,
      model: attemptModel,
      policy: currentPolicyGate.policy,
      policyFailClosed: process.env.POLICY_FAIL_CLOSED === "true",
      ...(currentPolicyGate.policyRateLimit
        ? { policyRateLimit: currentPolicyGate.policyRateLimit }
        : {}),
      budget: {
        ok: reserve.ok,
        // ONLY CAP REASONS REACH THE GATE. `state` was answered above with a
        // 503 and returned; narrowing here rather than widening the gate's
        // budget contract is deliberate, so `deniedBy === "budget"` keeps
        // meaning exactly "a cap denied this". If this union grows again,
        // narrow it here too rather than teaching lib/gate.ts a third meaning.
        ...(reserve.reason === "tokens" || reserve.reason === "cost" || reserve.reason === "period"
          ? { reason: reserve.reason }
          : {}),
        estimateTokens: attemptEstimate,
        estimateMicrocents,
        reservedTokens: reserve.reserved,
        reservedMicrocents: reserve.reservedMicrocents,
        source: "atomic_reserve",
      },
    });
    if (finalGate.deniedBy === "budget") {
      // A failed reserve rolls both dimensions back inside the Lua script, so
      // there is nothing held to release here.
      if (!primary) return { kind: "skipped" };
      if (reserve.reason === "period" && periodLimit?.mode !== "none") {
        logBlocked("blocked_budget_period", attemptModel, 402);
        captureBlocked("blocked_budget_period", 402);
        return { kind: "response", response: periodRefusal(attemptNowMs) };
      }
      if (reserve.reason === "delegation" && sessionLink != null && reserve.link === sessionLink && liveSessionCaps && lineage) {
        logBlocked("blocked_session_cap", attemptModel, 402);
        captureBlocked("blocked_session_cap", 402);
        return {
          kind: "response",
          response: errR(402, "blocked_session_cap", sessionCapMessage("cents", lineage.session, liveSessionCaps)),
        };
      }
      if (reserve.reason === "delegation" && refusedByMission(reserve.link)) {
        logBlocked("blocked_budget", attemptModel, 402);
        captureBlocked("blocked_budget_mission", 402);
        return {
          kind: "response",
          response: errR(
            402,
            "blocked_budget_mission",
            "The most this call could cost, added to what this agent's mission has already spent, would pass the mission's money cap. Raising it is a widening, so only the owner can approve it."
          ),
        };
      }
      if (reserve.reason === "delegation" && delegationLedger) {
        logBlocked("blocked_budget_delegation", attemptModel, 402);
        captureBlocked("blocked_budget_delegation", 402);
        return {
          kind: "response",
          response: errR(
            402,
            "blocked_budget_delegation",
            "The most this call could cost, added to what this worker's delegation (or one above it) has already spent, would pass that delegation's spending cap. Ask the agent that delegated to it for a new delegation."
          ),
        };
      }
      if ((reserve.reason === "subagent" || reserve.reason === "subagent_ledgers") && subLedger) {
        logBlocked("blocked_budget_subagent", attemptModel, 402);
        captureBlocked("blocked_budget_subagent", 402);
        return {
          kind: "response",
          response: errR(402, "blocked_budget_subagent", subagentCapMessage(reserve.reason, subLedger)),
        };
      }
      logBlocked("blocked_budget", attemptModel, 402);
      captureBlocked("blocked_budget", 402);
      return { kind: "response", response: errR(402, "blocked_budget") };
    }

    // From here a reservation is held; it MUST be reconciled on every exit path.

    /**
     * Close this attempt's hold and write its audit row.
     *
     * `outcome` IS REQUIRED AND HAS NO DEFAULT. That is the entire point of the
     * argument: TypeScript then forces an explicit decision at every one of the
     * call sites below, and a new exit path cannot inherit a settlement policy
     * by accident. It is deliberately the THIRD parameter, ahead of the optional
     * `httpStatus`, so every existing call fails to compile rather than
     * silently keeping its old behaviour.
     *
     *   complete       — the provider gave a definitive answer. Charge what was
     *                    observed; that may be nothing.
     *   usage_unknown  — it was dispatched and may have been billed, and nobody
     *                    can say for how much. Charges max(observed, estimate).
     *   not_dispatched — provably never sent. The only full release.
     */
    const reconcile = (
      usage: Usage,
      status: Parameters<typeof writeLog>[0]["status"],
      outcome: "complete" | "usage_unknown" | "not_dispatched",
      httpStatus = 200
    ): Settlement => {
      // Before anything that could throw. The net above must never fire for an
      // attempt whose settlement has already been decided here.
      guard.settled = true;
      // Unpriced when it did not go to the provider's own host: a proxy may mark
      // up, re-route or alias, so a matching model name is not a matching price.
      //
      // `cost` is 0 in that case, and 0 IS NOT THE ANSWER — it is the absence of
      // one. Carry the distinction rather than letting the zero travel alone:
      // the audit row records null (unknown), the receipt carries `unp`, and the
      // spend mirror takes the 0 because unknown money cannot be added to a
      // total. Every one of those three used to receive a bare zero and present
      // it as "this call was free".
      const priced = isPricedEndpoint(custom);
      const longCacheWriteRequested = priced && requestsLongCacheWrite(attemptProvider, cappedBody);
      // Hosted tools the provider reported, on top of their tokens (already in
      // `usage`). The call's wall time bounds any code execution inside it.
      const tokenCost = costMicrocentsForUsage(usage, attemptModel, attemptProvider, custom, longCacheWriteRequested);
      // OpenRouter's charge is the cost it reports (lib/providers/openrouter.ts):
      // only it knows which endpoint served the call. A call that reported none is
      // `usage_unknown`, which keeps whatever was held.
      const cost = !priced
        ? tokenCost
        : attemptProvider === "openrouter"
          ? (usage.reportedMicrocents ?? 0)
          : totalWithHostedTools(attemptProvider, tokenCost, usage.hostedTools, toolPlan, Date.now() - attemptNowMs, longCacheWriteRequested);

      // Every token the provider processed for this call, which is what a token
      // budget is a limit on. Anthropic reports a cached prompt across three
      // fields and `input_tokens` is only the UNCACHED remainder, so summing just
      // input+output charged a steady-state cached agent for ~12 tokens of an
      // ~18,000-token prompt — a cap set in the dashboard that the agent could
      // run straight through. Cache reads are cheap, not free, and they are not
      // absent.
      // Plus the tokens Anthropic's advisor processed (P4), which its usage reports
      // outside the top-level fields: a token cap is a limit on all of them.
      const billedTokens =
        usage.inputTokens +
        usage.outputTokens +
        usage.cacheReadTokens +
        usage.cacheWriteTokens +
        hostedToolTokens(usage.hostedTools);

      // WHAT THE COST DIMENSION IS CHARGED, which is not always the price.
      //
      // For an unpriced endpoint `cost` is 0 — not because the call was free but
      // because nobody could price it. The charge is the reservation, and for a
      // custom endpoint the reservation is 0 (T4-02, at the hold): no dollar
      // limit can reach one (S3-03), so there is no cap for a charge to advance.
      // An unpriced call to a built-in host (Azure, `local`) has no price row
      // and reserved 0 already. The audit row still records
      // `cost_microcents: null` + `unpriced: true`: unknown, not free.
      const chargeMicrocents = priced ? cost : estimateMicrocents;
      // What the ROW will say was observed, in the terms the spend view reads it
      // in: `coalesce(enforced_microcents, coalesce(cost_microcents, 0))`. An
      // unpriced row contributes 0 there, so this is 0 for one.
      const observedMicrocentsForRow = priced ? cost : 0;

      // Close the hold FIRST and hold its promise. Everything after this line —
      // receipt signing included — is then structurally unable to prevent it.
      // Built inline in the tasks array instead, a throw while assembling the
      // writeLog argument would destroy the array before the hold was ever
      // settled, leaving the reservation open and silently shrinking the
      // agent's budget until an operator resolved it by hand.
      //
      // The caller passes only OBSERVED figures. The script computes the release
      // from the estimate IT stored, so settlement can no longer be handed an
      // estimate that disagrees with what was actually reserved — and a replay
      // of any of these is a no-op that returns the first call's answer.
      const settlement: Promise<SettleResult> =
        outcome === "not_dispatched"
          ? releaseUndispatched({ agentId, attemptId })
          : outcome === "usage_unknown"
            ? settleUnknown({
                agentId,
                attemptId,
                tokens: billedTokens,
                microcents: chargeMicrocents,
              })
            : settleKnown({
                agentId,
                attemptId,
                tokens: billedTokens,
                microcents: chargeMicrocents,
              });
      const released: Promise<unknown> = settlement;

      const done = (async () => {
        // What the hold ACTUALLY applied, read back from the script rather than
        // recomputed here. Recomputing would reintroduce the whole defect class:
        // two places deciding what an attempt cost, disagreeing, and the
        // disagreement showing up as an agent refused at a cap the dashboard
        // says it is nowhere near.
        //
        // Resolved ALONGSIDE the receipt rather than before it. Serialising the
        // two would put a Redis round trip in front of the audit row for no
        // reason — the receipt does not depend on the settlement — and it is the
        // audit row that has to survive.
        //
        // `.catch(() => null)` because a settle that FAILED must not also cost
        // the audit row. We then simply do not know what was applied, so the
        // enforced columns are omitted (absence already means "the observed
        // figure was what was enforced", which is the least-wrong reading) and
        // the spend mirror is skipped rather than fed a guess.
        const [applied, receipt] = await Promise.all([
          settlement.catch(() => null),
          // Signed here, inside waitUntil, so the hot path pays nothing for it.
          // signReceipt never throws — it returns null on any failure, including
          // an unconfigured deployment.
          (async () =>
            safeReceipt({
          receiptId: attemptReceiptId,
          ...receiptIdentity,
          agentId,
          provider: attemptProvider,
          model: attemptModel,
          method: req.method,
          path: path.join("/"),
          // The CLIENT's bytes, identical across attempts. That is exactly why a
          // shared req.dig is not a link between two receipts and `prev` is.
          rawBody: capturedBody,
          // THE RECEIPT SPLITS, THE LOG ROW FOLDS. Deliberate, and the two must
          // not be "made consistent" with each other:
          //
          //   here          — `in` is the provider's own `input_tokens`, with the
          //                   cache traffic named separately as `cr`/`cw`. A
          //                   stranger checking this receipt against the
          //                   provider's invoice finds matching numbers, and the
          //                   discounted portions are visible rather than buried.
          //   writeLog below — one folded total, because `reconcile_agent_spend`
          //                   sums `input_tokens + output_tokens` and there is no
          //                   cache column for it to read. Splitting there would
          //                   drop the cache tokens out of authoritative spend at
          //                   the next cron, re-opening the bug this closes.
          //
          // Both describe the same call; `cost` is identical and already includes
          // all three dimensions either way.
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          ...(usage.cacheReadTokens ? { cacheReadTokens: usage.cacheReadTokens } : {}),
          ...(usage.cacheWriteTokens ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
          costMicrocents: cost,
          ...(priced ? {} : { unpriced: true }),
          status,
          httpStatus,
          startedAt: started,
          latencyMs: Date.now() - started,
          policyRevision: currentPolicyGate.liveRev,
          owner: await currentOwner(),
          previousReceiptId: target.prev,
          failoverReason: target.why,
          injection: await injectionClaim(),
            }))(),
        ]);

        const tasks: Promise<unknown>[] = [
          released,
          writeLog({
            id: attemptReceiptId,
            receipt,
            agentId,
            userId,
            // The link that makes this row and an operator's later recovery of
            // the same attempt mutually exclusive. See migration 0056: without
            // it, an attempt the proxy already recorded could be charged a
            // second time by the hold-resolve route.
            attemptId,
            ...logIdentity,
            provider: attemptProvider,
            model: attemptModel,
            // A switched call's row says what the agent asked for (L7, 0088).
            ...(primary && switchedFrom !== null ? { requestedModel: switchedFrom } : {}),
            // The FOLDED total — see the receipt comment above for why this is
            // not the provider's `input_tokens`. No migration is involved, which
            // is the point: naming a cache column that a deployment has not
            // migrated yet would make PostgREST reject the whole insert and this
            // call would write no audit row at all.
            inputTokens:
              usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
            outputTokens: usage.outputTokens,
            costMicrocents: priced ? cost : null,
            // Says WHY the cost above is null, which the null alone cannot: a
            // blocked call has no recorded cost either and was not unpriceable.
            // Written only when true — see the note on LogEntryBase.unpriced,
            // and db/migrations/0053 for why the negative is never sent.
            ...(priced ? {} : { unpriced: true }),
            status,
            // WHAT WAS ENFORCED, when that differs from what was observed above.
            // Not a correction of the observed figures — both are true and they
            // answer different questions. Omitted when they agree, which keeps
            // an ordinary row byte-identical to what this wrote before 0055 and
            // keeps a pre-0055 deployment writing audit rows at all.
            //
            // A REFUSED OR MISSING SETTLE CANNOT CERTIFY A FREE CALL. `conflict`
            // and `anomaly` both return zeros while moving nothing, and this
            // condition used to be "differs from observed" alone — so an
            // attempt whose settle was refused wrote `enforced_tokens: 0`, and
            // `agent_log_spend_rows` reads COALESCE(enforced, observed), which
            // made a provider call that really happened count as free. Those
            // two outcomes leave the cost UNDECIDED and the hold open; absence
            // is the honest answer, and it falls back to what was observed.
            // A replay is not in that set: its figures are the first
            // resolution's, and they really were enforced.
            ...(applied && !applied.conflict && !applied.anomaly
              ? {
                  // Against the row's OWN observed figures (input + output below), not
                  // billedTokens: those leave out the advisor's tokens, so comparing
                  // with the billed total omitted enforced_tokens exactly when it was
                  // needed (whole-repo review 2026-11-25, Gemini b3 #6).
                  ...(applied.appliedTokens !==
                  usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens
                    ? { enforcedTokens: applied.appliedTokens }
                    : {}),
                  ...(applied.appliedMicrocents !== observedMicrocentsForRow
                    ? { enforcedMicrocents: applied.appliedMicrocents }
                    : {}),
                }
              : {}),
            latencyMs: Date.now() - started,
            // The TARGET's verdict, not the request's. See AttemptTarget.
            ...(target.shadowWould ? { policyShadowWould: target.shadowWould } : {}),
            // And here the two diverge. A shadow verdict is per ATTEMPT — the
            // draft is re-evaluated against each provider, and two attempts can
            // legitimately disagree. A sender proof is per REQUEST: it is
            // checked once, at authentication, before any provider is chosen.
            // So it rides the primary attempt's row and no other, which keeps a
            // failed-over call from contributing two identical observations and
            // silently doubling every count built on them.
            ...(primary && senderProofWould ? { senderProofWould } : {}),
          }),
        ];
        // Mirrored for `usage_unknown` TOO, not only `ok`, and with the ENFORCED
        // figures rather than the observed ones.
        //
        // Both halves matter. The checkpoint now folds
        // `coalesce(enforced_*, observed)` over both statuses (0055), so a
        // mirror that skipped `usage_unknown`, or that passed the observed
        // figures, would under-count what the checkpoint counts — and this
        // mirror is what lib/dashboard-attention.ts, lib/control-graph.ts,
        // the passport page and the decision trace all read. The visible
        // symptom is an operator seeing "40 tokens" on an agent that is being
        // refused at its cap.
        //
        // Mirror only an applied settlement. Its existing per-attempt UUID also
        // deduplicates the mirror RPC if it commits but loses its reply (0110).
        if (applied?.applied && (status === "ok" || status === "usage_unknown")) {
          tasks.push(mirrorSpend(agentId, applied.appliedTokens, applied.appliedMicrocents, attemptId));
        }
        // Candidate 3: "this session passed $X". The APPLIED charge only, never a
        // replay's, so a session is not counted twice. Alerts, never refuses.
        if (sessionAlertThreshold != null && lineage && applied?.applied && applied.appliedMicrocents > 0) {
          tasks.push(
            noteSessionSpend({
              userId,
              agentId,
              session: lineage.session,
              deltaMicrocents: applied.appliedMicrocents,
              thresholdMicrocents: sessionAlertThreshold,
              origin: issuerOrRequestOrigin(req.url),
            })
          );
        }
        // L8: the heads-up a few hours before a daily or monthly limit (or the pause
        // line on it). After the charge, off the request path; once a period, and
        // its cheap Redis read comes before the usage read that can reach Postgres.
        if (applied?.applied && applied.appliedMicrocents > 0 && livePeriod.mode === "set") {
          const p = currentPolicySnapshot.pause?.known ? currentPolicySnapshot.pause : null;
          tasks.push(
            noteHeadsUp({
              userId,
              agentId,
              kind: livePeriod.kind,
              capMicrocents: livePeriod.capMicrocents,
              pausePercent: p?.percent ?? null,
              switchModel: p?.switchTo && p.switchTo.provider === provider ? p.switchTo.model : null,
              origin: issuerOrRequestOrigin(req.url),
              nowMs: Date.now(),
              sent: budgetNoticeSent,
              claim: claimBudgetNotice,
              readCounted: readPeriodCounted,
              notify: notifyWorkspace,
            })
          );
        }
        return Promise.all(tasks);
      })();

      return { released, done };
    };

    const terminal = (response: Response, settle: Settlement): AttemptOutcome => {
      waitUntil(settle.done);
      return { kind: "response", response };
    };

    // ── The final gate is a backstop, not only a budget check ───────────────────
    //
    // `finalGate` re-checks all six steps, but until 2026-11-10 only its budget
    // answer was acted on: kill, suspension, scope, endpoint and policy relied on
    // the earlier checks alone. proofs/stops proves those checks and this gate
    // cannot disagree, so nothing got through — but removing an earlier check would
    // have let a killed or out-of-scope call reach the key while this gate said
    // "denied". Any denial here now refuses, before step 6 fetches the credential.
    // Nothing was sent, so the hold is released in full. Should never fire; if it
    // does, an earlier check has drifted, which is why it is also reported.
    //
    // `deniedBy`, not `complete`: a gate still waiting for an input is not acted
    // on here, as before (the fallback and model-switch checks read it the same way).
    if (finalGate.deniedBy) {
      const step = finalGate.deniedBy;
      const status =
        step === "kill" ? "blocked_killed"
        : step === "suspend" ? "blocked_suspended"
        : step === "scope" ? "blocked_scope"
        : step === "endpoint" ? "blocked_endpoint"
        : "blocked_policy";
      // Kill and suspension keep the single opaque wire code, as at the top.
      const wire = step === "kill" || step === "suspend" ? "blocked_suspended" : status;
      waitUntil(
        captureError(new Error(`final gate denied by ${step} after the earlier checks passed`), {
          route: "api.proxy",
          method: req.method,
          status: 403,
          provider: attemptProvider,
          agentId,
          jti,
          code: "final_gate_backstop",
        })
      );
      captureBlocked(status, 403);
      return terminal(errR(403, wire), reconcile(NO_USAGE, status, "not_dispatched", 403));
    }

    // The endpoint read gave no answer. Refuse HERE — before step 6 fetches the
    // credential — because if we do not know where a key is going there is no
    // reason to go and get it, and `get_provider_key` is the only decrypt path
    // in the product (trust boundary 5). The reservation taken above is released
    // by `reconcile` on this path like every other exit.
    //
    // Terminal, not retryable: failing over would hand the same call to the next
    // credential while the same database is still not answering.
    if (!resolvedEndpoint.known) {
      waitUntil(
        captureError(new Error("endpoint resolution failed"), {
          route: "api.proxy",
          method: req.method,
          status: 502,
          provider: attemptProvider,
          agentId,
          jti,
          code: "endpoint_unavailable",
        })
      );
      return terminal(
        errR(502, "endpoint_unavailable"),
        // Refused before step 6 even fetches the credential, so nothing was
        // sent and nothing can have been billed. A full release.
        reconcile(NO_USAGE, "endpoint_unavailable", "not_dispatched", 502)
      );
    }

    // ── 5a. A stored address the current policy does not admit ─────────────────
    //
    // Cloud review 2026-11-03, A1. The key was saved for that address: a LiteLLM or
    // vLLM master key, an internal gateway's token. Sending it to the provider's own
    // host instead hands it to the wrong party, so the call is refused, before the
    // key is decrypted. Azure and `local` keep their own refusal below, whose copy
    // tells the operator the fix for a key that has no host of ours at all.
    if (resolvedEndpoint.refused && !providerRequiresEndpoint(attemptProvider)) {
      const settle = reconcile(NO_USAGE, "endpoint_not_allowed", "not_dispatched", 409);
      // A fallback that cannot run is skipped, like one with no stored key.
      if (!primary) {
        await settle.released;
        waitUntil(settle.done);
        return { kind: "skipped" };
      }
      return terminal(errR(409, "endpoint_not_allowed"), settle);
    }

    // ── 5a'. A credential whose address is part of it, and missing ─────────────
    //
    // Azure has no host of ours. A key with no stored address — or one that its
    // own rule no longer admits, which `resolveEndpoint` reports as none — has
    // nowhere legitimate to go, and the one thing this must never do is pick
    // somewhere. Refused before the key is decrypted (trust boundary 5: nothing
    // is fetched for a call that cannot be sent), and before 5b so the operator
    // is told the actual fix rather than "remove your dollar limit".
    if (!custom && providerRequiresEndpoint(attemptProvider)) {
      const settle = reconcile(NO_USAGE, "endpoint_required", "not_dispatched", 409);
      // A fallback that cannot run is skipped, like one with no stored key.
      if (!primary) {
        await settle.released;
        waitUntil(settle.done);
        return { kind: "skipped" };
      }
      return terminal(errR(409, "endpoint_required"), settle);
    }

    // ── 5b. A dollar cap cannot be enforced against a price nobody knows ───────
    //
    // S3-03, and a DELIBERATE BEHAVIOUR CHANGE rather than a repair — this call
    // used to be allowed. Before it, the estimate was computed before the
    // endpoint was resolved, so `costMicrocents` returned the BUILT-IN
    // PROVIDER'S RETAIL price, and `reconcile` charged that estimate, because
    // settling an unpriced call at zero released the whole reservation and a
    // cost cap could never advance. (Since T4-02 the endpoint is resolved first
    // and a custom endpoint reserves nothing, which is safe only BECAUSE this
    // refusal exists: no dollar limit ever reaches an unpriced call.)
    //
    // Each half was deliberate and each is defensible alone. Together they
    // enforce a dollar limit with a number that has nothing to do with the bill:
    // a gateway you run may mark up, re-route, or answer to `gpt-4o-mini` with
    // something far more expensive, and the agent keeps being admitted against
    // the cheap retail figure long after the real spend passed the cap. The
    // audit row said `null` and `unpriced` throughout — the reporting half was
    // honest and the enforcing half was not, about the same money.
    //
    // So the unknown stays unknown at the enforcement boundary, which is the
    // rule everywhere else in this file. The operator has two real answers:
    // remove the dollar cap, or route this agent somewhere PassControl prices.
    //
    // TOKEN caps are untouched. The provider reports token counts and they are
    // real wherever the call went; only the money is unknowable.
    //
    // Refused here rather than before the reserve, because the endpoint cannot
    // be known any earlier without moving `resolveEndpoint` above `openHold` —
    // and that ordering is load-bearing elsewhere. `not_dispatched` releases the
    // reservation in full, so the momentary hold costs the agent nothing.
    if (custom && dollarLimited) {
      return terminal(
        errR(402, "unpriced_endpoint", unpricedReason),
        reconcile(NO_USAGE, "blocked_unpriced_endpoint", "not_dispatched", 402)
      );
    }

    // ── 5c. An OpenRouter model its own listing cannot price ───────────────────
    //
    // The gate lets OpenRouter past the price-row check because it is priced here,
    // per call. A model with no endpoints (an alias, a router), a variable price,
    // or a listing that could not be read has no price a dollar limit could hold,
    // so it gets the same answer an unlisted model gets at the gate. Nothing was
    // sent; the reservation is released in full. A fallback is skipped instead.
    if (openrouterPriced && !openrouterPrice && !custom) {
      const settle = reconcile(NO_USAGE, "blocked_unpriced_model", "not_dispatched", 402);
      if (!primary) {
        await settle.released;
        waitUntil(settle.done);
        return { kind: "skipped" };
      }
      return terminal(errR(402, "unpriced_model", unpricedReason), settle);
    }

    // Same release + receipt + audit path as the finalGate refusal above.
    const refuseDispatch = (refusal: NonNullable<Awaited<ReturnType<typeof checkDispatchStops>>["refusal"]>) => {
      const message = refusal.session && lineage ? sessionStoppedMessage(lineage.session) : refusal.message
        ?? (refusal.code === "mission_required" ? MISSION_REQUIRED_MESSAGE : undefined);
      captureBlocked(refusal.audit === "blocked_policy" ? refusal.code : refusal.audit, refusal.status, refusal.session ? "session" : undefined);
      const response = errR(refusal.status, refusal.code, message);
      response.headers.set("x-passcontrol-receipt-id", attemptReceiptId);
      return terminal(response, reconcile(NO_USAGE, refusal.audit, guard.dispatched ? "complete" : "not_dispatched", refusal.status));
    };
    const beforeKey = await checkDispatchStops(!primary);
    if (beforeKey.refusal) return refuseDispatch(beforeKey.refusal);

    // ── 6. Resolve provider key (encrypted cache, else Vault RPC) ──────────────
    //
    // The endpoint was resolved just above, AFTER the budget reserve of step 5
    // and before `reconcile` runs — that closure prices the call and a custom
    // endpoint is unpriced. (An earlier version of this comment said "before the
    // budget reserve", which was simply wrong about its own file: `openHold` is
    // step 5 and `resolveEndpoint` comes after it. The real constraint is
    // reconcile, from 0050's temporal-dead-zone fix.) The secret is resolved
    // here, later still, because the check order puts the decrypt last — a call
    // about to be refused is never decrypted for. Those two reads are separated
    // in TIME on purpose and that is not the defect.
    //
    // The defect (S-01) was that they were separated in IDENTITY: neither value
    // named the credential it came from, so an activation or rotation landing in
    // the gap sent secret B to endpoint A — a real provider key delivered to a
    // server that was never selected to receive it. So when a credential id came
    // back with the address, the secret is fetched FOR THAT ID, and 0069 returns
    // nothing if it is no longer the agent's selected credential. That refusal is
    // the fix; there is deliberately no fallback to the unbound read, because a
    // fallback is just the old pairing with an extra step.
    //
    // Since A1 the gate-off path binds too: it reads the row like every mode, so
    // the id is there, and the key is fetched for the credential the address
    // decision was made about. Null only when the tenant has no credential at all.
    let providerKey: string | null = null;
    const boundCredentialId = resolvedEndpoint.known ? resolvedEndpoint.credentialId : null;
    // Sealed FOR this agent, provider and credential (cloud review A2): a value
    // copied here from another agent's entry does not open, and is a miss.
    const keyContext = sealContext.providerKey(agentId, attemptProvider, boundCredentialId);
    // No credential when the address was decided means no key for this call, from the
    // cache or from Vault. Either could only produce a credential the address decision
    // never saw: an unbound cache entry, or one created since, whose own server the
    // decision did not know about. Its key went to the provider's public host (whole-repo
    // review 2026-11-25, Codex b1). The next call resolves the new credential properly.
    const cached = boundCredentialId ? await getCachedKey(agentId, attemptProvider, boundCredentialId) : null;
    if (cached && boundCredentialId) {
      const sealed = unbindCachedKey(cached, boundCredentialId);
      if (sealed) {
        providerKey = await open(sealed, keyContext);
        resolvedSecrets.push(...secretsToRedact(providerKey));
      }
    }
    if (!providerKey && boundCredentialId) {
      // The fence for the FILL, read immediately before the authoritative
      // decrypt so it predates the value it will publish. Deliberately a fresh
      // read rather than the endpoint resolution's: that one is older, and the
      // `key:` namespace is filled on deployments where the endpoint gate is off
      // and no resolution fence was ever taken. Quoting a null there would make
      // every fill fail the moment any credential mutation had ever rotated this
      // fence — correct, and a permanent cache outage.
      let fillFence: string | null = null;
      try {
        fillFence = await readCredentialFence(agentId, attemptProvider);
      } catch {
        // A synchronous throw is possible here, not merely a rejected promise:
        // `Redis.fromEnv()` raises when the environment is incomplete. A bare
        // `.catch()` would not see it.
        fillFence = null;
      }
      const { data: keyData, error: keyError } = await db.rpc("get_provider_key_for_credential", {
        p_agent_id: agentId,
        p_provider: attemptProvider,
        p_credential_id: boundCredentialId,
      });
      if (keyError) {
        // Cloud review 2026-11-03, A3: the read FAILED, which says nothing about what
        // is stored. Not no_provider_key, whose row tells the operator to add a key
        // they may already have: a PassControl-side read failure, 503, like the
        // service route. Nothing was sent. A fallback still steps aside, under a
        // row that says why, and the failure is reported.
        waitUntil(
          captureError(new Error("provider key read failed"), {
            route: "api.proxy",
            method: req.method,
            status: 503,
            provider: attemptProvider,
            code: "credential_unavailable",
          })
        );
        const settle = reconcile(NO_USAGE, "credential_unavailable", "not_dispatched", 503);
        if (!primary) {
          await settle.released;
          waitUntil(settle.done);
          return { kind: "skipped" };
        }
        return terminal(errR(503, "credential_unavailable"), settle);
      }
      providerKey = typeof keyData === "string" ? keyData : null;
      resolvedSecrets.push(...secretsToRedact(providerKey));
      if (providerKey) {
        // store ciphertext only, and — when bound — the id it belongs to
        const key = providerKey;
        waitUntil(
          seal(key, keyContext).then((s) =>
            setCachedKey(
              agentId,
              attemptProvider,
              JSON.stringify({ c: boundCredentialId, k: s }),
              KEY_CACHE_TTL_S,
              boundCredentialId,
              fillFence
            )
          )
        );
      }
    }
    if (!providerKey) {
      // No usage; release the reservation by reconciling with the estimate as spend
      // would over-count, so release exactly the reserve and log zero usage.
      // There was no credential to inject, so the request never left the
       // building.
      const settle = reconcile(NO_USAGE, "no_provider_key", "not_dispatched", 409);
      // A fallback with no stored key is a fallback that cannot run. Release what
      // it took and move on rather than answering the client with its problem.
      if (!primary) {
        await settle.released;
        waitUntil(settle.done);
        return { kind: "skipped" };
      }
      return terminal(errR(409, "no_provider_key"), settle);
    }

    // ── 6b. The address and the secret must belong to one generation ───────────
    //
    // 0069 bound them by credential ID, which stops one credential's key reaching
    // another credential's address. It cannot stop a change BEHIND the same id:
    // rotation replaces the Vault secret in place and an endpoint edit rewrites
    // the same row, so a resolution that read the old address and a decrypt that
    // returned the new secret both name the same credential and pair anyway.
    //
    // The fence closes that window, because every one of those mutations rotates
    // it. If it has moved since the address was resolved, this attempt is holding
    // two halves of different generations and must not send. Nothing is guessed
    // and nothing is re-resolved mid-flight: refuse, and the client's retry gets
    // a coherent pair.
    //
    // Only for a real custom address. With none there is no second destination a
    // secret could be misdelivered to, and a rotation mid-request is then
    // indistinguishable from one that landed a millisecond after dispatch —
    // which no gateway can prevent and this must not pretend to.
    // Also for a credential resolved WITHOUT an address wherever addresses can be set:
    // given one and a new secret in the gap, the new secret (meant for that server)
    // would go to the provider's own host (whole-repo review 2026-11-25, Gemini b1).
    // With the gate off no address is admitted, so there is no second destination.
    if (custom || (boundCredentialId && endpointPolicy().kind !== "off")) {
      // Unreadable means unproven. This is the destination path, which fails
      // CLOSED — the same rule `resolveEndpoint` states for itself, and the
      // opposite of the kill switch, which has Redis suspend as its backstop.
      // There is no backstop for a credential going to the wrong host.
      //
      // THREE outcomes, not two (T4-04). The refusal is the same for the last
      // two and the STATEMENT is not: `credential_changed` is a claim that an
      // operator rotated something, and it is logged, rendered in seven places
      // and signed into a receipt. Emitting it for a read that never completed
      // invents a configuration event out of a Redis fault and sends whoever
      // reads the receipt to look for a rotation that did not happen.
      let observed: string | null;
      try {
        observed = await readCredentialFence(agentId, attemptProvider);
      } catch {
        observed = undefined as never;
      }
      // `null` is not a third kind of match. `rotateFence` SETs a new token
      // rather than deleting the key, so a rotation always shows up as a
      // DIFFERENT non-null value; null after a non-null read is the 24h TTL
      // expiring or an eviction — no observation either way. It refuses for the
      // same reason a throw does, and says the same true thing about why.
      const unreadable = observed === undefined || (observed === null && resolvedEndpoint.fence !== null);
      if (unreadable) {
        return terminal(
          errR(503, "credential_state_unavailable"),
          reconcile(NO_USAGE, "credential_state_unavailable", "not_dispatched", 503)
        );
      }
      if (observed !== resolvedEndpoint.fence) {
        return terminal(
          errR(409, "credential_changed"),
          // Refused before injection: nothing was sent and nothing can have been
          // billed, so this is a full release.
          reconcile(NO_USAGE, "credential_changed", "not_dispatched", 409)
        );
      }
    }

    // ── 7. Inject + forward ────────────────────────────────────────────────────
    //
    const upstreamBase = custom ?? upstreamBaseUrl(attemptProvider);
    let targetUrl: string;
    try {
      // One canonical join. `new URL` silently discards part of an operator's
      // base path — see lib/providers/endpoint.ts — and a gateway that drops
      // `/openai/v1` sends a real credential to a path nobody named.
      //
      // A custom base owns its own version segment, so the canonical path
      // contributes everything after it. Without this the documented
      // `http://vllm.internal:8000/v1` composed to `/v1/v1/chat/completions`
      // and the upstream 404'd — the feature's own example could not work.
      // Ollama's own API lives at the server ROOT, not under the stored `/v1`
      // base (`root` rules in lib/scope.ts): same host and port the operator
      // gate admitted, without its version segment.
      const rootRelative = custom !== null && isRootRelativeEndpoint(attemptProvider, req.method, path);
      const upstreamSuffix = custom && !rootRelative
        ? versionlessUpstreamPath(target.upstreamPath)
        : target.upstreamPath;
      // The client's query string, MINUS this route's own routing parameters.
      // Next re-appends `[provider]` and `[...path]` to `req.url` as ordinary
      // query parameters before a handler runs, so forwarding `req.url`'s search
      // verbatim sent our router's internals to the provider — see
      // forwardableUpstreamSearch. The names come from the params object, so a
      // renamed route segment cannot leave a stale one behind. Inside the try
      // deliberately: a query string that cannot even be parsed refuses the call
      // with nothing dispatched, rather than travelling with a provider key.
      const forwardedSearch = forwardableUpstreamSearch(req.url, Object.keys(params));
      // Unreachable after 5a' (a provider with no host of its own always has a
      // `custom` here), and refused as unbuildable rather than asserted away.
      if (upstreamBase === null) throw new Error("no upstream base");
      targetUrl = `${joinUpstream(rootRelative ? serverRootOf(upstreamBase) : upstreamBase, upstreamSuffix)}${forwardedSearch}`;
    } catch {
      // The upstream URL could not even be constructed. Nothing was sent.
      const settle = reconcile(NO_USAGE, "blocked_endpoint", "not_dispatched", 400);
      if (!primary) {
        await settle.released;
        waitUntil(settle.done);
        return { kind: "skipped" };
      }
      return terminal(errR(400, "blocked_endpoint"), settle);
    }
    const fwdHeaders = new Headers();
    fwdHeaders.set("content-type", "application/json");
    // Forward only a sanitized Accept (strip CR/LF/control chars to prevent header
    // injection, and bound the length). Everything else we set ourselves.
    const accept = req.headers.get("accept");
    if (accept) {
      const safeAccept = accept.replace(/[\r\n\x00-\x1f]/g, "").slice(0, 256);
      if (safeAccept) fwdHeaders.set("accept", safeAccept);
    }
    // The one header taken from the client on purpose (lib/providers/anthropic-beta.ts):
    // Claude Code's body needs its betas, and only betas that change neither reach
    // nor cost are passed. Set before the credential, which nothing can override.
    if (attemptProvider === "anthropic") {
      // The advisor's beta only when this attempt carries an advisor PassControl
      // accepted and holds for (P4); the plan says so. Per-turn effort and tool
      // changes inside `messages` only when the body sent uses them in a way the
      // gateway checked (T3, lib/providers/anthropic-message-controls.ts). Auto
      // mode's server-side checks likewise, for understood `safeguards` only (P7).
      const controls = anthropicMessageControls(cappedBody);
      const beta = forwardableAnthropicBeta(req.headers.get("anthropic-beta"), {
        advisor: Boolean(toolPlan?.advisor),
        perTurnEffort: controls.perTurnEffort,
        toolChanges: controls.toolChanges,
        safeguards: controls.safeguards,
      }).header;
      if (beta) fwdHeaders.set("anthropic-beta", beta);
    }
    // OpenRouter credits traffic to the app these name; PassControl names itself,
    // never the client's app (DECISIONS 2026-10-07, OpenRouter).
    for (const [h, v] of Object.entries(providerAttributionHeaders(attemptProvider))) {
      fwdHeaders.set(h, v);
    }
    for (const [h, v] of Object.entries(authHeaders(attemptProvider, providerKey))) {
      fwdHeaders.set(h, v);
    }
    // Invariant 4 on the way BACK (C3 / S-02): every upstream body below passes
    // through these before it reaches the agent, so an upstream that echoes the
    // key it was sent cannot hand it over. See lib/providers/secret-redaction.ts.
    const echoSecrets = secretsToRedact(providerKey);
    let reflectionReported = false;
    const reportReflection = () => {
      if (reflectionReported) return;
      reflectionReported = true;
      waitUntil(
        captureSecurityEvent("proxy.provider_key_reflected", {
          route: "api.proxy",
          method: req.method,
          provider: attemptProvider,
          agentId,
          jti,
          // Never the key, and never the body that carried it.
          code: "provider_key_reflected",
        })
      );
    };
    const redactHeader = (value: string) => {
      const out = redactSecretsInText(value, echoSecrets);
      if (out.redacted) reportReflection();
      return out.text;
    };
    const redactText = (text: string) => {
      const out = redactSecretsInText(text, echoSecrets);
      if (out.redacted) reportReflection();
      if (!guardMode) return out.text;
      // A key the model wrote into a buffered answer (the secret guard, either mode:
      // once billed there is nothing to refuse, so it is replaced).
      const guarded = redactGuardedText(out.text, guardKey);
      if (guarded.findings.length > 0) {
        secretsRedacted += guarded.findings.length;
        reportSecrets("proxy.secret_in_response", "redacted_secret", secretKinds(guarded.findings.map((kind) => ({ kind }))));
      }
      return guarded.text;
    };
    const redactBody = (body: ReadableStream<Uint8Array>, contentType?: string) =>
      echoSecrets.length ? body.pipeThrough(redactingStream(echoSecrets, reportReflection, contentType)) : body;
    // A streamed answer is watched, not rewritten (secret guard v1): a key the model
    // writes is reported, by kind, when the stream ends.
    const watchSecrets = (body: ReadableStream<Uint8Array>) =>
      guardMode
        ? body.pipeThrough(
            createSecretWatchStream((kinds) => reportSecrets("proxy.secret_in_response", "seen_in_stream", [...new Set(kinds)]))
          )
        : body;


    // ── THE DISPATCH BOUNDARY ────────────────────────────────────────────────
    //
    // ONE ATTEMPT, ONE SEND. `openHold` wrote this attempt at `pre_dispatch`;
    // this is the only transition to `dispatch_may_have_happened`, and it is
    // the last thing that happens before the credential goes anywhere.
    //
    // It buys almost nothing on THIS path — a freshly minted attempt id is
    // always granted — and that is exactly why it went unwired for so long.
    // What it buys is truthful state for the RECOVERY path. Once this has run,
    // SETTLE_LUA's `not_dispatched` guard refuses to release this hold, so an
    // operator resolving an abandoned hold cannot record a request that really
    // was sent as one that never happened. Until this call existed here the
    // phase never moved, that guard could not fire, and `not_spent` on
    // POST /holds/{attemptId}/resolve was a full refund of spent money.
    //
    // A refusal is NEVER a licence to send anyway: whoever won the permission
    // may be inside `fetch` right now with its answer already lost.
    let permitted: DispatchPermissionResult;
    try {
      permitted = await consumeDispatchPermission({ agentId, attemptId });
    } catch (error) {
      // UNREADABLE PERMISSION IS NOT GRANTED PERMISSION. Deliberately the
      // opposite posture to the kill switch, which fails open because Redis
      // suspend is its backstop. There is no backstop here: an unreachable
      // Redis between the reserve and the send means a concurrent dispatch
      // cannot be ruled out, so this one does not happen.
      waitUntil(
        captureError(error, {
          route: "api.proxy",
          method: req.method,
          status: 503,
          provider: attemptProvider,
          agentId,
          jti,
          code: "dispatch_unavailable",
        })
      );
      permitted = { granted: false, reason: "missing" };
    }
    if (!permitted.granted) {
      // A fallback cannot rescue this, for the same reason a lost-state refusal
      // cannot: what is ambiguous is our own accounting for this attempt, not
      // the health of one provider.
      //
      // NOTHING IS SETTLED HERE. The hold stays exactly as it is — open, its
      // reserve intact, visible to the operator through the holds list. If
      // another handler won the permission, that handler owns the settlement;
      // releasing here would hand back capacity for a call that may be in
      // flight. If the hold was already terminal or missing, a settle would
      // move nothing anyway.
      if (!primary) return { kind: "skipped" };
      logBlocked("dispatch_unavailable", attemptModel, 503);
      captureBlocked("dispatch_unavailable", 503);
      return { kind: "response", response: errR(503, "dispatch_unavailable") };
    }
    guard.dispatched = true;

    // The permission read can itself wait. Refresh at the send, after every
    // asynchronous preparation step. This handler exclusively won permission
    // and has not fetched: zero usage is known. After the phase transition a
    // not_dispatched release is forbidden, so reconcile settles known zero.
    const beforeDispatch = await checkDispatchStops();
    if (beforeDispatch.refusal) return refuseDispatch(beforeDispatch.refusal);

    // The first-byte deadline (lib/providers/upstream-deadline.ts), counted from the
    // request's arrival. Past it before the send, nothing goes out: known zero. Else
    // the provider gets what is left, and the timer is cleared the moment it begins
    // answering, so a response that started in time is never cut here.
    const deadlineMs = upstreamFirstByteDeadlineMs();
    const leftMs = deadlineMs === null ? null : started + deadlineMs - Date.now();
    if (leftMs !== null && leftMs <= 0) {
      return terminal(
        errR(504, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE),
        reconcile(NO_USAGE, "upstream_error", "complete", 504)
      );
    }
    const upstreamAbort = new AbortController();
    const forwardAbort = () => upstreamAbort.abort(req.signal.reason);
    if (req.signal.aborted) forwardAbort();
    else req.signal.addEventListener("abort", forwardAbort, { once: true });
    let timedOut = false;
    const deadlineTimer = leftMs === null ? undefined : setTimeout(() => {
      timedOut = true;
      upstreamAbort.abort(new DOMException("upstream first-byte deadline", "TimeoutError"));
    }, leftMs);

    let upstream: Response;
    try {
      upstream = await fetch(targetUrl, {
        method: req.method,
        headers: fwdHeaders,
        body: req.method === "GET" ? undefined : forwardBody,
        signal: upstreamAbort.signal,
        // THE CREDENTIAL DOES NOT FOLLOW REDIRECTS. Left at the `follow`
        // default, the destination stops being ours: the Fetch algorithm
        // deletes only `Authorization`, `Cookie` and `Proxy-Authorization`
        // across a cross-origin hop, and Anthropic's credential rides
        // `x-api-key` (lib/providers.ts) — so it survives, and the real Vault
        // key reaches a host no operator listed. Measured in both undici and
        // the Next-compiled Edge runtime, 2026-09-01.
        //
        // `isEndpointAllowed` decides where this request is AIMED; without
        // this line the runtime decides where it LANDS, and the allowlist in
        // `endpointPolicy()` stops being a control after one 302. Every other
        // provider was protected only by the accident of using a bearer token.
        //
        // A 307/308 replays the body too, so this also stops the agent's
        // prompt being forwarded onward.
        //
        // lib/owner/{domain,github,company}.ts already do this, on fetches
        // that carry no credential at all.
        redirect: "manual",
      });
    } catch (error) {
      clearTimeout(deadlineTimer);
      // Dispatched, no answer by the deadline: the provider may still bill it, so
      // the estimate is charged like any unanswered call. Not retryable: the clock
      // that ran out is this request's, and a fallback would start with none.
      if (timedOut && !req.signal.aborted) {
        return terminal(
          errR(504, "upstream_timeout", UPSTREAM_TIMEOUT_MESSAGE),
          reconcile(NO_USAGE, "usage_unknown", "usage_unknown", 504)
        );
      }
      waitUntil(
        captureError(error, {
          route: "api.proxy",
          method: req.method,
          status: 502,
          provider: attemptProvider,
          agentId,
          jti,
          code: "upstream_unreachable",
        })
      );
      // DISPATCHED, NO ANSWER — and this is the case the plan's table is most
      // easily read backwards. `fetch` THROWING is not "never sent": the
      // request may have reached the provider and been served in full before
      // the connection died. We cannot tell, so the estimate is charged and the
      // hold is closed rather than released. The comment below already said the
      // next provider may be the second to bill this request; the accounting
      // now says so too.
      const settle = reconcile(NO_USAGE, "usage_unknown", "usage_unknown", 502);
      return {
        kind: "retryable",
        // Cannot distinguish "never sent" from "sent, no answer came back", so
        // the next provider may be the second one to bill this request.
        why: "unreachable",
        receiptId: attemptReceiptId,
        response: errR(502, "upstream_unreachable"),
        settle,
      };
    }

    clearTimeout(deadlineTimer);

    // With `redirect: "manual"` a 3xx arrives here as an ordinary response
    // instead of being followed. It is refused, not passed through: a bare 3xx
    // with its `Location` stripped is a confusing answer, and one WITH the
    // Location would hand the caller an address — possibly an internal one —
    // that the gateway reached on its behalf.
    //
    // Terminal rather than retryable. Unreachable-upstream fails over because
    // it is an availability problem; a redirect is a deliberate answer from a
    // provider that is up, and the next credential aimed at the same endpoint
    // would be told the same thing.
    if (upstream.status >= 300 && upstream.status < 400) {
      waitUntil(
        captureError(new Error("upstream answered with a redirect"), {
          route: "api.proxy",
          method: req.method,
          status: 502,
          provider: attemptProvider,
          agentId,
          jti,
          // Deliberately not the Location: the point is that it does not travel.
          code: "upstream_redirect",
        })
      );
      return terminal(
        errR(502, "upstream_redirect"),
        // The provider gave a definitive answer — a 3xx — and did no work for
        // it. Nothing to charge.
        reconcile(NO_USAGE, "upstream_error", "complete", 502)
      );
    }

    const contentType = upstream.headers.get("content-type") ?? "";
    // Ollama's own API streams NDJSON, and does so by default.
    const isStream =
      contentType.includes("text/event-stream") ||
      (usageProtocol === "ollama" && contentType.includes("application/x-ndjson"));

    // Surface upstream errors verbatim (never leak the key); reconcile by releasing.
    //
    // One exception: a provider that answers "this account is out of credit" is
    // telling the agent something it can act on, and PassControl already knows
    // which OTHER providers that agent is scoped for and holds keys to. That case
    // gets a structured 402 naming them instead of an opaque provider error.
    //
    // Everything else must come through byte-for-byte as before, so the body is
    // read ONLY when this provider has a rule for this exact status and the body
    // is JSON. Reading turns a streamed response into a buffered one — on a
    // chunked or event-stream error body that changes what the client receives —
    // so the untouched path is left structurally untouched rather than merely
    // asserted-unchanged in a test with a simple mock body.
    if (!upstream.ok) {
      // The size gate only bites when the provider DECLARES a length. A chunked
      // JSON error carries no content-length and is still inspected: buffering it
      // is no worse than the success path below, which already calls
      // upstream.json() unbounded against the same six allowlisted hosts. A
      // malformed header is not a number and falls to pass-through — the safe
      // direction, chosen here rather than inherited from a NaN comparison.
      const declared = upstream.headers.get("content-length");
      const declaredLength = declared === null ? null : Number(declared);
      const withinSizeGate =
        declaredLength === null ||
        (Number.isFinite(declaredLength) && declaredLength <= MAX_ERROR_BODY_BYTES);
      // A 5xx is retryable without reading anything, so the body is read only
      // when the classifier could actually distinguish something — keeping the
      // streamed pass-through for every case that does not need inspecting.
      // Two reasons to read a body, kept apart. Classifying needs a status the
      // failover reads; REDACTING needs only JSON. A 401's JSON used to stream through
      // the byte redactor, which never decodes `\uXXXX`, so an upstream that escaped
      // the key it echoed handed the client the whole key once parsed (whole-repo
      // review 2026-11-25, Codex b1). Every JSON error within the size gate is now
      // buffered and redacted the way B1-03a's 429 always was.
      //
      // JSON by its MEDIA TYPE, case-insensitively, with any `+json` suffix (RFC 9457
      // problem+json is what error bodies use), and a body with NO type counts too: it
      // is forwarded labelled application/json below. A chunked body is read up to
      // SERVICE_INSPECT_MAX_BYTES (1 MiB, the service route's bound). PAST it, the body
      // is REPLACED, never streamed through the byte redactor, which cannot see an
      // escaped key: before this bound existed it was buffered whole and decoded, so
      // falling back would have reopened that leak (Gemini re-review of b1, #1, and the
      // automated review of its fix, 2026-11-25).
      const mediaType = contentType.split(";")[0]!.trim().toLowerCase();
      const jsonLike = mediaType === "" || mediaType === "application/json" || /^application\/[^/\s]+\+json$/.test(mediaType);
      const readable = jsonLike && withinSizeGate;

      // Null if the stream broke mid-read, in which case there is nothing left to
      // forward either way: the body cannot be re-streamed once consumed.
      let errorBody: string | null = null;
      let overflowed = false;
      if (readable && upstream.body) {
        try {
          const read = await readBounded(upstream.body, SERVICE_INSPECT_MAX_BYTES);
          if (read.complete) errorBody = new TextDecoder().decode(read.bytes);
          else {
            overflowed = true;
            await read.stream.cancel().catch(() => {});
          }
        } catch {
          errorBody = null;
        }
      }
      const inspectable = errorBody !== null && isClassifiableStatus(attemptProvider, upstream.status);
      const why = failoverReasonFor(attemptProvider, upstream.status, inspectable ? errorBody ?? "" : "");

      const passthrough = () =>
        new Response(
          errorBody !== null ? redactText(errorBody)
            : overflowed ? JSON.stringify({ error: { message: "The provider's error body was too large to inspect for credentials, so it was not forwarded.", type: "upstream_error_too_large" } })
            : readable ? null
            : upstream.body && redactBody(upstream.body, contentType), {
          status: upstream.status,
          headers: {
            "content-type": redactHeader(contentType || "application/json"),
            "x-passcontrol-receipt-id": attemptReceiptId,
          },
        });

      // Not in the retry allowlist — a 400/401/403/404 says something about the
      // request or the key, not about the provider's availability, and a second
      // provider would get the same broken call.
      if (!why) {
        return terminal(
          passthrough(),
          // A 400/401/403/404 is the provider declining the request, definitively
          // and without doing the work. Complete, at zero.
          reconcile(NO_USAGE, "upstream_error", "complete", upstream.status)
        );
      }

      if (why === "credit_exhausted") {
        // The provider refused for credit BEFORE doing any work — mayHaveBeenBilled
        // says exactly this about `credit_exhausted`. Nothing to charge.
        const settle = reconcile(NO_USAGE, "provider_exhausted", "complete", 402);
        // Redis-cached and only reached on a call that has already failed, so it
        // costs an approved call nothing. Degrades to an empty list rather than
        // failing the response — see lib/providers/available.ts.
        const alternatives = buildAlternatives({
          scopes,
          providersWithKeys: await readProvidersWithKeys(db, userId),
          failing: attemptProvider,
          method: req.method,
          path,
        });
        // Distinct from `blocked_budget`, which is also a 402 but means
        // PassControl's own budget refused the call before it left the building.
        // An agent must be able to tell "my operator capped me" from "the
        // provider's account is dry". This is the answer when no fallback runs.
        const response = new Response(
          JSON.stringify({
            error: "provider_credit_exhausted",
            provider: attemptProvider,
            alternatives,
          }),
          {
            status: 402,
            headers: {
              "content-type": "application/json",
              "x-passcontrol-receipt-id": attemptReceiptId,
            },
          }
        );
        return { kind: "retryable", why, receiptId: attemptReceiptId, response, settle };
      }

      return {
        kind: "retryable",
        why,
        receiptId: attemptReceiptId,
        response: passthrough(),
        // SPLIT ON THE EXISTING mayHaveBeenBilled, which already draws exactly
        // this line and is the reason it is reused rather than re-derived:
        // `upstream_5xx` may have been served and billed before it failed, so
        // the estimate stands; `rate_limited` and `credit_exhausted` are the
        // provider declining before doing work, so there is nothing to charge.
        settle: mayHaveBeenBilled(why)
          ? reconcile(NO_USAGE, "usage_unknown", "usage_unknown", upstream.status)
          : reconcile(NO_USAGE, "upstream_error", "complete", upstream.status),
      };
    }

    // ── 8/9. Stream tee + reconcile, OR buffered JSON path ─────────────────────
    //
    // Both are terminal. Once the provider has started answering there is nothing
    // left to fail over from — the failover trigger is a response, before the
    // first byte of a body reaches the client.
    // Embeddings: forwarded as they arrive, never buffered. A batch response is
    // tens of megabytes, and the buffered path below holds the whole body, then
    // re-serialises and redacts it as one string. Here the bytes stream through
    // the key-echo redaction and a scanner that keeps only the top-level `usage`
    // (lib/usage/topLevelUsage.ts). It settles on every ending exactly as the
    // SSE branch does: complete only when the document closed and reported
    // usage; otherwise the estimate stands (E2).
    if (usageProtocol === "embeddings" && upstream.body) {
      const { stream, settled } = createUsageTransform(attemptProvider, "embeddings");
      waitUntil(
        settled.then(({ usage, complete }) =>
          reconcile(
            usage,
            complete ? "ok" : "usage_unknown",
            complete ? "complete" : "usage_unknown"
          ).done
        )
      );
      return {
        kind: "response",
        response: new Response(watchSecrets(redactBody(upstream.body, contentType)).pipeThrough(stream), {
          status: 200,
          headers: {
            // No content-length: redaction can change it.
            "content-type": "application/json",
            "x-passcontrol-receipt-id": attemptReceiptId,
          },
        }),
      };
    }

    if (isStream && upstream.body) {
      const { stream, settled } = createUsageTransform(attemptProvider, usageProtocol);
      // The monitored transform settles exactly once on every ending — normal
      // close, client cancel, and a break in the provider's own stream.
      //
      // THE CLASSIFICATION KEYS ON AUTHORITATIVE TERMINAL USAGE, not merely a
      // usage-shaped event or clean EOF. Partial usage remains useful evidence,
      // but never turns a dispatched inference into a confirmed debit.
      //
      // What that fixes. This used to settle a broken stream with the partial
      // tally and log it `upstream_error` — and the authoritative checkpoint
      // counted only `ok` rows, so those tokens dropped straight back out of the
      // cap at the next cron. A stream that broke after delivering real content
      // was, in the end, free. Worse, a stream that closed PERFECTLY CLEANLY and
      // never reported usage at all — an OpenAI-shaped response whose client body
      // lacked `stream: true`, so `include_usage` was never injected, while the
      // streaming branch is chosen from the RESPONSE content-type — settled at
      // zero and logged `ok`. Neither is a measurement; both are absence of one.
      //
      // The zeros are the trap: a call that genuinely consumed nothing and a call
      // whose usage never reached us produce identical numbers. `sawUsage` is the
      // only thing that separates them, which is why it is carried out of the
      // parser rather than inferred here.
      //
      // AND THIS RETIRES A RACE. The status used to depend on `req.signal.aborted`
      // because one client disconnect fires two endings from the same event — the
      // platform cancels the body we returned (→ `cancel`) while req.signal aborts
      // the upstream fetch, whose body then errors under the reader (→ `error`) —
      // and first-to-settle won, so the same disconnect logged `ok` or
      // `upstream_error` depending on timing. Both endings now classify
      // identically, so there is no longer a race to lose: neither is a clean
      // close, so neither is a confirmed accounting, whichever arrives first.
      waitUntil(
        settled.then(({ usage, complete }) => {
          const confirmed = complete;
          return reconcile(
            usage,
            confirmed ? "ok" : "usage_unknown",
            confirmed ? "complete" : "usage_unknown"
          ).done;
        })
      );
      return {
        kind: "response",
        response: new Response(watchSecrets(redactBody(upstream.body, contentType)).pipeThrough(stream), {
          status: 200,
          headers: {
            "content-type": usageProtocol === "ollama" ? "application/x-ndjson" : "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            // The id, not the receipt: on a stream the response headers are already
            // committed before usage resolves, so a usage-bound proof cannot ride
            // here. Same shape on the buffered path so callers have one rule.
            "x-passcontrol-receipt-id": attemptReceiptId,
          },
        }),
      };
    }

    // Non-streaming JSON: read, tally, forward.
    // WHETHER THE BODY WAS READ AT ALL is the question here — NOT whether it
    // contained usage. The two look similar and behave very differently.
    //
    // Buffered inference JSON is not complete merely because it parsed: absent
    // or malformed usage is unknown. `GET /v1/models` is the explicit zero-use
    // discovery exception, not a blanket JSON-zero rule.
    //
    // A stream is the opposite case, and that is why it classifies on
    // `sawUsage`: there, absence is confounded with truncation, and a stream cut
    // off before its usage event looks exactly like one that never had any.
    //
    // What IS uncertain here is a body we could not read. `upstream.json()`
    // falls back to `{}`, which then parses as zero usage and would settle at
    // nothing — for a 200 the provider has already done the work behind.
    let bodyReadable = true;
    const json = await upstream.json().catch(() => {
      bodyReadable = false;
      return {};
    });
    const usage = usageFromJson(attemptProvider, json, usageProtocol);
    // Ollama's metadata calls (show, tags, version) generate nothing either: a
    // body with no usage is a complete call that cost nothing.
    const discovery =
      (req.method === "GET" && isModelListingIndex(path)) || (attemptProvider === "local" && isModelListing(path));
    // Discovery is bounded by the visa. `GET /v1/models` otherwise answers with
    // every model the PROVIDER KEY can reach — the tenant's whole account —
    // rather than the models THIS agent may call, so an SDK's model picker
    // offered choices guaranteed to 403 on first use. A narrowing of the
    // provider's own rows only: nothing is added and nothing is synthesised, and
    // an unrecognised body passes through untouched (see lib/providers/
    // model-listing.ts). Not applied to the single-model retrieve, which names a
    // model the caller already knows.
    const forwarded =
      req.method === "GET" && isModelListingIndex(path)
        ? filterModelListingToScope(json, attemptProvider, scopes)
        : json;
    return terminal(
      new Response(redactText(JSON.stringify(forwarded)), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-passcontrol-receipt-id": attemptReceiptId,
          // After the body argument above, so it counts what that redaction found.
          ...secretsHeader(),
        },
      }),
      reconcile(
        usage,
        bodyReadable && (discovery || usage.complete) ? "ok" : "usage_unknown",
        bodyReadable && (discovery || usage.complete) ? "complete" : "usage_unknown"
      )
    );
  };

  // Whether a configured fallback may be used for THIS call, and — when it may —
  // what the shadow policy would have decided about it. A fallback can never
  // grant capability: it is re-checked against the same gate the primary passed,
  // and the candidate is re-checked on exactly the same inputs so its verdict
  // describes the attempt that actually happens.
  const qualifies = async (
    fallback: FallbackEntry
  ): Promise<{ verdict: "ok" | "skip" | "stop"; shadowWould?: string }> => {
    // A fallback runs with its own model. For embeddings that means vectors from
    // a different model — a different space, usually a different size — returned
    // with a 200, silently corrupting whatever index the agent writes them to.
    // So an embeddings call never fails over; the primary's result stands.
    if (embeddings) return { verdict: "stop" };
    // Trust boundary #3 — revocation is instant. Failover puts a whole extra
    // upstream round-trip between the kill read at the top of this request and
    // the next call going out, so an operator who arms the switch mid-failover
    // must not have it go out. One Redis round-trip, on a call that has already
    // failed.
    const fresh = await checkDispatchStops(false, true);
    const freshKill = fresh.killState;
    const freshSuspended = fresh.suspended;
    const revocation = evaluateGate({
      agentId,
      killState: freshKill,
      suspended: freshSuspended,
      provider: fallback.provider,
      method: req.method,
      path,
      model: "",
    });
    if (revocation.deniedBy === "kill" || revocation.deniedBy === "suspend") {
      return { verdict: "stop" };
    }

    // Built once and used for BOTH evaluations, so the candidate is judged on
    // the same kill state, the same scope and the same clock as enforcement.
    const fallbackBase: GateBaseInput = {
      agentId,
      killState: freshKill,
      suspended: freshSuspended,
      scopes,
      provider: fallback.provider,
      method: req.method,
      path,
      model: fallback.model,
      now: new Date(),
      requestedOutput: requestedOutputTokens(outputLimitShape(fallback.provider, path), bodyObj),
      // A fallback's model must be priceable too, or failover would be a way
      // round the dollar limit the primary was held to.
      dollarLimited,
      // And on a sub-agent's list, or failover would carry a sub-agent to a model
      // its owner never allowed sub-agents to use (sprint C(a)).
      ...(gateBase.subagent ? { subagent: gateBase.subagent } : {}),
    };
    const gate = evaluateGate({
      ...fallbackBase,
      policy: currentPolicyGate.policy,
      policyFailClosed: process.env.POLICY_FAIL_CLOSED === "true",
      // Attempt 1's reading, threaded rather than taken again. rateLimit()
      // MUTATES, so re-running evaluateCurrentPolicyGate here would charge the
      // operator's max_requests_per_hour twice for one client request — silently
      // halving an allowance they wrote about the agent's behaviour, not about
      // the gateway's internal retries.
      ...(currentPolicyGate.policyRateLimit
        ? { policyRateLimit: currentPolicyGate.policyRateLimit }
        : {}),
    });
    // Covers scope, endpoint and policy in one evaluation. A deny rule names a
    // provider AND models, so this is what stops a fallback from silently
    // bypassing a rule the operator wrote.
    if (gate.deniedBy) return { verdict: "skip" };
    // The tool rule is per provider, so a request the primary may carry can be
    // one a fallback must not.
    if (serverSideToolUse(fallback.provider, bodyObj) !== null) return { verdict: "skip" };
    if (fallback.provider === "openrouter" && openrouterModelSelectionField(bodyObj) !== null) return { verdict: "skip" };
    // And a request option is judged for the provider it would go to: one the
    // primary ignores (OpenAI's 12-hour `prompt_cache_options` sent to Groq) can
    // bill above the fallback's row, so under a dollar limit that fallback is skipped.
    if (dollarLimited && unpricedRequestOption(fallback.provider, bodyObj) !== null) return { verdict: "skip" };

    // Same threaded observation, for the same reason: measuring must not charge
    // the counter. shadowVerdict declines to answer rather than reusing a
    // reading taken for a different cap.
    const would = shadowVerdict(currentPolicyGate.shadow, fallbackBase, currentPolicyGate.hourly);
    return {
      verdict: "ok",
      ...(would === null
        ? {}
        : { shadowWould: stampShadowVerdict(would, currentPolicyGate.shadowRev) }),
    };
  };

  // The response says it was switched (L7): `x-passcontrol-model-switched:
  // <asked> -> <sent>`. ASCII, not the plan's arrow: a header value outside
  // Latin-1 throws, and here that would be after the hold opened. A response
  // whose headers are fixed is rebuilt around the same body, never re-read.
  const markSwitched = (response: Response): Response => {
    if (switchedFrom === null || switchedTo === null) return response;
    const value = `${switchedFrom} -> ${switchedTo}`;
    if (!/^[\x20-\x7e]+$/u.test(value)) return response;
    try {
      response.headers.set("x-passcontrol-model-switched", value);
      return response;
    } catch {
      const headers = new Headers(response.headers);
      headers.set("x-passcontrol-model-switched", value);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
  };

  // ── The attempt loop ────────────────────────────────────────────────────────
  const primaryOutcome = await runAttempt(
    {
      provider,
      // The owner's cheaper model past the pause line (4d), or the agent's own.
      model: switchedTo ?? model,
      upstreamPath,
      receiptId,
      prev: null,
      why: null,
      ...(shadowWould ? { shadowWould } : {}),
    },
    { primary: true }
  );
  if (primaryOutcome.kind !== "retryable") {
    // `skipped` is only ever returned for a non-primary attempt.
    await awaitInjectionTaint();
    return markSwitched((primaryOutcome as { kind: "response"; response: Response }).response);
  }

  let held = primaryOutcome;
  let heldSettled = false;
  // Settles the attempt whose response we are currently holding. Called before
  // the next reserve, never after — settling DECRBYs `reserved` while the open
  // script INCRBYs it and compares the total against the cap, so a deferred
  // release lets the next attempt see a doubled reservation and get refused for
  // money it is not spending.
  //
  // THE ORDERING INVARIANT IS UNCHANGED BY THE OUTCOME SPLIT, and both branches
  // still depend on it. Say that plainly, because the split makes a NEW and
  // legitimate refusal look exactly like the old bug: after an `upstream_5xx` or
  // an `unreachable`, the failed attempt's estimate is now CHARGED rather than
  // released, so a tight budget can correctly refuse the fallback. That is the
  // system working — the first attempt may really have been billed — and the fix
  // is not to defer the settle or to delete this ordering. The test that pins
  // the ordering was mutation-tested precisely because asserting invocation
  // order alone still passes with the bug live (tests/proxy-failover.test.ts).
  const settleHeld = async () => {
    if (heldSettled) return;
    heldSettled = true;
    await held.settle.released;
    waitUntil(held.settle.done);
  };

  // A switched call never fails over (L7): a fallback runs its own model, which is
  // not the one the owner picked for past the pause line, and `qualifies` does not
  // know the line exists. The cheaper model's own error is the answer.
  const fallbacks = switchedTo !== null ? [] : await readCurrentAgentFallbacks(db, userId, agentId);
  let attemptsUsed = 1;
  for (const fallback of fallbacks) {
    if (attemptsUsed >= MAX_ATTEMPTS) break;
    const qualified = await qualifies(fallback);
    if (qualified.verdict === "stop") break;
    if (qualified.verdict === "skip") continue;

    const fallbackPath = canonicalEndpointPath(fallback.provider, req.method, path);
    if (!fallbackPath) continue;

    await settleHeld();
    attemptsUsed += 1;
    const next = await runAttempt(
      {
        provider: fallback.provider,
        model: fallback.model,
        upstreamPath: fallbackPath,
        receiptId: crypto.randomUUID(),
        prev: held.receiptId,
        why: held.why,
        ...(qualified.shadowWould ? { shadowWould: qualified.shadowWould } : {}),
      },
      { primary: false }
    );
    if (next.kind === "skipped") continue;
    if (next.kind === "response") {
      await awaitInjectionTaint();
      return next.response;
    }
    held = next;
    heldSettled = false;
  }

  await settleHeld();
  await awaitInjectionTaint();
  return markSwitched(held.response);
}

// ── Keyless demo provider ─────────────────────────────────────────────────────
// A no-key, no-cost provider for the local "try it" experience and for CI. It is
// enabled ONLY when PASSCONTROL_DEMO=1 — production is unaffected. A demo call
// goes through the entire real governance pipeline (identical primitives: verify
// visa, kill switch, per-model scope, atomic budget reserve). The single thing it
// does NOT do is resolve/inject a real provider key or forward upstream — that
// step is replaced with a locally synthesized response, clearly marked `[demo]`.
// So everything that makes PassControl PassControl is real; only the downstream
// model is faked, and the Vault is never touched.
function demoEnabled(): boolean {
  return process.env.PASSCONTROL_DEMO === "1";
}

// Synthetic per-token price so budget/spend demos show real (small) numbers.


function lastUserMessage(body: any): string {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((p: any) => (typeof p?.text === "string" ? p.text : ""))
        .join(" ")
        .trim();
    }
  }
  return "";
}

function demoText(body: any): string {
  const echo = lastUserMessage(body).slice(0, 500);
  return (
    "[demo] PassControl governed this call — visa verified, scope and budget " +
    "enforced, kill switch live. The real provider key never left the vault. " +
    (echo ? `You said: ${echo}` : "Add a real provider key to make this a live model call.")
  );
}

async function handleDemo(req: Request, path: string[], started: number): Promise<Response> {
  // 1. Authenticate through the same two doors as the real provider path.
  const authentication = await authenticateGatewayRequest(req, "demo");
  if (!authentication.ok) return authentication.response;
  const { principal, db, credentialToken } = authentication;
  const passportKill = principal.kind === "passport"
    ? authentication.kill ?? await readKillState(principal.userId, passKillOptions(principal))
    : undefined;
  const demoAuthenticatedAt = Date.now();
  const agentId = principal.agentId;
  const userId = principal.userId;
  const scopes = principal.scopes;
  const credentialUseId = crypto.randomUUID();
  const jti = principal.kind === "passport" ? principal.visaJti : credentialUseId;
  const reserveId = crypto.randomUUID();
  // The demo signs receipts on the same terms as the real path. The synthesized
  // reply is the ONLY fake thing here: which agent called, which gate answered,
  // what it cost and when are all real, and those are the only things a receipt
  // ever claims. Withholding one would make the demo misrepresent the product in
  // the one direction that matters — it is the only surface reachable without a
  // key, so for most people it is the only receipt they will ever see.
  const receiptId = crypto.randomUUID();
  // The caps AS THE CREDENTIAL CARRIES THEM. For a passport visa these are `bt`
  // and `bc`, minted when the visa was issued and authenticated ever since — so
  // on their own they are a snapshot up to a full visa lifetime old. They are
  // the fallback below, not the answer: see S3-04.
  const visaCapTokens: number | null = principal.budgetTokens;
  const visaCapMicrocents: number | null =
    principal.budgetCents == null
      ? null
      : Math.round(Number(principal.budgetCents) * MICROCENTS_PER_CENT);
  // `principal.spentTokens` / `.spentMicrocents` — the visa's `st`/`sc` claims —
  // are deliberately READ BY NOTHING NOW. They used to seed the hot-path spend
  // counters, and that seed was a way to create capacity: the claims are minted
  // from `agents.spent_*`, a best-effort mirror lib/log.ts drops silently on RPC
  // failure, so a cold instance re-seeded from an older, lower number.
  //
  // The claims stay IN the visa — removing them is a visa-shape change and out
  // of scope here — they simply stop deciding anything. Authoritative spend now
  // comes from Redis, which is rebuilt from `agent_logs` when it has to be.

  let currentPolicySnapshot:
    | Awaited<ReturnType<typeof readCurrentAgentPolicyAndShadow>>
    | null = null;
  let passportAuthMethod: PassportAuthMethod = "passport";
  // Only ever set by observe mode. Rides to the audit row and stops there.
  let senderProofWould: SenderProofObservation | undefined;
  if (principal.kind === "passport" && !(passportKill && isBlocked(passportKill, agentId))) {
    currentPolicySnapshot = await readCurrentAgentPolicyAndShadow(db, userId, agentId);
    const senderConstraint = await enforceSenderConstraint(
      req,
      credentialToken,
      principal,
      currentPolicySnapshot,
      passportKill,
      db,
    );
    if (!senderConstraint.ok) return senderConstraint.response;
    passportAuthMethod = senderConstraint.authMethod;
    senderProofWould = senderConstraint.would;
  }

  // The session and sub-agent the client DECLARED (lib/client-lineage.ts). It is
  // NOT identity, and nothing decides on it: it rides inside the two objects below
  // only because they are spread into every receipt and log row this call writes,
  // refusals included, so no path can forget it. Read from the headers alone, so
  // a call refused before its body is read carries the same lineage as one that
  // completed.
  const lineage = readClientLineage(req.headers);
  const receiptIdentity =
    principal.kind === "passport"
      ? ({
          authMethod: passportAuthMethod,
          passportId: principal.passportId,
          visaJti: principal.visaJti,
          lineage,
        } as const)
      : ({
          authMethod: "direct_key",
          agentAccessKeyId: principal.keyId,
          credentialUseId,
          lineage,
        } as const);
  const logIdentity =
    principal.kind === "passport"
      ? ({
          authMethod: passportAuthMethod,
          passportId: principal.passportId,
          jti: principal.visaJti,
          lineage,
        } as const)
      : ({
          authMethod: "direct_key",
          agentAccessKeyId: principal.keyId,
          credentialUseId,
          lineage,
        } as const);

  // Created up here rather than at the policy step below, because the owner read
  // needs it and the first receipt can be written before policy is ever reached.
  // serviceClient() builds a client object; it opens nothing.
  // Same contract as the real path: the header names a decision that WAS
  // recorded, so it only rides on responses that write a row. See the comment on
  // `errR` in handle().
  const errR = (status: number, code: string, message?: string) =>
    new Response(JSON.stringify(
      code === "blocked_budget" ? budgetRefusalBody(code, agentId) : message ? { error: code, message } : { error: code }
    ), {
      status,
      headers: { "content-type": "application/json", "x-passcontrol-receipt-id": receiptId },
    });

  // The revocation gate runs before the body is read; a receipt written there
  // omits the digest rather than reporting one over "".
  let capturedBody: string | null = null;

  let ownerRead: Promise<OwnerClaim | null> | null = null;
  const currentOwner = () => (ownerRead ??= readCurrentOwner(db, userId).catch(() => null));

  const policyFailClosed = process.env.POLICY_FAIL_CLOSED === "true";

  // Wrapped for the same reason as in handle(): this call sits inside the
  // argument list of writeLog, and a throw there destroys the surrounding tasks
  // array before the budget reconcile is ever awaited.
  const safeReceipt = (input: Parameters<typeof signReceipt>[0]): ReturnType<typeof signReceipt> => {
    try {
      return signReceipt(input);
    } catch {
      return null;
    }
  };

  // Set once the policy gate has run, and read by the log helpers below —
  // which are defined first, so this is a `let` rather than a parameter on every
  // one of them. Stays undefined when the agent has no shadow policy, and the
  // key is then omitted from the insert entirely (see lib/log.ts).
  let shadowWould: string | undefined;
  let policyRevision: string | undefined;

  const logBlocked = (
    status: Parameters<typeof writeLog>[0]["status"],
    model?: string,
    httpStatus = 403
  ) =>
    waitUntil(
      (async () => {
        const receipt = safeReceipt({
            receiptId,
            ...receiptIdentity,
            agentId,
            provider: "demo",
            model,
            method: req.method,
            path: path.join("/"),
            rawBody: capturedBody,
            inputTokens: 0,
            outputTokens: 0,
            costMicrocents: 0,
            status,
            httpStatus,
            startedAt: started,
            latencyMs: Date.now() - started,
            policyRevision,
            owner: await currentOwner(),
        });
        return writeLog({
          id: receiptId,
          receipt: receipt instanceof Promise ? await receipt : receipt,
          agentId,
          userId,
          ...logIdentity,
          provider: "demo",
          model,
          status,
          latencyMs: Date.now() - started,
          ...(shadowWould ? { policyShadowWould: shadowWould } : {}),
          ...(senderProofWould ? { senderProofWould } : {}),
        });
      })()
    );

  const capturePolicyBlocked = (reason: string, status: number, rule: string) =>
    waitUntil(
      captureSecurityEvent(`proxy.blocked_policy_${reason}`, {
        route: "api.proxy",
        method: req.method,
        status,
        provider: "demo",
        agentId,
        jti,
        code: `blocked_policy_${reason}`,
        controlScope: rule,
      })
    );

  // 2. Kill switch (platform + tenant + denylist; per-agent suspend), and the
  // declared session's stop, read exactly as the billed path reads it (sprint T8).
  // The public demo's per-visitor Stop (F4) lands here.
  const [kill, suspendRead] = await Promise.all([passportKill ?? readKillState(userId), isSuspended(agentId, lineage?.session ?? null)]);
  const redisSuspended = withRecordedSessionStop(suspendRead, kill, agentId, lineage?.session ?? null);
  const sessionStopped = redisSuspended === "session" && !principalSuspended(principal);
  const suspended = redisSuspended !== false || principalSuspended(principal);
  const revocationGate = evaluateGate({
    agentId,
    killState: kill,
    suspended,
    provider: "demo",
    method: req.method,
    path,
    model: "",
  });
  if (revocationGate.deniedBy === "kill" || revocationGate.deniedBy === "suspend") {
    const blocked = revocationGate.deniedBy === "kill" ? "blocked_killed" : "blocked_suspended";
    // Attribute in the log; keep the wire response opaque (see the other handler),
    // except to say that only this session was stopped.
    logBlocked(blocked);
    if (revocationGate.deniedBy === "suspend" && sessionStopped && lineage) {
      return errR(403, "blocked_suspended", sessionStoppedMessage(lineage.session));
    }
    return errR(403, "blocked_suspended");
  }

  // 3. Per-agent request-rate limit — AFTER the revocation gate, for the reason
  // spelt out on the real path: this counter mutates, so a refused call must not
  // spend the allowance the agent needs once the control is lifted.
  const rl = await rateLimit(`proxy:${agentId}`, PROXY_RATE_LIMIT, PROXY_RATE_WINDOW_S);
  if (!rl.success) {
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(PROXY_RATE_WINDOW_S) },
    });
  }
  // Direct keys reach the policy read only after their unchanged rate limiter.
  currentPolicySnapshot ??= await readCurrentAgentPolicyAndShadow(db, userId, agentId);

  // ── The caps that actually gate this call ──────────────────────────────────
  //
  // The live row wins over the credential's snapshot. Lowering a budget used to
  // do nothing to an outstanding passport visa for up to 15 minutes: `verifyVisa`
  // authenticated the stale `bt` perfectly, the proxy passed it straight to
  // `openHold`, and the atomic Lua enforced it exactly — atomicity protecting
  // the wrong number. Direct Agent Keys never had this, because their
  // authentication RPC returns the current row on every request.
  //
  // It rides the policy read that already happens on every call, so it costs no
  // round trip; the same read's cache is invalidated by `updateAgentBudgets`, so
  // the delay is bounded by that purge rather than by a visa lifetime.
  //
  // `known: false` — an older schema, an entry written before this field, a
  // failed read — keeps the credential's claim, which is exactly what shipped
  // before. An unknown must not become a new denial path, and must not become
  // "no cap" either.
  const liveBudget = currentPolicySnapshot.budget;
  const capTokens: number | null = liveBudget.known ? liveBudget.tokens : visaCapTokens;
  const capMicrocents: number | null = liveBudget.known
    ? liveBudget.cents == null
      ? null
      : Math.round(Number(liveBudget.cents) * MICROCENTS_PER_CENT)
    : visaCapMicrocents;
  const livePeriod = periodFromRead(currentPolicySnapshot.period);
  policyRevision = effectiveLivePolicyRevision(
    currentPolicySnapshot.policy,
    scopes,
    withPeriod({ tokens: capTokens, microcents: capMicrocents }, livePeriod),
    policyFailClosed
  );

  // Parse body (model + stream).
  // Same bound as the real path, and for the same reasons (CP-02). The demo is
  // keyless and synthesised, so there is no credential at stake here — but it is
  // the most reachable endpoint in the product, and an unbounded read is an
  // unbounded read.
  const bounded = await readBoundedBody(req, MAX_BODY_BYTES);
  if (!bounded.ok) return err(413, "payload_too_large");
  let bodyObj: any = {};
  const rawBody = bounded.text;
  // Digest the bytes the client actually sent. From here on a receipt can bind
  // the request; before it, `capturedBody` stays null and the digest is omitted.
  capturedBody = rawBody;
  if (rawBody) {
    try {
      bodyObj = JSON.parse(rawBody);
    } catch {
      return err(400, "invalid_body");
    }
  }
  const model: string = typeof bodyObj?.model === "string" && bodyObj.model ? bodyObj.model : "demo-1";
  const wantsStream = bodyObj?.stream === true;

  // 4. Scope (per-model) + endpoint allowlist.
  const gateBase: GateBaseInput = {
    agentId,
    killState: kill,
    suspended,
    scopes,
    provider: "demo",
    method: req.method,
    path,
    model,
    now: new Date(),
    requestedOutput: requestedOutputTokens(outputLimitShape("demo", path), bodyObj),
  };
  const prePolicyGate = evaluateGate(gateBase);
  if (prePolicyGate.deniedBy === "scope") {
    logBlocked("blocked_scope", model);
    return errR(403, "blocked_scope");
  }
  if (prePolicyGate.deniedBy === "endpoint") {
    logBlocked("blocked_endpoint", model);
    return errR(403, "blocked_endpoint");
  }

  // 5. Current policy — real, because the demo promises the governance path.
  const currentPolicyGate = await evaluateCurrentPolicyGate(
    db,
    userId,
    agentId,
    gateBase,
    withPeriod({ tokens: capTokens, microcents: capMicrocents }, livePeriod),
    currentPolicySnapshot,
    policyFailClosed
  );
  shadowWould = currentPolicyGate.shadowWould;
  if (currentPolicyGate.gate.deniedBy === "policy") {
    const policy = policyBlockDetails(currentPolicyGate.gate);
    logBlocked(BLOCKED_POLICY_STATUS, model, policy.status);
    capturePolicyBlocked(policy.reason, policy.status, policy.rule);
    return policy.reason === "output_limit"
      ? outputLimitRefusal(policy, receiptId)
      : errR(policy.status, "blocked_policy");
  }

  // 5b. The loop breaker (1.9.0), as on the billed path's step 4f: the demo shows the
  // real rules. Before the hold, only for an agent whose policy sets it, fails open.
  const demoLoopRepeats = loopBreakerRepeats(currentPolicySnapshot?.policy ?? null);
  if (demoLoopRepeats != null) {
    const fingerprint = await loopFingerprint({ provider: "demo", method: req.method, path: `/${path.join("/")}`, body: bodyObj });
    const loop = fingerprint ? await checkLoop(agentId, fingerprint, demoLoopRepeats) : null;
    if (fingerprint && loop === null) logFailOpen("loop_breaker");
    if (loop && loop.state !== "ok") {
      logBlocked("blocked_loop", model, 429);
      return new Response(JSON.stringify({ error: "blocked_loop", message: loopPausedMessage(demoLoopRepeats, loop.retryAfterS) }), {
        status: 429,
        headers: { "content-type": "application/json", "x-passcontrol-receipt-id": receiptId, "retry-after": String(loop.retryAfterS) },
      });
    }
  }

  // 5c. Per-session caps (1.9.0), as on the billed path's step 4g, for a session or run the
  // client declares. Calls and minutes refused now; a money cap rides the hold as a link.
  const demoSessionCaps = lineage ? sessionCaps(currentPolicySnapshot?.policy ?? null) : null;
  let demoSessionLedger: { jti: string; capMicrocents: number } | undefined;
  if (demoSessionCaps && lineage) {
    const ledgerJti = demoSessionCaps.cents != null ? await sessionLedgerJti(lineage.session) : undefined;
    const sessionCheck = await checkSessionCaps(agentId, lineage.session, {
      calls: demoSessionCaps.calls,
      minutes: demoSessionCaps.minutes,
      ...(ledgerJti ? { ledgerJti } : {}),
    });
    if (sessionCheck === null) logFailOpen("session_caps");
    else if (!sessionCheck.ok && sessionCheck.reason === "state") {
      logBlocked("blocked_budget_state", model, 503);
      return errR(503, "session_state_unavailable", SESSION_STATE_MESSAGE);
    } else if (!sessionCheck.ok) {
      logBlocked("blocked_session_cap", model, 403);
      return errR(403, "blocked_session_cap", sessionCapMessage(sessionCheck.reason, lineage.session, demoSessionCaps));
    } else if (ledgerJti && demoSessionCaps.cents != null) {
      demoSessionLedger = { jti: ledgerJti, capMicrocents: demoSessionCaps.cents * MICROCENTS_PER_CENT };
    }
  }

  // 6. Budget reserve (atomic) — real, so the budget/kill demos are honest.
  const estimatedUsage = estimateTokenUsage(bodyObj);
  const estimate = estimatedUsage.totalTokens;
  const estimateMicrocents = demoCostMicrocents(estimate);
  // The demo goes through the SAME primitives as the real path — that is what
  // makes the budget and kill demos honest — so it opens a real hold and settles
  // it, rather than keeping a second, simpler accounting that could drift from
  // the one under test.
  const attemptId = crypto.randomUUID();
  // The same budgeted rule as the billed path: a periodic limit alone counts, and an
  // unknown one counts when there is a last-enforced limit to consult (review 2026-11-21,
  // findings 1 and 8).
  const demoBudgeted =
    capTokens != null ||
    capMicrocents != null ||
    livePeriod.mode === "set" ||
    demoSessionLedger !== undefined ||
    (livePeriod.mode === "unknown" &&
      (currentPolicyGate.budgetState?.established === true || (await hasPeriodSnapshot(agentId))));
  const demoBudgetState = demoBudgeted ? currentPolicyGate.budgetState : undefined;
  const demoPeriod: PeriodLimit | undefined = demoBudgeted ? livePeriod : undefined;
  const demoNowMs = Date.now();
  const demoHoldArgs: Parameters<typeof openHold>[0] = {
    agentId,
    attemptId,
    estimate,
    estimateMicrocents,
    capTokens,
    capMicrocents,
    provider: "demo",
    ...(model ? { model } : {}),
    ...(demoBudgetState ? { budgetState: demoBudgetState } : {}),
    ...(demoPeriod ? { periodLimit: demoPeriod } : {}),
    ...(demoSessionLedger ? { delegation: { links: [demoSessionLedger] } } : {}),
    nowMs: demoNowMs,
  };
  let reserve = await openHold(demoHoldArgs);
  // A periodic limit with no snapshot: seed from the ledger once, exactly as
  // the billed path does. The epoch a first open minted is persisted by the
  // block below from whichever reply carries it.
  if (reserve.needsPeriodSeed) {
    const firstEpoch = reserve.epochToPersist;
    const seed =
      demoPeriod?.mode === "set" ? await readLedgerPeriodSpend(agentId, demoPeriod.kind, demoNowMs) : null;
    if (seed === null) {
      if (firstEpoch) {
        try {
          await establishBudgetState(agentId, firstEpoch);
          waitUntil(purgeAgentPolicy(userId, agentId));
        } catch {
          // Refused either way, below.
        }
      }
      logBlocked("blocked_budget_state", model, 503);
      return errR(503, "blocked_budget_state");
    }
    reserve = await openHold({ ...demoHoldArgs, periodSeedMicrocents: seed, periodSeedObservedMicrocents: reserve.periodSeedObservedMicrocents });
    if (!reserve.epochToPersist && firstEpoch) reserve = { ...reserve, epochToPersist: firstEpoch };
    if (reserve.needsPeriodSeed) {
      logBlocked("blocked_budget_state", model, 503);
      return errR(503, "blocked_budget_state");
    }
  }
  if (reserve.epochToPersist) {
    const epoch = reserve.epochToPersist;
    // THE SAME TWO-SIDED CONTRACT AS THE BILLED PATH: a matching durable
    // generation, or no answer. This used to capture-and-continue, on the
    // argument that the demo forwards to no provider and spends no money — true
    // of the provider bill, and beside the point. The demo opens and settles a
    // REAL hold against the SAME counters, deliberately, because that is what
    // makes the budget and kill demos honest. Those counters are fenced by this
    // generation: answer without it, lose Redis later, and Postgres still says
    // "never established", so the next call seeds at zero and the agent's whole
    // spend is gone with its budget restored.
    //
    // It was survivable only while a demo-scoped agent could not also hold a
    // real provider scope — and that was true only because the control plane
    // rejected the pair outright, which is the bug that broke `passcontrol
    // login` for nine days. Now that it accepts them, one `budget_epoch` fences
    // demo calls and billed calls alike, and the laxer path would be the one an
    // attacker picks: it is the call that costs them nothing to make.
    //
    // The availability objection is weaker than it looks. This path already
    // returns 503 `blocked_budget_state` on the sibling condition below, and it
    // already blocks on database reads for the policy gate — a gateway that
    // cannot write cannot honestly demo governance either. One write, on the
    // first budgeted call of an agent's life.
    try {
      await establishBudgetState(agentId, epoch);
    } catch (error) {
      // Nothing was synthesized — this returns above the response — so the one
      // full release is the honest ending. Scheduled, not awaited: a failed
      // release leaves an open hold, which an operator can resolve, while a
      // slower 503 is not better than a fast one.
      waitUntil(releaseUndispatched({ agentId, attemptId }));
      waitUntil(
        captureError(error, {
          route: "api.demo",
          method: req.method,
          status: 503,
          agentId,
          code: "blocked_budget_state",
        })
      );
      logBlocked("blocked_budget_state", model, 503);
      return errR(503, "blocked_budget_state");
    }
    // Stays scheduled: it bounds how long a stale `established: false` can be
    // read from cache, but the answer does not depend on it and a failed purge
    // must not refuse a call whose epoch is already durable.
    waitUntil(purgeAgentPolicy(userId, agentId));
  }
  if (!reserve.ok && reserve.reason === "delegation_state" && demoSessionLedger) {
    // The session's only link: made at step 5c, so a missing one was evicted. Retryable.
    logBlocked("blocked_budget_state", model, 503);
    return errR(503, "session_state_unavailable", SESSION_STATE_MESSAGE);
  }
  if (!reserve.ok && reserve.reason === "state") {
    logBlocked("blocked_budget_state", model, 503);
    return errR(503, "blocked_budget_state");
  }
  const finalGate = evaluateGate({
    ...gateBase,
    policy: currentPolicyGate.policy,
    policyFailClosed: process.env.POLICY_FAIL_CLOSED === "true",
    ...(currentPolicyGate.policyRateLimit
      ? { policyRateLimit: currentPolicyGate.policyRateLimit }
      : {}),
    budget: {
      ok: reserve.ok,
      // Cap reasons only; `state` was answered above. Same narrowing as the real
      // path, for the same reason.
      ...(reserve.reason === "tokens" || reserve.reason === "cost" || reserve.reason === "period"
        ? { reason: reserve.reason }
        : {}),
      estimateTokens: estimate,
      estimateMicrocents,
      reservedTokens: reserve.reserved,
      reservedMicrocents: reserve.reservedMicrocents,
      source: "atomic_reserve",
    },
  });
  if (finalGate.deniedBy === "budget") {
    if (reserve.reason === "delegation" && demoSessionLedger && demoSessionCaps && lineage) {
      logBlocked("blocked_session_cap", model, 402);
      return errR(402, "blocked_session_cap", sessionCapMessage("cents", lineage.session, demoSessionCaps));
    }
    if (reserve.reason === "period" && demoPeriod?.mode === "set") {
      logBlocked("blocked_budget_period", model, 402);
      return new Response(JSON.stringify(budgetRefusalBody("blocked_budget_period", agentId)), {
        status: 402,
        headers: {
          "content-type": "application/json",
          "x-passcontrol-receipt-id": receiptId,
          "retry-after": String(secondsUntilPeriodEnd(demoPeriod.kind, demoNowMs)),
        },
      });
    }
    logBlocked("blocked_budget", model, 402);
    return errR(402, "blocked_budget");
  }
  // The final gate is a backstop here too (review 2026-11-21, finding 8; the billed path's
  // twin is in runAttempt): any denial refuses, and nothing was synthesized, so the hold goes
  // back in full. Should never fire; if it does an earlier check has drifted, so it is reported.
  if (finalGate.deniedBy) {
    const step = finalGate.deniedBy;
    const status =
      step === "kill" ? "blocked_killed"
      : step === "suspend" ? "blocked_suspended"
      : step === "scope" ? "blocked_scope"
      : step === "endpoint" ? "blocked_endpoint"
      : "blocked_policy";
    waitUntil(releaseUndispatched({ agentId, attemptId }));
    waitUntil(
      captureError(new Error(`final gate denied by ${step} after the earlier checks passed`), {
        route: "api.demo", method: req.method, status: 403, agentId, code: "final_gate_backstop",
      })
    );
    logBlocked(status, model, 403);
    return errR(403, step === "kill" || step === "suspend" ? "blocked_suspended" : status);
  }
  // A stop armed while this request was read or held is read again before anything is
  // served, as the billed path does at the send (review 2026-11-21, finding 8). The Redis
  // stops and the visa's expiry: the demo has no mission or delegation rules at admission,
  // so it gains no new refusal kinds here, only the late stop.
  const demoStops = await dispatchStopChecker({
    db, principal, credentialToken, session: null,
    admissionMission: { kind: "none" }, authenticatedAt: demoAuthenticatedAt, missionReadAt: demoAuthenticatedAt,
  })(false, true);
  if (demoStops.refusal) {
    waitUntil(releaseUndispatched({ agentId, attemptId }));
    logBlocked(demoStops.refusal.audit, model, demoStops.refusal.status);
    return errR(demoStops.refusal.status, demoStops.refusal.code);
  }


  // 7. Synthesize the response in place of Vault-key resolution + upstream forward.
  const text = demoText(bodyObj);
  const outputTokens = Math.max(1, Math.ceil(text.length / 4));
  const usage = { inputTokens: estimatedUsage.inputTokens, outputTokens };
  const totalTokens = usage.inputTokens + usage.outputTokens;
  const cost = demoCostMicrocents(totalTokens);

  waitUntil(
    (async () => {
      // Settle the hold FIRST and keep its promise — the same ordering rule as
      // reconcile() on the real path. Built inline in the array below, a throw
      // while assembling the writeLog argument would destroy the array before
      // the hold was ever settled, leaving the reservation open indefinitely and
      // quietly shrinking the agent's budget until someone resolved it by hand.
      //
      // `settleKnown`, because the demo response is synthesised HERE: its usage
      // is not a report from anywhere that could have gone missing. This is the
      // one place in the product where a complete accounting is certain by
      // construction.
      const budget = settleKnown({
        agentId,
        attemptId,
        tokens: totalTokens,
        microcents: cost,
      });

      const audit = (async () => {
        const receipt = safeReceipt({
          receiptId,
          ...receiptIdentity,
          agentId,
          provider: "demo",
          model,
          method: req.method,
          path: path.join("/"),
          rawBody: capturedBody,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costMicrocents: cost,
          status: "ok",
          httpStatus: 200,
          startedAt: started,
          latencyMs: Date.now() - started,
          policyRevision: currentPolicyGate.liveRev,
          owner: await currentOwner(),
        });

        return Promise.all([
          writeLog({
            id: receiptId,
            receipt: receipt instanceof Promise ? await receipt : receipt,
            agentId,
            userId,
            // Carried for the same reason as the real path, even though a demo
            // attempt is settled synchronously here and does not leave open holds
            // today. An unlinked row is one the dedup cannot see.
            attemptId,
            ...logIdentity,
            provider: "demo",
            model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            costMicrocents: cost,
            status: "ok",
            latencyMs: Date.now() - started,
            ...(shadowWould ? { policyShadowWould: shadowWould } : {}),
            ...(senderProofWould ? { senderProofWould } : {}),
          }),
          mirrorSpend(agentId, totalTokens, cost, attemptId),
        ]);
      })();
      return Promise.all([budget, audit]);
    })()
  );

  const id = `demo-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);

  if (wantsStream) {
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    const sse = chunk({ role: "assistant", content: text }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
    return new Response(sse, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-passcontrol-receipt-id": receiptId,
      },
    });
  }

  return new Response(
    JSON.stringify({
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        total_tokens: totalTokens,
      },
    }),
    {
      status: 200,
      headers: { "content-type": "application/json", "x-passcontrol-receipt-id": receiptId },
    }
  );
}
