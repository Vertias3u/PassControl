import { acceptSignature } from "@/lib/crypto/registry";
import { activeSignatureBudget } from "@/lib/crypto/pq";
import { recordAdminAction } from "@/lib/audit";
import { decodeCanonical, parsePassportId, parsePassId, ROOT_ALG } from "@/cli/pq-core.mjs";
import { delegationPassHints } from "@/cli/delegation.mjs";
import { authenticatePass, readActiveBoardingPass } from "@/lib/auth/boarding-pass";
import { passPublicKeyCacheKey } from "@/lib/state/pass-revocation";
import { RELEASE_VERSION } from "@/lib/version";
import { createDelegationLedger } from "@/lib/state/holds";
// POST /api/auth/delegated with a worker boarding-pass proof and its signed chain.
import { readBoundedBody } from "@/lib/http/bounded-body";
import { clientIp } from "@/lib/http/client-ip";
import { waitUntil } from "@vercel/functions";
import { NextResponse } from "next/server";
import { decodeAgentWireBase64 } from "@/cli/ed25519-verification.mjs";
import { bytesToUtf8 } from "@/lib/encoding";
import { claimNonce, redis, touchLastSeen } from "@/lib/state/redis";
import { proofNoncePurpose, wrongProofPurpose } from "@/lib/auth/proof-purpose";
import { serviceClient } from "@/lib/supabase";
import { mintDelegatedVisa, scopeIsMintable, type ScopeEntry } from "@/lib/auth/visa";
import { findAuthenticatablePassport } from "@/lib/auth/passport";
import { rateLimit } from "@/lib/ratelimit";
import { captureError, captureSecurityEvent, logFailOpen } from "@/lib/observability";
import { AUTH_HMAC_LABELS, authHmacKey } from "@/lib/crypto/derived-auth-hmac";
import { passportSourceFingerprint } from "@/lib/passport-source-observation";
import { instanceIssuer } from "@/lib/crypto/instanceKey";
import { DELEGATION_MAX_DEPTH, delegationRootHint, verifyDelegationChain } from "@/lib/delegation/chain";
import { delegationRecordRevokes, readDelegationRecord, recordFirstExchanges } from "@/lib/delegation/store";

const ROUTE = "api.auth.delegated";
// The challenge route's window and nonce lifetime, deliberately the same.
const SKEW_MS = 90_000;
const NONCE_TTL_S = 180;
const EXCHANGE_LIMIT = 20;
const EXCHANGE_WINDOW_S = 60;

let rateLimitHmacKey: Promise<CryptoKey> | null = null;

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

function securityFail(status: number, error: string, detail: { agentId?: string; reason?: string } = {}) {
  waitUntil(
    captureSecurityEvent(`delegated.${detail.reason ?? error}`, {
      route: ROUTE,
      method: "POST",
      status,
      code: error,
      agentId: detail.agentId,
    })
  );
  return fail(status, error);
}

export async function POST(req: Request) {
  try {
    return await handlePost(req);
  } catch (error) {
    waitUntil(captureError(error, { route: ROUTE, method: "POST", status: 500, code: "internal_error" }));
    return fail(500, "internal_error");
  }
}

async function handlePost(req: Request) {
  const maxBodyBytes = activeSignatureBudget("delegatedBody")!;
  const maxLinkChars = activeSignatureBudget("delegationLink")!;
  // 1. Bounded JSON before anything is parsed or verified.
  if (!(req.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
    return fail(415, "unsupported_media_type");
  }
  if (Number(req.headers.get("content-length") ?? 0) > maxBodyBytes) return fail(413, "payload_too_large");
  let body: { payload?: unknown; signature?: unknown; chain?: unknown };
  try {
    const bounded = await readBoundedBody(req, maxBodyBytes);
    if (!bounded.ok) return fail(413, "payload_too_large");
    body = JSON.parse(bounded.text);
  } catch {
    return fail(400, "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      typeof body.payload !== "string" || typeof body.signature !== "string" ||
      !body.payload || !body.signature) return fail(400, "missing_fields");
  const chain = body.chain;
  if (
    !Array.isArray(chain) ||
    chain.length < 1 ||
    chain.length > DELEGATION_MAX_DEPTH ||
    !chain.every((c) => typeof c === "string" && c.length <= maxLinkChars)
  ) {
    return fail(400, "invalid_delegation");
  }

  let payload: { passport_id?: unknown; pass_id?: unknown; ts?: unknown; nonce?: unknown; purpose?: unknown };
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
  if (wrongProofPurpose(payload as Record<string, unknown>, "delegated")) {
    return securityFail(401, "wrong_purpose");
  }
  const workerKey = payload.passport_id;

  // 2. Clock before any signature or database work.
  if (Math.abs(Date.now() - payload.ts) > SKEW_MS) return securityFail(401, "stale_timestamp");

  // Classify legacy passports by their wire format. Retirement needs no point validation.
  const pq = workerKey.startsWith("slh1.");
  if (pq ? !parsePassportId(workerKey) : !decodeCanonical(workerKey, 32)) {
    return securityFail(400, "bad_passport_id");
  }
  const rootExchange = payload.pass_id === undefined;
  const refusal = acceptSignature({
    artifact: "delegated_login",
    alg: pq ? (rootExchange ? ROOT_ALG : "ML-DSA-44") : "EdDSA",
  });
  if (refusal === "passport_algorithm_retired") return NextResponse.json({
    error: "passport_algorithm_retired",
    message: `Ed25519 delegations are retired. Upgrade to PassControl CLI ${RELEASE_VERSION} or later and use boarding passes.`,
  }, { status: 426 });

  // Throttle eligible exchanges before signature verification or state reads.
  const ip = clientIp(req);
  let fingerprint: string | null = null;
  try {
    rateLimitHmacKey ??= authHmacKey(AUTH_HMAC_LABELS.challengeRateLimit);
    fingerprint = await passportSourceFingerprint("delegated-rate-limit", ip, await rateLimitHmacKey);
  } catch {
    logFailOpen("ratelimit");
  }
  const rl = fingerprint
    ? await rateLimit(`delegated:${fingerprint}`, EXCHANGE_LIMIT, EXCHANGE_WINDOW_S)
    : { success: true, remaining: EXCHANGE_LIMIT };
  if (!rl.success) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": String(EXCHANGE_WINDOW_S) } });
  }

  if (refusal) return securityFail(403, refusal);
  const rootId = delegationRootHint(chain);
  if (!rootId?.startsWith("slh1.") || !parsePassportId(rootId)) return securityFail(401, "invalid_delegation", { reason: "root" });
  if (rootExchange && payload.purpose !== "delegated") return securityFail(401, "wrong_purpose");
  if (!rootExchange && (typeof payload.pass_id !== "string" || !parsePassId(payload.pass_id))) return securityFail(401, "pass_unknown");

  // 3. Verify that the worker holds the key it presents.
  const workerPid = rootExchange ? null : payload.pass_id as string;
  const db = serviceClient();
  const worker = await findAuthenticatablePassport(db, workerKey, "id,user_id,status");
  if (!worker.ok) return securityFail(worker.status, worker.code);
  const workerProof = await authenticatePass(db, worker.agent, workerKey, workerPid, payloadBytes, body.signature, "delegated_login");
  if (!workerProof.ok) return securityFail(workerProof.code === "authentication_unavailable" ? 503 : 401, workerProof.code);
  const workerDeadline = Math.min(workerProof.exp, passportDeadline(worker));

  // 4. Only the verified worker may spend this nonce, in this proof namespace.
  // SET NX chooses one winner before any chain lookup or exchange writes.
  if (!(await claimNonce({ purpose: proofNoncePurpose(payload as Record<string, unknown>, "delegated"), principal: workerKey, nonce: payload.nonce }, NONCE_TTL_S))) {
    return securityFail(401, "replay_detected");
  }

  // 5. This instance's issuer is every link's audience. Without one, no chain can be
  // checked, so delegation is simply unavailable here.
  const audience = instanceIssuer();
  if (!audience) return fail(503, "delegation_unavailable");

  // 6. The agent, by link 1's issuer, through the challenge's own lookup: status,
  // expiry and the rotated-key grace window. A link signed by a retired key dies when
  // that key's grace closes. Only a passport agent can be found this way, so a Direct
  // Agent Key agent cannot delegate.
  const found = await findAuthenticatablePassport(
    db,
    rootId,
    "id, user_id, status, allowed_scopes, budget_tokens, budget_cents, spent_tokens, spent_microcents"
  );
  if (!found.ok) {
    if (found.code === "lookup_failed") return fail(500, "lookup_failed");
    return securityFail(found.status, found.code, { agentId: found.agentId });
  }
  const agent = found.agent;

  // 7. The chain, against the agent as it stands NOW. Checking it against the current
  // scope is what makes the visa's scope the leaf's ∩ the agent's: every link may only
  // narrow, so the leaf is inside the current scope or the chain is refused.
  const currentScope = Array.isArray(agent.allowed_scopes) ? (agent.allowed_scopes as ScopeEntry[]) : [];
  const passes = new Map<string, { certificate: string; revokedAt: null }>();
  let signingDeadline = passportDeadline(found);
  const signingPasses = new Map<string, { nbf: number; exp: number }>();
  if (!rootExchange) {
    const hints = delegationPassHints(chain);
    if (!hints) return securityFail(401, "invalid_delegation", { reason: "mixed_or_malformed_chain" });
    for (const { iss, pid } of hints) {
      const signer = iss === rootId ? found : await findAuthenticatablePassport(db, iss, "id,user_id,status");
      if (!signer.ok) return securityFail(signer.status, signer.code);
      const pass = await readActiveBoardingPass(db, signer.agent, iss, pid, true);
      if (!pass.ok) {
        if (pass.code === "pass_revoked") return securityFail(403, "delegation_revoked");
        if (pass.code === "authentication_unavailable") return fail(503, "delegation_state_unavailable");
        return securityFail(401, "invalid_delegation", { reason: pass.code });
      }
      if (!pass.certificate) return fail(503, "delegation_state_unavailable");
      signingDeadline = Math.min(signingDeadline, passportDeadline(signer), pass.exp);
      passes.set(pid, { certificate: pass.certificate, revokedAt: null });
      signingPasses.set(pid, pass);
    }
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const rootDeadline = passportDeadline(found);
  const verdict = verifyDelegationChain({
    chain,
    root: {
      passportId: rootId,
      scope: currentScope,
      expiresAtSeconds: Number.isFinite(rootDeadline) ? rootDeadline : null,
    },
    audience,
    nowSeconds,
    passes,
  });
  if (!verdict.ok) return securityFail(401, "invalid_delegation", { agentId: agent.id, reason: verdict.reason });
  if (rootExchange) {
    for (const link of verdict.links) {
      const signer = link.iss === rootId ? found : await findAuthenticatablePassport(db, link.iss, "id,user_id,status");
      if (!signer.ok) return securityFail(signer.status, signer.code);
      signingDeadline = Math.min(signingDeadline, passportDeadline(signer));
    }
  }
  if (!rootExchange && verdict.links.some(link => {
    const pass = signingPasses.get(link.pid!);
    return !pass || link.iat < pass.nbf || link.exp > pass.exp;
  })) return securityFail(401, "invalid_delegation", { reason: "pass_window" });
  if (verdict.leaf.sub !== workerKey) return securityFail(401, "invalid_delegation", { agentId: agent.id, reason: "leaf_key" });
  // Review #3: a leaf narrowed from a malformed agent scope verifies here, but its visa
  // would fail verifyVisa on every call. Refused before anything is recorded.
  if (!scopeIsMintable(verdict.leaf.scope)) {
    waitUntil(captureError(new Error("agent scope fails validation at mint"), { route: ROUTE, method: "POST", status: 409, code: "agent_scope_invalid", agentId: agent.id }));
    return fail(409, "agent_scope_invalid");
  }

  // 8. Revocation, from the record (P2.3: fails closed).
  const links = verdict.links;
  try {
    const record = await readDelegationRecord(db, agent.id, links.map((l) => l.jti));
    if (delegationRecordRevokes(record, links)) return securityFail(403, "delegation_revoked", { agentId: agent.id });
  } catch {
    waitUntil(captureError(new Error("delegation record unreadable"), { route: ROUTE, method: "POST", status: 503, code: "delegation_state_unavailable", agentId: agent.id }));
    return fail(503, "delegation_state_unavailable");
  }

  const deadline = Math.min(workerDeadline, signingDeadline, verdict.leaf.exp);
  if (deadline <= nowSeconds) return securityFail(401, "pass_expired");
  // 9. First exchange of each link, then its ledger, ONLY for the rows this call
  // created. A failure in between leaves a recorded link with no ledger, which the
  // proxy refuses until the link expires: closed, never a ledger reset to zero.
  try {
    const created = await recordFirstExchanges(
      db,
      links.map((l, i) => ({
        userId: agent.user_id as string,
        agentId: agent.id,
        jti: l.jti,
        depth: l.dep,
        parentJti: i === 0 ? null : links[i - 1]!.jti,
        workerKey: l.sub,
        capMicrocents: l.cap,
        scope: l.scope,
        iat: l.iat,
        exp: l.exp,
      }))
    );
    for (const l of links) {
      if (created.includes(l.jti)) await createDelegationLedger(agent.id, l.jti, l.exp);
    }
  } catch {
    waitUntil(captureError(new Error("delegation exchange record failed"), { route: ROUTE, method: "POST", status: 503, code: "delegation_state_unavailable", agentId: agent.id }));
    return fail(503, "delegation_state_unavailable");
  }

  // 10. The visa: the leaf's scope only, the parent's budgets (they still apply to the
  // whole tree), every link's cap, never outliving the leaf.
  const mintAt = Math.floor(Date.now() / 1000);
  if (deadline <= mintAt) return securityFail(401, "pass_expired");
  const jti = crypto.randomUUID();
  const { token, expSeconds } = await mintDelegatedVisa({
    pid: workerPid,
    expiresAt: deadline,
    nowSeconds: mintAt,
    passportId: rootId,
    agentId: agent.id,
    userId: agent.user_id as string,
    jti,
    scope: verdict.leaf.scope,
    budgetTokens: agent.budget_tokens == null ? null : Number(agent.budget_tokens),
    budgetCents: agent.budget_cents == null ? null : Number(agent.budget_cents),
    spentTokens: Number(agent.spent_tokens ?? 0),
    spentMicrocents: Number(agent.spent_microcents ?? 0),
    actor: workerKey,
    delegationJti: verdict.leaf.jti,
    depth: verdict.leaf.dep,
    chainHash: verdict.chainHash,
    links: links.map((l, i) => ({
      ...(i > 0 ? { sub: l.iss } : {}),
      pid: l.pid ?? null, dlg: l.jti, cap: l.cap, iat: l.iat, exp: l.exp,
    })),
  });
  try {
    if (workerPid && workerProof.pub) await redis().set(passPublicKeyCacheKey(workerPid), workerProof.pub, { exat: workerProof.exp });
  } catch {
    logFailOpen("pass_key_cache_write");
  }
  if (rootExchange) await recordAdminAction({
    userId: agent.user_id as string, action: "agent.pass_login", targetType: "agent", targetId: agent.id,
    metadata: { pid: null, root: true, passport_id: workerKey, jti },
  });
  waitUntil(Promise.resolve(touchLastSeen(agent.id)).catch(() => undefined));

  return NextResponse.json({
    visa: token,
    token_type: "Bearer",
    expires_in: expSeconds,
    jti,
    delegation: { jti: verdict.leaf.jti, cap_microcents: verdict.leaf.cap, expires_at: verdict.leaf.exp },
  });
}


function passportDeadline(found: Extract<Awaited<ReturnType<typeof findAuthenticatablePassport>>, { ok: true }>): number {
  const expiry = Date.parse(String(found.agent.expires_at ?? ""));
  const grace = found.usedRetiredKey ? Date.parse(String(found.agent.previous_valid_until ?? "")) : Infinity;
  return Math.floor(Math.min(Number.isFinite(expiry) ? expiry : Infinity, grace) / 1000);
}
