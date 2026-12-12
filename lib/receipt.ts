import { PQ_RECEIPT_VER } from "./receipt-claims";
// Signed call receipts — the artifact a third party can verify without us.
//
// Every proxied call can produce a detached EdDSA JWS binding: which passport
// made it, under which visa, to which provider and model, what the gateway
// decided, what it cost, and a SHA-256 digest of the request the client sent.
// A holder verifies it offline against the JWK published at
// /.well-known/jwks.json — no account here, no callback, and it still verifies
// after this deployment is gone.
//
// ── What a receipt does NOT claim ────────────────────────────────────────────
//
// 1. It binds the REQUEST, not the response. The digest covers the bytes the
//    client sent; nothing here attests to what came back. (Response digests are
//    a clean later addition — createUsageTransform already sees every chunk —
//    but "the response" on a cancelled SSE stream needs its own definition.)
//
// 2. The digest covers what the CLIENT sent, not what the gateway forwarded.
//    Those differ: the proxy injects stream_options.include_usage for
//    OpenAI-shaped streams and re-serialises. Digesting the client's bytes is
//    the deliberate choice — the verifier is the party holding those bytes.
//
// 3. The claim is ONE-DIRECTIONAL. A receipt proves a call happened; the
//    absence of one proves nothing. writeLog is best-effort by design: after
//    two failed inserts it gives up with a captureError (lib/log.ts), so a
//    database outage loses the row and the receipt with it.
import { sha256 } from "@noble/hashes/sha256";

import { DOOR_ACT_RECEIPT_VERSION, RECEIPT_PROTOCOL } from "@/cli/protocols.mjs";
import { bytesToBase64url, utf8ToBytes } from "./encoding";
import { instanceIssuer } from "./crypto/instanceKey";
import { loadInstanceArtifactSigner, signInstanceArtifact, type InstanceArtifactSigner } from "./crypto/instance-artifact-signer";
import { RECEIPT_TYP } from "./crypto/jws";
import type { LogEntry } from "./log";
import type { ClientLineage } from "./client-lineage";

/** Maximum supported receipt version. Signers choose the wire version for each signature family. */
export const RECEIPT_VER = RECEIPT_PROTOCOL.maximum;
/**
 * Pinned, not the maximum. Version 2 said "a Direct Agent Key authenticated this";
 * when the maximum moved to 3 for delegated receipts (Bet D), direct-key receipts
 * had to stay exactly as every verifier already in the field reads them.
 */
export const DIRECT_KEY_RECEIPT_VER = 2;
/** A worker's receipt (Bet D). See RECEIPT_PROTOCOL for why it is its own version. */
export const DELEGATED_RECEIPT_VER = 3;
/** The gateway ending a standing thing on the owner's stop, never an agent call. */
export const GATEWAY_ENDING_RECEIPT_VER = 4;
export const DOOR_ACT_RECEIPT_VER = DOOR_ACT_RECEIPT_VERSION;

export interface OwnerClaim {
  kind: string;
  sub: string;
  tier: string;
  vat: string | null;
}

interface ReceiptInputBase {
  receiptId: string;
  agentId: string;
  provider: string;
  model?: string;
  method: string;
  path: string;
  // null when the gateway refused before it read the body — the revocation gate
  // runs first, deliberately. `req` is then omitted rather than reported as a
  // digest of "", which would read as "the client sent an empty body".
  rawBody: string | null;
  inputTokens: number;
  outputTokens: number;
  /**
   * Prompt-cache traffic, when the provider reported any.
   *
   * `inputTokens` above stays exactly the provider's OWN `input_tokens` — the
   * uncached remainder — so a reader reconciling this receipt against an
   * Anthropic invoice finds the same number in both. These two name the rest of
   * the prompt, which is billed at different rates, so the whole input is
   * `inputTokens + cacheReadTokens + cacheWriteTokens` and `cost` already
   * accounts for all three.
   *
   * Note this convention differs on purpose from `agent_logs.input_tokens`,
   * which folds all three into one figure because the spend checkpoint sums that
   * column. Neither should be changed to match the other — see the fold comment
   * in the proxy's reconcile().
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costMicrocents: number;
  /**
   * True when nobody could price this call — it went to a custom endpoint, which
   * may mark up, re-route, alias onto a local model, or be free. `costMicrocents`
   * is then 0 because the type requires a number, and that 0 means NOTHING.
   * See `isPricedEndpoint` in lib/pricing.ts, which is where the decision is made.
   */
  unpriced?: boolean;
  /**
   * `svc` for a call to a non-LLM API through the service route (0074). Signed
   * as `cls`, additive exactly like `unp`: absent on an LLM receipt, so those
   * stay byte-identical and `ver` does not move.
   */
  callClass?: "svc";
  status: LogEntry["status"];
  httpStatus: number;
  startedAt: number;
  // The WHOLE request, not the gateway's own overhead: every caller computes it
  // as `Date.now() - started` where `started` is the top of the handler, and the
  // success path evaluates it inside reconcile() — which runs in waitUntil,
  // after the response is already with the client. So it spans the pre-checks,
  // the provider call, and some post-response bookkeeping. On an approved call
  // the provider dominates it completely. Never render this as "gateway
  // latency"; that reads as overhead we added. tests/public-receipt-page pins it.
  latencyMs: number;
  /**
   * Revision of the effective live authorization rules evaluated for this
   * call: policy document, scopes, token/cost caps and unreadable-policy
   * posture. Optional only so callers can still parse and verify historical
   * receipts issued before this additive claim existed.
   */
  policyRevision?: string;
  owner?: OwnerClaim | null;
  /**
   * Set only on an attempt that followed a failed one. Two receipts, never one
   * compound object: a receipt binds ONE call to ONE provider decision, and an
   * attempt list would make it a compound artifact every verifier — SDK, CLI,
   * public page — has to learn to render.
   *
   * The link is explicit rather than inferred. Both attempts share a `req`
   * digest, because that digest covers the client's bytes and those do not
   * change between attempts — but matching two receipts by a shared digest is a
   * guess, not a link.
   */
  previousReceiptId?: string | null;
  /** Why the gateway moved on. Allowlisted; see FailoverReason. */
  failoverReason?: string | null;
  /**
   * The session and sub-agent the client DECLARED (lib/client-lineage.ts). Never
   * authenticated: any local process can send these headers. Signed as `ctx`
   * with `src: "declared"`, so it can never read as passport-proven.
   */
  lineage?: ClientLineage | null;
  /**
   * The injection guard's findings in this request, as injectionReceiptClaim
   * (lib/injection-guard.ts) gives them (plans/injection-guard.md §5). Absent when nothing was found.
   */
  injection?: InjectionReceiptClaim | null;
  /**
   * The mission this call was decided under (idea 11), signed as `msn`. Additive like
   * `inj`: absent on a call with no mission, so every receipt issued before this
   * existed, and every call without a mission, is byte-identical and `ver` does not
   * move. `h` is the hash of the exact revision that decided the call, so a stranger
   * holding the owner-signed document can check it; `d` is what the mission said.
   */
  mission?: ReceiptMission | null;
}

// `na`: the call was decided before any model was read (a refusal), so the mission had nothing to say.
export type ReceiptMissionDecision = "in" | "out" | "approved" | "shadow_in" | "shadow_out" | "na";
export interface ReceiptMission {
  id: string;
  hash: string;
  decision: ReceiptMissionDecision;
}

type PassportReceiptIdentity = {
  authMethod?: "passport" | "passport_proof_per_request";
  passportId: string;
  visaJti: string;
  agentAccessKeyId?: never;
  credentialUseId?: never;
};

/** A worker acting under a signed delegation from the agent (Bet D). */
type DelegatedReceiptIdentity = {
  authMethod: "delegated" | "delegated_proof_per_request";
  /** The ROOT passport: the agent the worker acts for. */
  passportId: string;
  visaJti: string;
  delegation: { actor: string; jti: string; depth: number; chainHash: string };
  agentAccessKeyId?: never;
  credentialUseId?: never;
};

type DirectKeyReceiptIdentity = {
  authMethod: "direct_key";
  passportId?: never;
  visaJti?: never;
  agentAccessKeyId: string;
  credentialUseId: string;
};

type GatewayEndingReceiptIdentity = {
  authMethod: "gateway_ending";
  ending: {
    thing: string; // standing_things.id
    kind: string;
    trigger: "kill_switch" | "session" | "service" | "mission_end" | "budget_pause";
    stoppedAt: number; // Unix seconds
  };
  passportId?: never;
  visaJti?: never;
  agentAccessKeyId?: never;
  credentialUseId?: never;
};

export type ReceiptInput = ReceiptInputBase &
  (PassportReceiptIdentity | DelegatedReceiptIdentity | DirectKeyReceiptIdentity | GatewayEndingReceiptIdentity);

export interface RequestDigest {
  alg: "sha-256";
  dig: string;
  len: number;
}

/** SHA-256 over the exact bytes the client sent. `len` is bytes, not characters. */
export function requestDigest(rawBody: string): RequestDigest {
  const bytes = utf8ToBytes(rawBody ?? "");
  return { alg: "sha-256", dig: bytesToBase64url(sha256(bytes)), len: bytes.length };
}

export function buildReceiptClaims(input: ReceiptInput): Record<string, unknown> {
  const claims: Record<string, unknown> = {
    iss: instanceIssuer(),
    sub: input.authMethod === "gateway_ending"
      ? "gateway"
      : input.authMethod === "direct_key" ? input.agentId : input.passportId,
    jti: input.receiptId,
    iat: Math.floor(Date.now() / 1000),
    agid: input.agentId,
    prov: input.provider,
    mdl: input.model ?? null,
    mth: input.method,
    path: input.path,
    // `cr` / `cw` are added only when the provider reported cache traffic, so a
    // receipt for an uncached call is byte-identical to one issued before these
    // existed. `ver` deliberately does NOT move for them: the SDK verifier
    // refuses an artifact NEWER than it understands but ignores unknown claims
    // within a supported version, which is exactly the mechanism that lets a
    // field be added without invalidating verifiers already in the field.
    // Bumping the version would reject every new receipt on an older verifier.
    use: input.authMethod === "gateway_ending" ? { in: 0, out: 0 } : {
      in: input.inputTokens,
      out: input.outputTokens,
      ...(input.cacheReadTokens ? { cr: input.cacheReadTokens } : {}),
      ...(input.cacheWriteTokens ? { cw: input.cacheWriteTokens } : {}),
    },
    cost: input.authMethod === "gateway_ending" ? 0 : Math.round(input.costMicrocents),
    // Optional, exactly like `cr` / `cw` above and for the same compatibility
    // reason: present only on the calls it describes, so a receipt for a priced
    // call is byte-identical to one issued before this existed and every
    // verifier already in the field keeps working. `ver` does not move.
    //
    // `cost` stays a number rather than being omitted — sdk/verify.ts types it
    // as required, so dropping it would break published verifiers. The claim is
    // that the number is not meaningful, and this is what says so.
    ...(input.unpriced ? { unp: true } : {}),
    ...(input.authMethod === "gateway_ending" ? { cls: "svc" } : input.callClass ? { cls: input.callClass } : {}),
    res: { status: input.status, http: input.httpStatus },
    t0: input.startedAt,
    lat: input.latencyMs,
    // Passport receipts remain version 1 and retain their exact identity
    // claims. Version 2 exists specifically to say that a bearer Direct Agent
    // Key — not a passport signature — authenticated this call.
    ver: input.authMethod === "gateway_ending"
      ? GATEWAY_ENDING_RECEIPT_VER
      : input.authMethod === "direct_key"
        ? DIRECT_KEY_RECEIPT_VER
        : input.authMethod === "delegated" || input.authMethod === "delegated_proof_per_request"
          ? DELEGATED_RECEIPT_VER
          : 1,
  };
  if (input.authMethod === "gateway_ending") {
    claims.auth = { kind: "gateway_ending" };
    claims.end = {
      thg: input.ending.thing,
      knd: input.ending.kind,
      trg: input.ending.trigger,
      sat: input.ending.stoppedAt,
    };
  } else if (input.authMethod === "delegated" || input.authMethod === "delegated_proof_per_request") {
    // `sub` stays the root passport; who actually acted is the worker in `act`. A
    // stranger holding the chain checks it against `ch` (sdk/verify.ts).
    claims.vjti = input.visaJti;
    claims.auth = {
      kind: "delegated",
      act: input.delegation.actor,
      dlg: input.delegation.jti,
      dep: input.delegation.depth,
      ch: input.delegation.chainHash,
      ...(input.authMethod === "delegated_proof_per_request" ? { prf: true } : {}),
    };
  } else if (input.authMethod === "direct_key") {
    claims.auth = {
      kind: "direct_key",
      kid: input.agentAccessKeyId,
      use: input.credentialUseId,
    };
  } else {
    claims.vjti = input.visaJti;
    // Additive and absent from historical/bearer passport receipts. Keeping
    // version 1 is deliberate: existing verifiers ignore this new field, while
    // updated ones can distinguish proof enforced for THIS request.
    if (input.authMethod === "passport_proof_per_request") {
      claims.auth = { kind: "passport_proof_per_request" };
    }
  }
  // Additive and optional for historical inputs. New governed calls always
  // supply it from the policy snapshot they actually evaluated; keeping `ver`
  // unchanged is what lets existing receipt consumers ignore the new field.
  if (input.policyRevision) claims.pol = input.policyRevision;
  // Omitted when the gateway refused before reading the body. Absent means
  // "never read"; a digest of "" would mean "the client sent nothing".
  if (input.rawBody !== null && input.rawBody !== undefined) {
    claims.req = requestDigest(input.rawBody);
  }
  // Present only once an owner is bound and published (Phase 2). Omitted rather
  // than null so a receipt from a deployment with no owner binding is not
  // mistaken for one that deliberately withheld it.
  if (input.owner) claims.own = input.owner;
  // Additive and optional, so `ver` stays 1: a verifier already in the field
  // ignores claims it does not recognise (sdk/verify.ts), and bumping the version
  // would invalidate every one of them for a feature they do not need to
  // understand. Omitted rather than null on a call that never failed over, so
  // their presence alone means "this attempt followed another".
  if (input.previousReceiptId) claims.prev = input.previousReceiptId;
  if (input.failoverReason) claims.why = input.failoverReason;
  // Additive for the same reason, `ver` unchanged on both doors: present only
  // when something was declared, so a call without lineage signs the receipt it
  // signed before this existed. `src: "declared"` is fixed, never derived: these
  // values identify a call, they do not authenticate it (trust boundary 1).
  // agt/par are omitted for the main agent, which is what their absence means.
  if (input.lineage) {
    const { kind, session, agent, parent } = input.lineage;
    claims.ctx = {
      src: "declared",
      cli: kind,
      ses: session,
      ...(agent ? { agt: agent } : {}),
      ...(parent ? { par: parent } : {}),
    };
  }
  // Additive for the same reason (owner, 2026-10-30), `ver` unchanged: present only
  // when the injection guard found something in this request. Kinds only, never a
  // path, an HMAC or a word of the block; the agent receives a receipt's id, never
  // the receipt, so it cannot read back which wording got through.
  if (input.injection) claims.inj = input.injection;
  // Additive, `ver` unchanged (see ReceiptInputBase.mission).
  if (input.mission) claims.msn = { id: input.mission.id, h: input.mission.hash, d: input.mission.decision };
  return claims;
}

/** The `inj` claim: the detector, how many blocks it flagged, and their families. */
export interface InjectionReceiptClaim {
  d: string;
  n: number;
  f: string[];
}

/**
 * Sign a receipt, or return null.
 *
 * NEVER THROWS. This is called inline while building the writeLog argument
 * inside the proxy's reconcile() — a throw there takes out the whole tasks
 * array, so the budget reservation is never reconciled and the audit row is
 * never written. A missing receipt is a degraded artifact; a missing reconcile
 * is a silently shrinking budget. tests/receipt.test.ts pins this.
 */
export function signReceipt(input: ReceiptInput): string | null | Promise<string | null> {
  const signWith = (signer: InstanceArtifactSigner | null) => {
    try {
      if (!signer || !instanceIssuer()) return null;
      const claims = buildReceiptClaims(input);
      if (signer.alg !== "EdDSA") {
        claims.auth = !claims.auth || input.authMethod === "passport_proof_per_request"
          ? { kind: "passport", ...(input.authMethod === "passport_proof_per_request" ? { prf: true } : {}) }
          : claims.auth;
        claims.ver = PQ_RECEIPT_VER;
      }
      return signInstanceArtifact(signer, RECEIPT_TYP, claims);
    } catch {
      return null;
    }
  };
  try {
    const signer = loadInstanceArtifactSigner();
    return signer instanceof Promise ? signer.then(signWith) : signWith(signer);
  } catch {
    return null;
  }
}

