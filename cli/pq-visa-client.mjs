import { sha256 } from "@noble/hashes/sha256";
import { INSTANCE_ALG, b64url, sign } from "./pq-core.mjs";
import { createPassManager } from "./pass-manager.mjs";
import { formatChallengeError, formatPassChallengeRefusal, isPassRefusal } from "./challenge-errors.mjs";

const encoder = new TextEncoder();
const encode = (value) => encoder.encode(JSON.stringify(value));

export function createVisaChallengeProof({
  passportId, pass, ts = Date.now(), nonce = globalThis.crypto.randomUUID(), purpose = "challenge", keyStorage,
}) {
  const bytes = encode({
    passport_id: passportId, pass_id: pass.pid, ts, nonce, purpose,
    ...(keyStorage ? { key_storage: keyStorage } : {}),
  });
  return { payload: b64url(bytes), signature: b64url(sign(INSTANCE_ALG, pass.key, bytes)) };
}

export function createVisaSenderProof({
  pass, visa, method, url, now = Date.now(), nonce = globalThis.crypto.randomUUID(),
}) {
  const target = new URL(url);
  const bytes = encode({
    htm: String(method ?? "GET").toUpperCase(),
    htu: `${target.origin}${target.pathname}`,
    iat: Math.floor(now / 1000),
    jti: nonce,
    vh: b64url(sha256(encoder.encode(visa))),
  });
  return `${b64url(bytes)}.${b64url(sign(INSTANCE_ALG, pass.key, bytes))}`;
}

export function createPqVisaClient({
  origin, passportId, passportSecret, keyStorage, fetch, passStore,
  now = () => Date.now(),
  randomUUID = () => globalThis.crypto.randomUUID(),
  refreshSkewSeconds = 30,
  missingVisaMessage = "Challenge returned no visa.",
}) {
  const passes = createPassManager({ origin, passportId, passportSecret, fetch, now, store: passStore });
  const skewMs = Math.max(0, refreshSkewSeconds * 1000);
  const proofKeys = new Map();
  let cached = null;
  let inflight = null;
  let delegationChain = null;

  async function challenge(pass) {
    const ts = now();
    let response;
    try {
      const endpoint = delegationChain ? "delegated" : "challenge";
      response = await fetch(`${origin}/api/auth/${endpoint}`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...createVisaChallengeProof({ passportId, pass, ts, nonce: randomUUID(), purpose: endpoint, keyStorage }),
          ...(delegationChain ? { chain: delegationChain } : {}),
        }),
      });
    } catch {
      throw Object.assign(new Error("Could not exchange the boarding pass for a work visa."), { status: 503 });
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const { status } = response;
      const code = data?.error;
      const guidance = formatPassChallengeRefusal(status, code);
      const suspended = status === 403 && code === "blocked_suspended";
      const path = suspended && /^\/dashboard\/agents\/[A-Za-z0-9-]+$/.test(data.recovery_path ?? "")
        ? data.recovery_path : "/dashboard#fleet";
      const described = status === 403 && code === "agent_not_active" || status === 409 && code === "agent_scope_invalid";
      const message = suspended ? `Agent suspended. See or resume it in Control Tower: ${origin}${path}`
        : guidance ?? formatChallengeError(status, described ? code : "");
      throw Object.assign(new Error(message.trim()), {
        status, ...(isPassRefusal(status, code) || suspended ? { code } : {}),
      });
    }
    if (typeof data?.visa !== "string" || !data.visa) throw new Error(missingVisaMessage);
    return {
      token: data.visa,
      expiresAt: Math.min(pass.exp * 1000, ts + (data.expires_in ?? 300) * 1000),
      pass,
    };
  }

  async function getVisa(retryPass = true) {
    const at = now();
    for (const [token, entry] of proofKeys) {
      if (entry.expiresAt <= at) proofKeys.delete(token);
    }
    if (cached && at < cached.expiresAt - skewMs) return cached.token;
    inflight ??= passes.withPass(challenge, retryPass).then((entry) => {
      cached = entry;
      proofKeys.set(entry.token, entry);
      return entry.token;
    }).finally(() => { inflight = null; });
    return inflight;
  }

  function invalidate() {
    cached = null;
  }

  function createProof(visa, method, url) {
    const target = new URL(url);
    if (target.origin !== origin || target.username || target.password) {
      throw new Error("A boarding pass can only prove requests to its gateway.");
    }
    const entry = proofKeys.get(visa);
    if (!entry || entry.expiresAt <= now()) throw new Error("No active boarding pass for this work visa.");
    return createVisaSenderProof({ pass: entry.pass, visa, method, url: target, now: now(), nonce: randomUUID() });
  }

  function rejectVisa(visa, rejectedPass) {
    const pass = proofKeys.get(visa)?.pass;
    if (pass && rejectedPass) passes.rejectPass(pass);
    if (cached?.token === visa || (pass && rejectedPass && cached?.pass.pid === pass.pid)) invalidate();
  }

  async function refusalCode(response) {
    if (response.status !== 401) return null;
    const code = (await response.clone().json().catch(() => null))?.error;
    return isPassRefusal(response.status, code) ? code : null;
  }

  async function fetchWithVisa(request, { retry = true } = {}) {
    const visa = await getVisa();
    const response = await request(visa);
    if (response.status !== 401) return response;
    const refusal = await refusalCode(response);
    rejectVisa(visa, !!refusal);
    if (!retry) {
      if (refusal) {
        void response.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`The gateway refused the boarding pass (${refusal}).`), { status: 401, code: refusal });
      }
      return response;
    }
    void response.body?.cancel().catch(() => {});

    const replacement = await getVisa(!refusal);
    const retried = await request(replacement);
    const secondRefusal = await refusalCode(retried);
    if (secondRefusal) {
      rejectVisa(replacement, true);
      void retried.body?.cancel().catch(() => {});
      throw Object.assign(new Error(formatPassChallengeRefusal(401, secondRefusal)), { status: 401, code: secondRefusal });
    }
    return retried;
  }

  function setDelegation(chain) {
    delegationChain = [...chain];
  }

  return { getVisa, invalidate, fetchWithVisa, createProof, setDelegation, withPass: passes.withPass };
}
