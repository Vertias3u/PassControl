import { recordAdminAction } from "@/lib/audit";
import { acceptSignature } from "@/lib/crypto/registry";
import { activeSignatureBudget } from "@/lib/crypto/pq";
import { PUBLIC_API_META } from "@/lib/public-api";
// Agent-to-agent authentication — an agent proving who it is to someone who is
// not this gateway.
//
// POST /api/auth/agent-token
// body: { payload: base64url(JSON{passport_id, pid, ts, nonce, aud, ttl?, purpose?: "agent-token"}), signature }
//
// ── Why this is not the visa ────────────────────────────────────────────────
//
// A work-visa is useless here for two independent reasons. It is HS256 over
// VISA_SECRET, so the only party who can verify one is a party who can also
// FORGE one; and its `aud` names only this instance's proxy (`<issuer>/llm-proxy`, or
// "llm-proxy" where no issuer is configured), its only intended audience. This mints an instance-signed token instead, signed by
// the deployment's instance key, verifiable OFFLINE by anyone holding the JWKS
// at /.well-known/jwks.json — no callback here, no shared secret, no account.
//
// ── Why a separate endpoint ─────────────────────────────────────────────────
//
// /api/auth/challenge's response shape is pinned by the SDK, the CLI, the
// examples and the tests; it is the drop-in contract and is not worth
// overloading. Both routes verify the signature before burning a single-use,
// purpose-scoped nonce, so an agent wanting both artifacts signs twice over
// two proofs regardless — there is no round trip to save by merging them.

import { readBoundedBody } from "@/lib/http/bounded-body";
import { clientIp } from "@/lib/http/client-ip";
import { waitUntil } from "@vercel/functions";
import { NextResponse } from "next/server";

import { decodeAgentWireBase64 } from "@/cli/ed25519-verification.mjs";
import { bytesToUtf8 } from "@/lib/encoding";
import { wrongProofPurpose } from "@/lib/auth/proof-purpose";
import { parsePassportId, parsePassId, ROOT_ALG } from "@/cli/pq-core.mjs";
import { authenticatePass } from "@/lib/auth/boarding-pass";
import { RELEASE_VERSION } from "@/lib/version";
import { claimNonce, isSuspended, touchLastSeen } from "@/lib/state/redis";
import { isBlocked, readKillState } from "@/lib/state/killswitch";
import { serviceClient } from "@/lib/supabase";
import { instanceIssuer } from "@/lib/crypto/instanceKey";
import { loadInstanceArtifactSigner, signInstanceArtifact } from "@/lib/crypto/instance-artifact-signer";
import { AGENT_TOKEN_TYP, AGENT_TOKEN_VER, PQ_AGENT_TOKEN_VER } from "@/lib/crypto/jws";
import { readCurrentOwner } from "@/lib/owner/current";
import { findAuthenticatablePassport } from "@/lib/auth/passport";
import { rateLimit } from "@/lib/ratelimit";
import { captureError, captureSecurityEvent } from "@/lib/observability";

const SKEW_MS = 90_000;
const NONCE_TTL_S = 180;
const TOKEN_LIMIT = 20;
const TOKEN_WINDOW_S = 60;

/** Short by default. With offline verification, TTL is the primary revocation. */
const DEFAULT_TTL_S = 300;
const MIN_TTL_S = 60;
const MAX_TTL_S = 900;

const AUD_MAX = 256;
const AUD_RE = /^[A-Za-z0-9:/._-]+$/;

interface AgentTokenPayload {
  passport_id: string;
  pid?: unknown;
  ts: number;
  nonce: string;
  aud: string;
  ttl?: number;
}

function fail(status: number, error: string) {
  return NextResponse.json({ error, ...PUBLIC_API_META }, { status });
}

function securityFail(status: number, error: string, context: { agentId?: string } = {}) {
  waitUntil(
    captureSecurityEvent(`agent_token.${error}`, {
      route: "api.auth.agent_token",
      method: "POST",
      status,
      code: error,
      agentId: context.agentId,
    })
  );
  return fail(status, error);
}

export async function POST(req: Request) {
  try {
    return await handlePost(req);
  } catch (error) {
    waitUntil(
      captureError(error, {
        route: "api.auth.agent_token",
        method: "POST",
        status: 500,
        code: "internal_error",
      })
    );
    return fail(500, "internal_error");
  }
}

async function handlePost(req: Request) {
  const maxBodyBytes = activeSignatureBudget("agentTokenBody")!;
  // The challenge route's proof ordering: IP limit → content-type →
  // body cap → parse → skew → signing config → agent → signature → nonce → stops → mint.
  const ip = clientIp(req);
  const rl = await rateLimit(`agent-token:${ip}`, TOKEN_LIMIT, TOKEN_WINDOW_S);
  if (!rl.success) {
    return NextResponse.json(
      { error: "rate_limited", ...PUBLIC_API_META },
      { status: 429, headers: { "retry-after": String(TOKEN_WINDOW_S) } }
    );
  }

  if (!(req.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
    return fail(415, "unsupported_media_type");
  }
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

  let payload: AgentTokenPayload;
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
  // A proof made for another passport door is refused (cloud review CP5).
  if (wrongProofPurpose(payload as unknown as Record<string, unknown>, "agent-token")) {
    return securityFail(401, "wrong_purpose");
  }

  // The audience lives INSIDE the signed payload. This is the security-critical
  // shape: the agent cryptographically authorises which audience it is minting
  // for. An `aud` passed as a sibling of the signature could be swapped in
  // transit, turning a token meant for one counterparty into one for another.
  //
  // It is deliberately NOT checked against any allowlist. The gateway has no
  // business knowing, or approving, who an agent talks to.
  if (typeof payload.aud !== "string" || !payload.aud || payload.aud.length > AUD_MAX) {
    return fail(400, "invalid_audience");
  }
  if (!AUD_RE.test(payload.aud)) return fail(400, "invalid_audience");

  if (Math.abs(Date.now() - payload.ts) > SKEW_MS) return securityFail(401, "stale_timestamp");

  const passport = parsePassportId(payload.passport_id);
  if (!passport) return securityFail(400, "bad_passport_id");
  if ("pass_id" in payload) return fail(400, "invalid_payload");
  const refusal = acceptSignature({
    artifact: "passport_login",
    alg: passport.alg === "Ed25519" ? "EdDSA" : payload.pid === undefined ? ROOT_ALG : "ML-DSA-44",
  });
  if (refusal === "passport_algorithm_retired") {
    return NextResponse.json({
      error: "passport_algorithm_retired",
      message: `Ed25519 passports are retired. Upgrade to PassControl CLI ${RELEASE_VERSION} or later and use a boarding pass.`,
      ...PUBLIC_API_META,
    }, { status: 426 });
  }
  if (refusal) return securityFail(403, refusal);
  if (payload.pid !== undefined && (typeof payload.pid !== "string" || !parsePassId(payload.pid))) {
    return securityFail(401, "pass_unknown");
  }
  const pid = typeof payload.pid === "string" ? payload.pid : null;

  // Local signing configuration keeps its precedence over the agent lookup
  // and signature check. The IP throttle still applies on this refusal path.
  const signer = await loadInstanceArtifactSigner();
  const issuer = instanceIssuer();
  if (!signer || !issuer) return fail(501, "signing_not_configured");

  // Status, expiry and the retired-key deadline, through the SAME helper the
  // work-visa route uses. This door matters at least as much for expiry: a visa
  // is spent against this gateway and lasts minutes, while the token minted
  // below asserts identity to a third party who verifies it offline against the
  // JWKS. A passport its owner has retired must not be able to keep making
  // assertions about itself out in the world.
  const db = serviceClient();
  const found = await findAuthenticatablePassport(db, payload.passport_id, "id, user_id, status");
  if (!found.ok) {
    if (found.code === "lookup_failed") return fail(500, "lookup_failed");
    return securityFail(found.status, found.code, { agentId: found.agentId });
  }
  const agent = found.agent;

  const proof = await authenticatePass(db, agent, payload.passport_id, pid, payloadBytes, body.signature);
  if (!proof.ok) return securityFail(proof.code === "authentication_unavailable" ? 503 : 401, proof.code, { agentId: agent.id });

  // Only a verified proof spends this passport's nonce. The status/expiry
  // gates remain before verification, and kill/suspend remain after it.
  if (!(await claimNonce({ purpose: "agent-token", principal: payload.passport_id, nonce: payload.nonce }, NONCE_TTL_S))) {
    return securityFail(401, "replay_detected");
  }

  // The kill switch, at minting time (cloud review 2026-11-03, CP1). The proxy
  // enforces it on every visa call, but this token never comes back through the
  // proxy: a third party verifies it offline for up to MAX_TTL_S. Same reads, same
  // fail posture (KILL_SWITCH_FAIL_CLOSED) and the same single opaque code as the
  // proxy. After the signature, so only the key holder learns it was stopped.
  const [kill, suspended] = await Promise.all([
    readKillState(agent.user_id as string),
    isSuspended(agent.id),
  ]);
  if (isBlocked(kill, agent.id) || suspended) {
    return securityFail(403, "blocked_suspended", { agentId: agent.id });
  }

  if (payload.ttl != null && typeof payload.ttl !== "number" && typeof payload.ttl !== "string") {
    return fail(400, "invalid_payload");
  }
  const now = Math.floor(Date.now() / 1000);
  const deadline = Math.min(
    proof.exp,
    agent.expires_at == null ? Infinity : Math.floor(Date.parse(agent.expires_at) / 1000),
    found.usedRetiredKey ? Math.floor(Date.parse(agent.previous_valid_until!) / 1000) : Infinity,
  );
  const ttl = Math.min(clampTtl(payload.ttl), deadline - now);
  if (ttl <= 0) return securityFail(401, "passport_expired", { agentId: agent.id });
  const jti = crypto.randomUUID();

  // Deliberately absent: uid, scope, budgets. Those are facts about this agent's
  // relationship with THIS proxy, and are nobody else's business. The token says
  // one thing: this agent, from this issuer, to this audience, right now, owned
  // by this party.
  let mandate: { id: string; hash: string } | undefined;
  const claims = {
    ...PUBLIC_API_META,
    iss: issuer,
    sub: payload.passport_id,
    aud: payload.aud,
    jti,
    iat: now,
    exp: now + ttl,
    agid: agent.id,
    own: await readCurrentOwner(db, agent.user_id as string),
    ver: signer.alg === "EdDSA" ? AGENT_TOKEN_VER : PQ_AGENT_TOKEN_VER,
    ...(signer.alg === "EdDSA" ? {} : { pid }),
    ...(mandate ? { mnd: mandate } : {}),
  };
  let token: string;
  try {
    token = signInstanceArtifact(signer, AGENT_TOKEN_TYP, claims);
  } catch {
    return fail(501, "signing_not_configured");
  }

  if (pid === null) await recordAdminAction({
    userId: agent.user_id as string, action: "agent.pass_login", targetType: "agent", targetId: agent.id,
    metadata: { pid, root: true, passport_id: payload.passport_id, jti },
  });
  waitUntil(Promise.resolve(touchLastSeen(agent.id)).catch(() => undefined));

  return NextResponse.json({
    ...PUBLIC_API_META,
    token,
    token_type: "Bearer",
    expires_in: ttl,
    jti,
    kid: signer.kid,
  });
}

function clampTtl(value: unknown): number {
  const raw = Number(value ?? DEFAULT_TTL_S);
  if (!Number.isFinite(raw)) return DEFAULT_TTL_S;
  return Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, Math.floor(raw)));
}
