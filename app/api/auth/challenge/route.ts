// Flow B — challenge-response: an agent signs a canonical payload with its
// passport private key and receives a short-lived work visa.
//
// POST /api/auth/challenge
// body: { payload: base64url(JSON{passport_id, ts, nonce, purpose?: "challenge"}), signature: base64url }

import { readBoundedBody } from "@/lib/http/bounded-body";
import { clientIp } from "@/lib/http/client-ip";
import { waitUntil } from "@vercel/functions";
import { NextResponse } from "next/server";
import { canonicalBase64urlToBytes, base64urlToBytes, bytesToUtf8 } from "@/lib/encoding";
import { verifySignature, passportIdToPublicKey } from "@/lib/crypto/ed25519";
import { proofNoncePurpose, wrongProofPurpose } from "@/lib/auth/proof-purpose";
import { claimNonce, redis, touchLastSeen } from "@/lib/state/redis";
import { serviceClient } from "@/lib/supabase";
import { mintVisa, scopeIsMintable, type ScopeEntry } from "@/lib/auth/visa";
import { missionInForce, readActiveMissionForAgent } from "@/lib/mission/store";
import { findAuthenticatablePassport } from "@/lib/auth/passport";
import { readLiveGrant, unionScopes } from "@/lib/break-glass";
import { rateLimit } from "@/lib/ratelimit";
import { captureError, captureSecurityEvent, logFailOpen } from "@/lib/observability";
import { PASSPORT_EXPIRY_WARNING_DAYS } from "@/lib/passport-limits";
import {
  AUTH_HMAC_LABELS,
  authHmacKey,
} from "@/lib/crypto/derived-auth-hmac";
import {
  observePassportSource,
  passportSourceFingerprint,
} from "@/lib/passport-source-observation";
import {
  parseKeyStorageDeclaration,
  recordDeclaredKeyStorage,
} from "@/lib/passport-key-storage";

const SKEW_MS = 90_000;
const NONCE_TTL_S = 180;
// The challenge payload (passport_id + ts + nonce + a signature) is tiny; cap the
// body hard so a giant request can't waste CPU/memory before validation.
const MAX_BODY_BYTES = 8 * 1024;
// Per-IP throttle on this unauthenticated endpoint (brute-force / cost-DoS guard).
// Generous for legit agents (visas last 5 min, so a fleet re-mints rarely); tune as needed.
const CHALLENGE_LIMIT = 20;
const CHALLENGE_WINDOW_S = 60;

let rateLimitHmacKey: Promise<CryptoKey> | null = null;
let sourceFingerprintHmacKey: Promise<CryptoKey> | null = null;

function challengeRateLimitHmacKey() {
  rateLimitHmacKey ??= authHmacKey(AUTH_HMAC_LABELS.challengeRateLimit);
  return rateLimitHmacKey;
}

function passportSourceHmacKey() {
  sourceFingerprintHmacKey ??= authHmacKey(AUTH_HMAC_LABELS.passportSourceFingerprint);
  return sourceFingerprintHmacKey;
}

interface ChallengePayload {
  passport_id: string;
  ts: number;
  nonce: string;
  /**
   * Optional, and OPTIONAL FOREVER: the SDK, every older CLI and the examples
   * mint without one. What the agent says about where it keeps its passport
   * private key — a self-report the gateway cannot check at any tier. It rides
   * inside the signed payload rather than beside it so the claim is
   * attributable to the key holder, which is only true if it is recorded after
   * the signature verifies. See lib/passport-key-storage.ts.
   */
  key_storage?: unknown;
}

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

export async function POST(req: Request) {
  try {
    return await handlePost(req);
  } catch (error) {
    waitUntil(
      captureError(error, {
        route: "api.auth.challenge",
        method: "POST",
        status: 500,
        code: "internal_error",
      })
    );
    return fail(500, "internal_error");
  }
}

function securityFail(
  status: number,
  error: string,
  context: {
    agentId?: string;
    expiresAt?: string;
    expiryKind?: "passport" | "retired_key";
  } = {}
) {
  waitUntil(
    captureSecurityEvent(`challenge.${error}`, {
      route: "api.auth.challenge",
      method: "POST",
      status,
      code: error,
      agentId: context.agentId,
    })
  );
  if (error === "passport_expired" && context.agentId && context.expiresAt) {
    const lifecyclePath = `/dashboard/agents/${context.agentId}#agent-lifecycle`;
    if (context.expiryKind === "retired_key") {
      return NextResponse.json(
        {
          error,
          expires_at: context.expiresAt,
          expiry_kind: "retired_key",
          recovery: "deploy_current_passport",
          recovery_path: lifecyclePath,
        },
        { status }
      );
    }
    return NextResponse.json(
      {
        error,
        expires_at: context.expiresAt,
        renewal_path: lifecyclePath,
      },
      { status }
    );
  }
  return fail(status, error);
}

function presentedSignatureStatus(
  encodedSignature: string,
  encodedPayload: string,
  passportId: string
): "valid" | "bad_passport_id" | "bad_signature" {
  const publicKey = passportIdToPublicKey(passportId);
  if (!publicKey) return "bad_passport_id";
  try {
    return verifySignature(
      canonicalBase64urlToBytes(encodedSignature),
      base64urlToBytes(encodedPayload),
      publicKey
    ) ? "valid" : "bad_signature";
  } catch {
    return "bad_signature";
  }
}

async function handlePost(req: Request) {
  // 0. Rate limit by client IP before any work — cheapest possible rejection.
  const ip = clientIp(req);
  // The limiter is Redis-backed too, so its key must not undo the detector's
  // privacy boundary by persisting the raw address. If the keyed hash cannot be
  // produced, preserve the limiter's existing fail-open posture.
  let rateLimitFingerprint: string | null = null;
  try {
    rateLimitFingerprint = await passportSourceFingerprint(
      "challenge-rate-limit",
      ip,
      await challengeRateLimitHmacKey()
    );
  } catch {
    logFailOpen("ratelimit");
  }
  const rl = rateLimitFingerprint
    ? await rateLimit(`challenge:${rateLimitFingerprint}`, CHALLENGE_LIMIT, CHALLENGE_WINDOW_S)
    : { success: true, remaining: CHALLENGE_LIMIT };
  if (!rl.success) {
    waitUntil(
      captureSecurityEvent("challenge.rate_limited", {
        route: "api.auth.challenge",
        method: "POST",
        status: 429,
        code: "rate_limited",
      })
    );
    return NextResponse.json(
      { error: "rate_limited" },
      { status: 429, headers: { "retry-after": String(CHALLENGE_WINDOW_S) } }
    );
  }

  // Require JSON: reject anything that doesn't declare application/json rather
  // than parsing whatever arrives.
  if (!(req.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
    return fail(415, "unsupported_media_type");
  }
  // Enforce a body-size cap (Content-Length, then the actual bytes — a client can
  // lie about Content-Length).
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return securityFail(413, "payload_too_large");
  }
  let body: { payload?: string; signature?: string };
  try {
    const bounded = await readBoundedBody(req, MAX_BODY_BYTES);
    if (!bounded.ok) return securityFail(413, "payload_too_large");
    body = JSON.parse(bounded.text);
  } catch {
    return fail(400, "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      typeof body.payload !== "string" || typeof body.signature !== "string" ||
      !body.payload || !body.signature) return fail(400, "missing_fields");

  // 1. Decode + parse the canonical payload.
  let payload: ChallengePayload;
  try {
    payload = JSON.parse(bytesToUtf8(base64urlToBytes(body.payload)));
  } catch {
    return fail(400, "invalid_payload");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      typeof payload.passport_id !== "string" || typeof payload.nonce !== "string" ||
      !payload.passport_id || !payload.nonce || typeof payload.ts !== "number") {
    return fail(400, "invalid_payload");
  }
  // A proof made for another passport door is refused, before its nonce is spent
  // (cloud review CP5, lib/auth/proof-purpose.ts).
  if (wrongProofPurpose(payload as unknown as Record<string, unknown>, "challenge")) {
    return securityFail(401, "wrong_purpose");
  }

  // 2. Clock-skew window.
  if (Math.abs(Date.now() - payload.ts) > SKEW_MS) return securityFail(401, "stale_timestamp");

  // 3. Look up the agent by passport, and decide whether it may authenticate at
  // all — status, expiry, and (after a rotation) the retired key's deadline.
  // Shared with /api/auth/agent-token so the two doors cannot drift; see
  // lib/auth/passport.ts for why the two columns are matched sequentially and
  // why the stored key is deliberately not selected.
  const db = serviceClient();
  const found = await findAuthenticatablePassport(
    db,
    payload.passport_id,
    "id, user_id, status, allowed_scopes, budget_tokens, budget_cents, spent_tokens, spent_microcents, passport_owned_at, previous_owned"
  );
  if (!found.ok) {
    if (found.code === "lookup_failed") {
      waitUntil(
        captureError(new Error("challenge lookup failed"), {
          route: "api.auth.challenge",
          method: "POST",
          status: 500,
          code: "lookup_failed",
        })
      );
      return fail(500, "lookup_failed");
    }
    if (found.code === "passport_expired") {
      // Expiry remains an authentication refusal at lookup time, but its
      // timestamp and agent-specific recovery URL are private diagnostics. A
      // caller gets those details only after proving possession of the key it
      // presented; a scanner that merely knows a public passport ID gets the
      // stable bare error code.
      const signature = presentedSignatureStatus(
        body.signature,
        body.payload,
        payload.passport_id
      );
      return securityFail(found.status, found.code, signature === "valid"
        ? {
            agentId: found.agentId,
            expiresAt: found.expiresAt,
            expiryKind: found.expiryKind,
          }
        : { agentId: found.agentId });
    }
    return securityFail(found.status, found.code, { agentId: found.agentId });
  }
  const agent = found.agent;

  // 4. Verify the Ed25519 signature over the raw payload bytes.
  //
  // Against the key the CALLER PRESENTED, which is the key the lookup matched
  // on — never against a field of the row. After a rotation both the current
  // and the retired key can match, and deriving from the row would accept the
  // old key forever or reject the new one. The helper cannot return the stored
  // key, so this stays true by construction.
  const signature = presentedSignatureStatus(body.signature, body.payload, payload.passport_id);
  if (signature === "bad_passport_id") return securityFail(400, signature);
  if (signature === "bad_signature") return securityFail(401, signature, { agentId: agent.id });

  // 5. Only a verified signature may spend this passport's nonce. Keep the
  // status/expiry gates above in their existing order. SET NX still chooses one
  // atomic winner, including concurrent valid copies, before minting or writes.
  if (!(await claimNonce({ purpose: proofNoncePurpose(payload as unknown as Record<string, unknown>, "challenge"), principal: payload.passport_id, nonce: payload.nonce }, NONCE_TTL_S))) {
    return securityFail(401, "replay_detected");
  }

  // 6. Mint the visa.
  //
  // The scope snapshot is the agent's stored capability UNION any live
  // break-glass grant. Three things about where this lives:
  //
  //  * It is HERE, not in findAuthenticatablePassport. /api/auth/agent-token
  //    shares that helper and deliberately carries no scope at all — an
  //    elevation must never leak into an identity assertion handed to a third
  //    party, who has no way to know it was temporary.
  //  * A failed read means NO ELEVATION, never an error and never an assumed
  //    one. readLiveGrant returns null on every failure path: an unreachable
  //    grants table must not be an outage for every agent, and a database blip
  //    must not be a privilege escalation.
  //  * It widens SCOPE only. The kill switch, suspend, policy and budget are all
  //    checked later, on a path that does not know this feature exists.
  //
  // Both paths run through unionScopes, including the no-grant one, so the claim
  // has ONE shape regardless of whether an elevation happened to be live. It is
  // an identity on a well-formed distinct-provider scope and cannot change what
  // the visa permits (scopeRuleMatch honours any matching row) — but
  // validateScopes allows `[openai:[a], openai:[b]]`, and a consumer reading one
  // row per provider (buildAlternatives takes models from the first match) would
  // otherwise see a narrower list on the common path than under an elevation.
  //
  // Array.isArray, not `?? []`: allowed_scopes is jsonb with no CHECK that it is
  // an array and the service-role client bypasses RLS. `?? []` catches null and
  // nothing else, so a non-array value used to mint a non-array claim that
  // verifyVisa then rejected on every call — while the grant path threw inside
  // unionScopes and 500'd the challenge. Same guard lib/fleet.ts applies at the
  // grant door.
  const jti = crypto.randomUUID();
  const stored = Array.isArray(agent.allowed_scopes) ? (agent.allowed_scopes as ScopeEntry[]) : [];
  const grant = await readLiveGrant(db, agent.user_id as string, agent.id);
  const scope = unionScopes(stored, grant?.scopes ?? []);
  // Review #3: a scope verifyVisa would refuse is not signed. The fault is the agent's
  // stored row, so the code names it; retrying cannot help, so it is a 409, not a 5xx.
  if (!scopeIsMintable(scope)) {
    waitUntil(
      captureError(new Error("agent scope fails validation at mint"), {
        route: "api.auth.challenge",
        method: "POST",
        status: 409,
        code: "agent_scope_invalid",
        agentId: agent.id,
      })
    );
    return fail(409, "agent_scope_invalid");
  }
  if (grant) {
    // Every mint under an elevation is recorded. A grant is taken once; the
    // visas it produces are what actually reach the provider, and an incident
    // review needs to see how many there were.
    waitUntil(
      captureSecurityEvent("challenge.break_glass_minted", {
        route: "api.auth.challenge",
        method: "POST",
        status: 200,
        code: "break_glass_minted",
        agentId: agent.id,
      })
    );
  }
  // Idea 11: an agent on a mission gets a mission visa (ver 4) carrying the mission's
  // CURRENT revision. Fails closed: if the mission cannot be read, minting an ordinary
  // visa would hand a mission-bound agent its standing authority, so nothing is minted.
  const missionRead = await readActiveMissionForAgent(db as never, agent.user_id as string, agent.id);
  if (missionRead.kind === "unavailable" || missionRead.kind === "invalid") {
    return fail(503, "mission_unavailable");
  }
  const nowS = Math.floor(Date.now() / 1000);
  const mission =
    missionRead.kind === "ok" && missionInForce(missionRead.record, nowS)
      ? { id: missionRead.record.id, hash: missionRead.record.currentHash }
      : undefined;
  const { token, expSeconds } = await mintVisa({
    ...(mission ? { mission } : {}),
    // The key that actually authenticated, not the agent's current one. During
    // a grace window that may be the retired key, and the audit trail should
    // record which key was used — a retired key still in heavy use is exactly
    // what an operator needs to see to know the rotation has not landed.
    passportId: payload.passport_id,
    agentId: agent.id,
    userId: agent.user_id as string,
    jti,
    scope,
    budgetTokens: agent.budget_tokens == null ? null : Number(agent.budget_tokens),
    budgetCents: agent.budget_cents == null ? null : Number(agent.budget_cents),
    spentTokens: Number(agent.spent_tokens ?? 0),
    spentMicrocents: Number(agent.spent_microcents ?? 0),
  });

  // Ownership follows the key that signed, including a still-valid grace key.
  // The key/status predicates prevent a concurrent rotation or revoke from
  // attributing this signature to a replacement. Already-owned rows do no write.
  const retired = found.usedRetiredKey;
  if (retired ? agent.previous_owned === false : agent.passport_owned_at === null) {
    let ownership = db.from("agents")
      .update(retired ? { previous_owned: true } : { passport_owned_at: new Date().toISOString() })
      .eq("id", agent.id).eq("user_id", agent.user_id).eq("status", "active")
      .eq(retired ? "previous_passport_pubkey" : "passport_pubkey", payload.passport_id);
    ownership = retired ? ownership.eq("previous_owned", false) : ownership.is("passport_owned_at", null);
    const { data: marked, error } = await ownership.select("id").maybeSingle();
    if (error) return fail(500, "ownership_update_failed");
    if (!marked) return fail(409, "passport_changed");
  }

  // Coalesced last-seen (flushed to Postgres by the reconcile cron).
  waitUntil(Promise.resolve(touchLastSeen(agent.id)).catch(() => undefined));

  // Evidence about custody, recorded only now — after step 4 proved the caller
  // holds the key. A passport id is public (`/verify/[passportId]`, the
  // published fleet listing), so a write any earlier would let a stranger who
  // merely knows an agent's id decide what its operator's dashboard reports.
  // Fail-open like the source detector below: a dashboard line is never worth
  // an agent's visa.
  const declaredKeyStorage = parseKeyStorageDeclaration(payload.key_storage);
  if (declaredKeyStorage) {
    try {
      waitUntil(
        recordDeclaredKeyStorage(redis(), agent.id, declaredKeyStorage).catch(() =>
          logFailOpen("passport_key_storage_declaration")
        )
      );
    } catch {
      logFailOpen("passport_key_storage_declaration");
    }
  }

  // Source observation is evidence, not authentication. It runs once per
  // verified mint (never on the proxy hot path), and every failure is
  // deliberately fail-open: losing this Redis signal must not lock an agent
  // out. Only the detector receives the raw source address; it immediately
  // replaces it with a keyed hash and never includes it in a stored signal.
  if (ip !== "unknown") {
    try {
      const observation = observePassportSource(redis(), {
        agentId: agent.id,
        ip,
        country: req.headers.get("x-vercel-ip-country"),
        visaTtlSeconds: expSeconds,
        hashKey: await passportSourceHmacKey(),
      });
      waitUntil(
        observation
          .then((signal) => {
            if (!signal) return;
            return captureSecurityEvent(`challenge.passport_source_${signal.strength}`, {
              route: "api.auth.challenge",
              method: "POST",
              status: 200,
              code: `passport_source_${signal.strength}`,
              agentId: agent.id,
            });
          })
          .catch(() => logFailOpen("passport_source_observation"))
      );
    } catch {
      logFailOpen("passport_source_observation");
    }
  }

  const passportExpiry = (() => {
    if (typeof agent.expires_at !== "string") return null;
    const expiresAt = Date.parse(agent.expires_at);
    const remainingMs = expiresAt - Date.now();
    const warningMs = PASSPORT_EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(expiresAt) || remainingMs <= 0 || remainingMs > warningMs) return null;
    return {
      expires_at: agent.expires_at,
      expires_in_seconds: Math.max(0, Math.ceil(remainingMs / 1000)),
      warning: true,
      renewal_path: `/dashboard/agents/${agent.id}#agent-lifecycle`,
    };
  })();

  return NextResponse.json({
    visa: token,
    token_type: "Bearer",
    expires_in: expSeconds,
    jti,
    ...(passportExpiry ? { passport_expiry: passportExpiry } : {}),
  });
}
