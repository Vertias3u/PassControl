// Audit-log writes (service role). agent_logs is the append-only source of truth;
// agents.spent_* is a best-effort mirror for the dashboard.
import { serviceClient } from "./supabase";
import type { ClientLineage } from "./client-lineage";
import { captureError } from "./observability";

interface LogEntryBase {
  // Supplied by the proxy so the receipt id can go in a response header before
  // this row exists. Omitted elsewhere, where the DB default is fine.
  id?: string;
  // Detached EdDSA JWS over this call, verifiable by a third party against
  // /.well-known/jwks.json. Null when the deployment configures no signing key.
  // Written in the SAME insert as the row: migration 0006 rejects UPDATE on
  // agent_logs at depth 1 even for service_role, so it cannot be filled in later.
  receipt?: string | null;
  agentId: string;
  userId: string | null;
  /**
   * The budget attempt this row accounts for. Its whole job is to let the
   * operator-recovery insert in the hold-resolve route bounce off a UNIQUE index
   * when the proxy already wrote a row for the same attempt — see migration
   * 0056. Omit it and that dedup silently stops working, because a NULL is
   * distinct from every other NULL in a unique index.
   */
  attemptId?: string;
  provider?: string;
  model?: string;
  /**
   * On a call switched to a cheaper model at the pause line only (1.6.0, L7,
   * 0088): the model the agent asked for, while `model` is the model sent.
   * Written only when set, and only a switch configured in 0088's columns makes
   * one, so no database without 0088 is ever asked for the column.
   */
  requestedModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  // `null` means the cost is UNKNOWN, which is not the same as zero: a custom
  // endpoint cannot be priced, and `agent_logs.cost_microcents` has always been
  // nullable to say so. Every surface that renders it already treats null as
  // "no recorded cost" rather than as free.
  costMicrocents?: number | null;
  /**
   * True when nobody could price this call — see `unpriced` in lib/receipt.ts
   * and `isPricedEndpoint` in lib/pricing.ts.
   *
   * NOT a duplicate of `costMicrocents: null`. The proxy has recorded null for
   * an unpriced call since the unknown-cost work, but null is ambiguous: a
   * BLOCKED call also has no recorded cost, and it is not unpriced — there was
   * simply nothing to price. Both kinds of row carry a receipt and therefore
   * both land in a spend statement's Merkle tree, so a statement that could not
   * tell them apart would report "3 calls we could not price" for three calls it
   * refused. This says which.
   *
   * ONLY THE POSITIVE ASSERTION IS WRITTEN. `false` is left absent, so a priced
   * call's row is byte-identical to what this wrote before the column existed —
   * which is what keeps the conditional spread below safe on a pre-0053 schema.
   * A statement derives "priced" from `cost_microcents is not null` instead, and
   * counts a row with neither as pricing-unknown.
   */
  unpriced?: boolean;
  // blocked_killed vs blocked_suspended distinguishes the kill switch (platform,
  // tenant, or denylist) from a per-agent suspend. Both answer 403
  // "blocked_suspended" on the wire — the split exists only here, for the audit
  // trail. agent_logs.status is plain text, so no migration gates a new value.
  status:
    | "ok"
    | "blocked_budget"
    // The agent's PERIODIC spend limit (K1) is used up for the current calendar
    // UTC day or month. Distinct from blocked_budget because the fix is the
    // opposite one: this clears by itself at the next boundary (the 402 carries
    // retry-after), a cumulative cap only clears when the owner raises it.
    | "blocked_budget_period"
    // The owner's soft pause line (1.6.0, 0087): N % of a limit is used and the
    // owner has not let the agent go on. The limit itself is not reached, and
    // the owner lifts the pause from the agent's page (lib/budget-pause.ts).
    | "blocked_budget_pause"
    // A DECLARED sub-agent used its per-session cap (C(b), 2026-10-10). The agent's
    // main thread and other sub-agents keep running, and a new session starts at zero.
    | "blocked_budget_subagent"
    // Bet D: a WORKER's call. A link of its delegation chain used its cap...
    | "blocked_budget_delegation"
    // 1.9.0 runaway-agent package: the loop breaker paused this agent's model calls.
    | "blocked_loop"
    // 1.9.0: a declared session passed one of its caps (money, calls, minutes).
    | "blocked_session_cap"
    // ...the owner revoked the delegation, or every delegation before a watermark...
    | "blocked_delegation_revoked"
    // ...or its state could not be vouched for (an unreadable revocation, a lost
    // ledger). Fails closed by owner decision P2.3.
    | "blocked_delegation_unavailable"
    | "blocked_endpoint"
    // A hosted tool PassControl does not price (Claude Code's advisor with an
    // unpriced model, tool search, an MCP toolset, OpenAI image generation, …).
    // Logged since P4 (2026-10-08). Refused before policy and hold, never sent.
    | "blocked_server_tool"
    // The secret guard refused a request carrying what looks like a key (2026-10-08,
    // lib/secret-guard.ts). Never forwarded. The row carries no part of the key.
    | "blocked_secret"
    | "blocked_killed"
    | "blocked_suspended"
    | "blocked_scope"
    | "blocked_policy"
    // Distinct from blocked_budget, which is PassControl's OWN budget refusing
    // the call before it went anywhere. This one means the gateway allowed it,
    // forwarded it, and the provider answered that the account has no credit.
    // Same money, opposite party, opposite fix — an operator who confuses them
    // goes and raises a budget that was never the problem.
    | "provider_exhausted"
    // Neither of the above. The gateway refused BEFORE forwarding, because no
    // provider key is stored for this provider — there was nothing to inject.
    // The provider never saw the call, so reporting it as an upstream failure
    // sends the operator to debug an account that was never contacted. The
    // actual fix is one step in this product: store the key.
    | "no_provider_key"
    // The gateway refused before forwarding because it could not find out WHERE
    // this credential goes: the endpoint read failed, and a failed read is not
    // the same answer as "no endpoint set". Distinct from upstream_error for the
    // same reason no_provider_key is — the provider never saw this call, and
    // reporting it as an upstream failure sends the operator to debug an account
    // that was never contacted. The fix here is the database, not the provider.
    | "endpoint_unavailable"
    // The key is stored, and it belongs to a provider with no host of its own
    // (Azure), but no usable address is stored with it. Not no_provider_key: the
    // fix is the opposite one — set this key's resource address, do NOT add a
    // second key. Not endpoint_unavailable: the read answered; the answer was
    // "none". The gateway never guesses a host for such a key.
    | "endpoint_required"
    // The key has its own stored address (a LiteLLM or vLLM server, an internal
    // gateway) and this deployment's PROVIDER_ENDPOINT_MODE does not admit it. Not
    // sent anywhere: the provider's own host is the wrong destination for a key
    // made for another server. 409, nothing sent. Cloud review 2026-11-03, A1.
    | "endpoint_not_allowed"
    | "upstream_error"
    // The call was forwarded and MAY have been billed, but no usage ever
    // arrived — a stream that broke, a stream that closed cleanly without ever
    // reporting usage, a dispatch that got no answer. Distinct from `ok`
    // because it is not a confirmed accounting, and distinct from
    // `upstream_error` because the money question is the opposite one: an
    // upstream error is a call we know produced nothing, this is a call we
    // cannot say that about.
    //
    // It COUNTS TOWARD SPEND (db/migrations/0055): the attempt was charged at
    // max(observed, estimate), and a checkpoint that omitted it would hand the
    // capacity back at the next cron run.
    | "usage_unknown"
    // The gateway refused BEFORE forwarding because its own budget counters for
    // this agent were lost and it declines to invent a starting balance.
    //
    // NOT a budget denial, and the two must never be conflated. `blocked_budget`
    // means the agent is out of money and answers 402; an agent reads that as
    // final and stops retrying. This is an operator-recoverable infrastructure
    // fault, answers 503, and is fixed by a rebuild — not by raising a cap.
    | "blocked_budget_state"
    // The attempt could not obtain its one-use dispatch permission, so it was
    // never sent. A sibling of blocked_budget_state, not of blocked_budget:
    // both are the gateway declining to act on accounting state it cannot
    // vouch for, and both answer 503. The distinction from
    // blocked_budget_state is WHICH state was unreadable — the agent's
    // counters there, this one attempt's dispatch record here — and it matters
    // because this one means another handler may hold this attempt's single
    // send and be inside the provider call right now.
    | "dispatch_unavailable"
    // The credential changed between resolving WHERE it goes and decrypting WHAT
    // goes there, so the attempt was holding an address from one generation and a
    // secret from another. Never sent.
    //
    // A sibling of `endpoint_unavailable` — both are the gateway declining to
    // deliver a credential it cannot place — but the cause is the opposite one:
    // there the destination could not be read at all, here it was read
    // successfully and then superseded. It answers 409 rather than 502 because
    // nothing is broken: the operator rotated something, and the client's retry
    // gets a coherent pair.
    | "credential_changed"
    // Refused before forwarding because the gateway could not READ the
    // credential generation on the second look. Never sent.
    //
    // The sibling `credential_changed` above is an OBSERVATION: a different
    // generation came back, so an operator rotated something and the client's
    // retry gets a coherent pair. This one is the absence of an observation —
    // Redis threw, or the fence's own 24h TTL had expired since the address was
    // resolved. Both refuse, and the refusal is right either way; only one of
    // them is entitled to say a credential changed. Collapsing them (T4-04) put
    // an invented configuration event into an audit row and a SIGNED receipt,
    // and pointed the reader at a rotation that never happened.
    //
    // 503, not 409: nothing about the tenant's configuration is wrong, and a
    // retry once Redis answers will succeed.
    | "credential_state_unavailable"
    // The provider key's own read failed (the decrypt RPC errored), so the gateway
    // does not know whether one is stored. Not no_provider_key, which tells the
    // operator to add one. 503, nothing sent; a retry once the database answers
    // succeeds. Cloud review 2026-11-03, A3.
    | "credential_unavailable"
    // Refused before forwarding because the agent has a DOLLAR cap and the call
    // was bound for an endpoint PassControl cannot price. Never sent.
    //
    // NOT `blocked_budget`, and the difference is the whole point: that one
    // means the agent is out of money, and raising the cap fixes it. This one
    // means the cap cannot be enforced at all, and raising it changes nothing —
    // the operator either removes the dollar cap, or stops routing that agent
    // through an endpoint whose bill nobody here can compute. Token caps are
    // unaffected: the provider's token counts are real wherever the call went.
    | "blocked_unpriced_endpoint"
    // Refused before anything was reserved because the agent has a DOLLAR limit
    // and the model has no price row (lib/pricing.ts): its cost could only be
    // the provider fallback. Never sent. Same remedy as its sibling above, plus
    // a third: add the model's price to the table.
    | "blocked_unpriced_model";
  /**
   * What the budget was actually CHARGED for this attempt, when that differs
   * from the observed figures above.
   *
   * Not a correction of `inputTokens`/`outputTokens`/`costMicrocents`, and must
   * never be read as one. A stream that broke after reporting 40 tokens really
   * did report 40 tokens; what the gateway charged it was max(40, estimate),
   * because the provider may have billed for work nobody could measure. Both
   * numbers are true and they answer different questions.
   *
   * WRITTEN ONLY WHEN THEY DIFFER, and omitted otherwise — the same conditional
   * spread as `receipt`, `policy_shadow_would`, `sender_proof_would` and
   * `unpriced`, for the same reason: PostgREST rejects the WHOLE insert on an
   * unknown column, so a deployment running this code against a pre-0055 schema
   * would write NO audit rows at all, silently, on every call.
   */
  enforcedTokens?: number;
  enforcedMicrocents?: number;
  latencyMs?: number;
  // What a shadow policy WOULD have decided for this call ("allow" /
  // "deny:policy"). Absent when the agent has no shadow policy, or when the
  // shadow evaluation reached no verdict about the policy step.
  policyShadowWould?: string;
  // What the sender-proof check found while the agent was in OBSERVE mode
  // ("pass" / "missing" / "invalid" / "clock_skew" / "replayed"). Absent in
  // every other mode, and absent for a Direct Agent Key. It decides nothing:
  // the call was admitted whatever it says, and `authMethod` stays `passport`
  // — see db/migrations/0049.
  senderProofWould?: string;
  /**
   * `service` for a call to a non-LLM API through the service route (0074).
   * Absent for an LLM call — which is what NULL in `agent_logs.call_kind` has
   * to keep meaning, because 0006 means no historical row can ever be updated.
   */
  callKind?: "service";
  /**
   * Service calls only: METHOD plus the template of the rule that admitted the
   * call, e.g. `GET /repos/acme/*\/issues`. Absent when no rule matched.
   */
  endpoint?: string;
  /**
   * The session and sub-agent the client DECLARED (0079, lib/client-lineage.ts).
   * Identifies the call; never authenticates it.
   */
  lineage?: ClientLineage | null;
}

export type AuthMethod =
  | "passport"
  | "passport_proof_per_request"
  | "direct_key"
  // Bet D (0081): a WORKER under a delegation from the agent, on a bearer visa or a
  // per-request proof made by the worker's key. `passportId` stays the ROOT passport.
  | "delegated"
  | "delegated_proof_per_request";

/** The delegation a worker's call was made under. Required with a delegated method. */
export type LogDelegation = {
  jti: string;
  actor: string;
  chainHash: string;
  links: string[];
};

type PassportLogIdentity = {
  /** Omitted keeps the passport writer compatible with the expansion migration. */
  authMethod?: Exclude<AuthMethod, "direct_key">;
  passportId: string;
  jti: string;
  delegation?: LogDelegation;
  agentAccessKeyId?: never;
  credentialUseId?: never;
};

const isDelegatedMethod = (m: AuthMethod | undefined): m is "delegated" | "delegated_proof_per_request" =>
  m === "delegated" || m === "delegated_proof_per_request";

type DirectKeyLogIdentity = {
  authMethod: "direct_key";
  passportId?: never;
  jti?: never;
  agentAccessKeyId: string;
  credentialUseId: string;
};

export type LogEntry = LogEntryBase & (PassportLogIdentity | DirectKeyLogIdentity);

export async function writeLog(entry: LogEntry): Promise<void> {
  // A delegated method with no delegation would be refused by 0081's shape check,
  // and a delegation under a non-delegated method would read as the parent's own
  // call. Neither is written.
  if (entry.authMethod !== "direct_key" && isDelegatedMethod(entry.authMethod) !== Boolean(entry.delegation)) {
    void captureError(new Error("agent_logs: delegated method and delegation disagree"), { route: "lib.log", code: "delegation_shape" }).catch(() => undefined);
    return;
  }
  const db = serviceClient();
  // Record annotation prevents the direct/passport identity branch from
  // becoming a structural UNION at the Supabase call. PostgREST receives one
  // ordinary object; the discriminated LogEntry type is what proves its shape.
  const row: Record<string, unknown> = {
    ...(entry.id ? { id: entry.id } : {}),
    // Omitted entirely when there is no receipt, rather than sent as null.
    //
    // This is what decouples the code from migration 0016. PostgREST rejects the
    // WHOLE insert if a named column does not exist, so sending `receipt: null`
    // unconditionally would mean a deployment running this code against a
    // pre-0016 schema writes NO audit rows at all — silently, on every call,
    // since agent_logs writes are best-effort. Omitting the key keeps a
    // deployment that has not enabled receipts byte-identical to before.
    // A deployment that DOES set INSTANCE_SIGNING_KEY must run 0016 first.
    ...(entry.receipt ? { receipt: entry.receipt } : {}),
    // Omitted when absent for exactly the reason above, one migration later:
    // PostgREST rejects the whole insert on an unknown column, so naming this
    // unconditionally would mean a deployment running this code against a
    // pre-0020 schema writes NO audit rows at all — silently, on every call.
    // Shadow mode is diagnostics; it must not be able to cost the audit trail.
    ...(entry.policyShadowWould ? { policy_shadow_would: entry.policyShadowWould } : {}),
    // Conditional for exactly the reason above, one migration later: a
    // deployment running this code against a pre-0049 schema must still write
    // its audit rows. Observation must never be able to cost the audit trail.
    ...(entry.senderProofWould ? { sender_proof_would: entry.senderProofWould } : {}),
    // Conditional for exactly the reason above, one migration later: a
    // deployment running this code against a pre-0053 schema must still write
    // its audit rows, and PostgREST rejects the whole insert on an unknown
    // column. Omitted for a PRICED call as well as an unrecorded one, so a
    // priced row is byte-identical to what this wrote before the column existed
    // — absence already means "not known to be unpriced", and sending `false`
    // would claim the opposite of what an unmigrated writer's absence means.
    ...(entry.unpriced ? { unpriced: true } : {}),
    // Conditional for exactly the reason above, one migration later (0055).
    // `!= null` rather than truthiness: an enforced ZERO is a real answer — it
    // is what an undispatched attempt records — and dropping it would leave the
    // row claiming the observed figure was enforced when nothing was.
    // Conditional for exactly the reason above, one migration later (0056).
    ...(entry.attemptId ? { attempt_id: entry.attemptId } : {}),
    // Conditional for exactly the reason above, one migration later (0074).
    // An LLM row names neither column, so it is byte-identical to before.
    ...(entry.callKind ? { call_kind: entry.callKind } : {}),
    ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
    ...(entry.requestedModel ? { requested_model: entry.requestedModel } : {}),
    // Conditional for exactly the reason above, one migration later (0079): a
    // call that declared no lineage names no client column, so its row is
    // byte-identical to before and a pre-0079 schema still accepts it. Agent and
    // parent are omitted for the main agent, which is what NULL means there.
    ...(entry.lineage
      ? {
          client_kind: entry.lineage.kind,
          client_session: entry.lineage.session,
          ...(entry.lineage.agent ? { client_agent: entry.lineage.agent } : {}),
          ...(entry.lineage.parent ? { client_parent: entry.lineage.parent } : {}),
        }
      : {}),
    ...(entry.enforcedTokens != null ? { enforced_tokens: Math.round(entry.enforcedTokens) } : {}),
    ...(entry.enforcedMicrocents != null
      ? { enforced_microcents: Math.round(entry.enforcedMicrocents) }
      : {}),
    agent_id: entry.agentId,
    user_id: entry.userId,
    ...(entry.authMethod === "direct_key"
      ? {
          auth_method: "direct_key",
          agent_access_key_id: entry.agentAccessKeyId,
          credential_use_id: entry.credentialUseId,
          passport_id: null,
          jti: null,
        }
      : {
          // Ordinary passport rows keep taking the long-standing database
          // default. The stronger value must be explicit: it is a statement
          // about a proof this request actually passed, not an identity default.
          ...(entry.authMethod === "passport_proof_per_request"
            ? { auth_method: "passport_proof_per_request" }
            : {}),
          // A worker's call (0081). Conditional like lineage: every other row
          // names none of these, so a pre-0081 schema still accepts it.
          ...(isDelegatedMethod(entry.authMethod) && entry.delegation
            ? {
                auth_method: entry.authMethod,
                delegation_jti: entry.delegation.jti,
                delegation_actor: entry.delegation.actor,
                delegation_chain_hash: entry.delegation.chainHash,
                delegation_links: entry.delegation.links,
              }
            : {}),
          passport_id: entry.passportId,
          jti: entry.jti,
        }),
    provider: entry.provider ?? null,
    model: entry.model ?? null,
    input_tokens: entry.inputTokens ?? null,
    output_tokens: entry.outputTokens ?? null,
    cost_microcents: entry.costMicrocents != null ? Math.round(entry.costMicrocents) : null,
    status: entry.status,
    latency_ms: entry.latencyMs ?? null,
  };
  // One immediate retry covers transient PostgREST failures. If both attempts
  // fail, capture a generic error with identifiers only; never include request
  // bodies, credentials, or provider-key material in observability payloads.
  const isDuplicate = (e: unknown) => (e as { code?: string } | null)?.code === "23505";

  let { error } = await db.from("agent_logs").insert(row);
  // A duplicate on the FIRST attempt is not a lost response: something else
  // already wrote this id, which means reconcile ran twice. Don't retry it, and
  // don't swallow it — that is precisely the bug worth surfacing.
  if (error && !isDuplicate(error)) {
    ({ error } = await db.from("agent_logs").insert(row));
    // A duplicate on the RETRY means our own first insert actually landed and
    // only its response was lost. The row is there, so this is a success.
    // Reachable only since the caller started supplying `id`.
    if (isDuplicate(error)) return;
  }
  if (error) {
    await captureError(new Error("agent log insert failed after retry"), {
      route: "lib.log.writeLog",
      method: "INSERT",
      status: 500,
      agentId: entry.agentId,
      jti: entry.authMethod === "direct_key" ? entry.credentialUseId : entry.jti,
      provider: entry.provider,
      code: "agent_log_insert_failed",
    });
  }
}

/** Best-effort spend mirror in µ¢; attemptId deduplicates an immediate RPC retry (0110). */
export async function mirrorSpend(
  agentId: string,
  addTokens: number,
  addMicrocents: number,
  attemptId: string
): Promise<void> {
  const db = serviceClient();
  const params = {
    p_attempt_id: attemptId,
    p_agent_id: agentId,
    p_tokens: addTokens,
    p_microcents: Math.round(addMicrocents),
  };
  let { error } = await db.rpc("increment_agent_spend_once", params);
  if (error) ({ error } = await db.rpc("increment_agent_spend_once", params));
  if (error) {
    await captureError(new Error("agent spend mirror failed after retry"), {
      route: "lib.log.mirrorSpend",
      method: "RPC",
      status: 500,
      agentId,
      code: "spend_mirror_failed",
    });
  }
}
