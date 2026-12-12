import { acceptSignature } from "@/lib/crypto/registry";
import { authenticatePass } from "@/lib/auth/boarding-pass";
// Flow B — exchange a challenge signed by a registered boarding pass for a work visa.
//
// POST /api/auth/challenge
// body: { payload: base64url(JSON{passport_id, pass_id, ts, nonce, purpose?: "challenge"}), signature: base64url }

import { readBoundedBody } from "@/lib/http/bounded-body";
import { clientIp } from "@/lib/http/client-ip";
import { waitUntil } from "@vercel/functions";
import { NextResponse } from "next/server";
import { decodeAgentWireBase64 } from "@/cli/ed25519-verification.mjs";
import { bytesToUtf8 } from "@/lib/encoding";
import { activeSignatureBudget, ROOT_ALG, parsePassId, parsePassportId } from "@/lib/crypto/pq";
import { passPublicKeyCacheKey } from "@/lib/state/pass-revocation";
import { proofNoncePurpose, wrongProofPurpose } from "@/lib/auth/proof-purpose";
import { claimNonce, redis, touchLastSeen } from "@/lib/state/redis";
import { serviceClient } from "@/lib/supabase";
import { mintVisa, scopeIsMintable, type ScopeEntry } from "@/lib/auth/visa";
import { missionInForce, readActiveMissionForAgent } from "@/lib/mission/store";
import { recordAdminAction } from "@/lib/audit";
import { findAuthenticatablePassport } from "@/lib/auth/passport";
import { readLiveGrant, unionScopes } from "@/lib/break-glass";
import { rateLimit } from "@/lib/ratelimit";
import { captureError, captureSecurityEvent, logFailOpen } from "@/lib/observability";
import { RELEASE_VERSION } from "@/lib/version";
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
const PASS_ALG = "ML-DSA-44";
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
  pass_id?: string;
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

async function handlePost(req: Request) {
  const maxBodyBytes = activeSignatureBudget("challengeBody")!;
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
  if (Number(req.headers.get("content-length") ?? 0) > maxBodyBytes) {
    return securityFail(413, "payload_too_large");
  }
  let body: { payload?: string; signature?: string };
  try {
    const bounded = await readBoundedBody(req, maxBodyBytes);
    if (!bounded.ok) return securityFail(413, "payload_too_large");
    body = JSON.parse(bounded.text);
  } catch {
    return fail(400, "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      typeof body.payload !== "string" || typeof body.signature !== "string" ||
      !body.payload || !body.signature) return fail(400, "missing_fields");

  // 1. Decode the wire payload and parse its JSON.
  let payload: ChallengePayload;
  const payloadBytes = decodeAgentWireBase64(body.payload);
  if (!payloadBytes) return fail(400, "invalid_payload");
  try {
    payload = JSON.parse(bytesToUtf8(payloadBytes));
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

  const passport = parsePassportId(payload.passport_id);
  if (!passport) return securityFail(400, "bad_passport_id");
  const refusal = acceptSignature({
    artifact: "passport_login",
    alg: passport.alg === "Ed25519" ? "EdDSA" : payload.pass_id === undefined ? ROOT_ALG : PASS_ALG,
  });
  if (refusal === "passport_algorithm_retired") {
    return NextResponse.json({
      error: "passport_algorithm_retired",
      message: `Ed25519 passports are retired. Upgrade to PassControl CLI ${RELEASE_VERSION} or later and run passcontrol login to issue a post-quantum passport.`,
    }, { status: 426 });
  }
  if (refusal) return securityFail(403, refusal);
  if (payload.pass_id !== undefined && !parsePassId(payload.pass_id)) return securityFail(401, "pass_unknown");
  const pid = payload.pass_id ?? null;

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
    "id, user_id, status, allowed_scopes, budget_tokens, budget_cents, spent_tokens, spent_microcents",
    Date.now(),
    { suspensionProof: true, expiryProof: true }
  );
  if (!found.ok) {
    // This is still a refused credential, never a principal allowed to mint.
    // Preserve the generic status response unless fresh key possession is proved.
    if (found.suspendedAgent && (await authenticatePass(db, found.suspendedAgent, payload.passport_id, pid, payloadBytes, body.signature)).ok) {
      if (!(await claimNonce({ purpose: proofNoncePurpose(payload as unknown as Record<string, unknown>, "challenge"), principal: payload.passport_id, nonce: payload.nonce }, NONCE_TTL_S))) {
        return securityFail(401, "replay_detected");
      }
      const agent = found.suspendedAgent;
      // One row per agent per 5 minutes: a suspended agent retrying in a loop must not
      // flood its owner's audit log. The 403 below is still returned on every retry.
      // An unreadable store errs toward recording (the owner learns of the attempt).
      let firstInWindow = true;
      try {
        firstInWindow = (await redis().set(`authrefused:${agent.id}`, "1", { nx: true, ex: 300 })) !== null;
      } catch {
        firstInWindow = true;
      }
      // Await the existing best-effort, failure-reported audit writer. No call
      // row, receipt, budget reservation, visa or provider access is created.
      if (firstInWindow) await recordAdminAction({
        userId: agent.user_id as string,
        action: "agent.authentication_refused",
        targetType: "agent",
        targetId: agent.id,
        metadata: { stage: "authentication", code: "blocked_suspended", route: "/api/auth/challenge", pid, ...(pid === null ? { root: true } : {}) },
      });
      return NextResponse.json({ error: "blocked_suspended", recovery_path: `/dashboard/agents/${agent.id}` }, { status: 403 });
    }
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
      const proof = found.expiredAgent && await authenticatePass(
        db, found.expiredAgent, payload.passport_id, pid, payloadBytes, body.signature,
      );
      return securityFail(found.status, found.code, proof && proof.ok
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

  // The stored pass must match the presented root, including during rotation grace.
  const proof = await authenticatePass(db, agent, payload.passport_id, pid, payloadBytes, body.signature);
  if (!proof.ok) {
    return securityFail(proof.code === "authentication_unavailable" ? 503 : 401, proof.code, { agentId: agent.id });
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const passportDeadline = agent.expires_at != null
    ? Math.floor(Date.parse(agent.expires_at) / 1000)
    : Infinity;
  const passDeadline = Math.min(proof.exp, passportDeadline, found.usedRetiredKey
    ? Math.floor(Date.parse(agent.previous_valid_until!) / 1000)
    : Infinity);
  if (passDeadline <= nowSeconds) {
    return securityFail(401, "pass_expired", { agentId: agent.id });
  }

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
  // Idea 11: an agent on a mission gets a mission visa carrying the mission's
  // CURRENT revision. Fails closed: if the mission cannot be read, minting an ordinary
  // visa would hand a mission-bound agent its standing authority, so nothing is minted.
  const missionRead = await readActiveMissionForAgent(db as never, agent.user_id as string, agent.id);
  if (missionRead.kind === "unavailable" || missionRead.kind === "invalid") {
    return fail(503, "mission_unavailable");
  }
  const mission =
    missionRead.kind === "ok" && missionInForce(missionRead.record, nowSeconds)
      ? { id: missionRead.record.id, hash: missionRead.record.currentHash }
      : undefined;
  const { token, expSeconds } = await mintVisa({
    ...(mission ? { mission } : {}),
    pid,
    expiresAt: passDeadline,
    nowSeconds,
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

  try {
    if (pid && proof.pub && proof.exp > Math.floor(Date.now() / 1000)) {
      await redis().set(passPublicKeyCacheKey(pid), proof.pub, { exat: proof.exp });
    }
  } catch {
    logFailOpen("pass_key_cache_write");
  }
  await recordAdminAction({
    userId: agent.user_id as string,
    action: "agent.pass_login",
    targetType: "agent",
    targetId: agent.id,
    metadata: { pid, passport_id: payload.passport_id, jti, ...(pid === null ? { root: true } : {}) },
  });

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
