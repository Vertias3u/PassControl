import { sha256 } from "@noble/hashes/sha256";
import {
  ALGS, INSTANCE_ALG, ROOT_ALG, b64url, createPassCertificate, decodeCanonical,
  deriveKeyPair, formatPassportId, parsePassportId, passIdFor, passPop, publicKeyToJwk, verifyPassCertificate,
} from "./pq-core.mjs";
import { PASSPORT_RETIRED_MESSAGE, isPassRefusal } from "./challenge-errors.mjs";

const RENEWAL_SECONDS = 6 * 3600;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function decodePassportRootSeed(secret) {
  const seed = decodeCanonical(
    typeof secret === "string" ? secret.replace(/^pc_slh1_/, "") : null,
    ALGS[ROOT_ALG].seedBytes,
  );
  if (!seed) throw new Error("The post-quantum passport secret must encode a 48-byte root seed.");
  return seed;
}

function statusError(message, status) {
  return Object.assign(new Error(message), { status });
}

export function requirePqPassportId(passportId) {
  const passport = parsePassportId(passportId);
  if (passport?.alg === "Ed25519") {
    throw statusError(PASSPORT_RETIRED_MESSAGE, 426);
  }
  if (passport?.alg !== ROOT_ALG) throw new Error("Expected an slh1. post-quantum passport ID.");
  return passport;
}

export function generatePassport() {
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(ALGS[ROOT_ALG].seedBytes));
  try {
    const root = deriveKeyPair(ROOT_ALG, seed);
    root.secretKey.fill(0);
    return { passportId: formatPassportId(ROOT_ALG, root.publicKey), passportSecret: b64url(seed) };
  } finally {
    seed.fill(0);
  }
}

function matchingRootSeed(passportId, passportSecret) {
  requirePqPassportId(passportId);
  const seed = decodePassportRootSeed(passportSecret);
  try {
    const root = deriveKeyPair(ROOT_ALG, seed);
    root.secretKey.fill(0);
    if (formatPassportId(ROOT_ALG, root.publicKey) !== passportId) {
      throw new Error("The post-quantum passport secret does not match the passport ID.");
    }
    return seed;
  } catch (error) {
    seed.fill(0);
    throw error;
  }
}

export function validatePassportRoot(passportId, passportSecret) {
  matchingRootSeed(passportId, passportSecret).fill(0);
}

export function passCacheKey(origin, passportId) {
  return Array.from(sha256(encoder.encode(`${origin}\0${passportId}`)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readCachedPass({ store, cacheKey, origin, passportId, now, inspectExpired = false }) {
  try {
    const entry = await store?.load(cacheKey);
    if (entry?.v !== 1) return null;
    let verificationTime = now;
    if (inspectExpired && typeof entry.certificate === "string") {
      // Authenticate an expired certificate at the last second of its validity
      // for display. Pass selection always verifies at the actual current time.
      const payload = decodeCanonical(entry.certificate.split(".")[1]);
      const { exp } = JSON.parse(decoder.decode(payload));
      if (Number.isSafeInteger(exp)) verificationTime = Math.min(now, exp - 1);
    }
    const verified = verifyPassCertificate(entry.certificate, { iss: origin, now: verificationTime });
    if (!verified.ok || verified.claims.sub !== passportId || verified.claims.nbf > now) return null;

    const seed = decodeCanonical(entry.seed, ALGS[INSTANCE_ALG].seedBytes);
    if (!seed) return null;
    try {
      const key = deriveKeyPair(INSTANCE_ALG, seed);
      if (b64url(key.publicKey) === verified.claims.key.pub) return { ...verified.claims, key };
      key.secretKey.fill(0);
      return null;
    } finally {
      seed.fill(0);
    }
  } catch {
    // An unreadable or damaged cache is equivalent to an absent cache.
    return null;
  }
}

export async function cachedPassRemaining({ origin, passportId, store, now = Math.floor(Date.now() / 1000) }) {
  const pass = await readCachedPass({
    origin, passportId, store, now, cacheKey: passCacheKey(origin, passportId), inspectExpired: true,
  });
  if (!pass) return null;
  pass.key.secretKey.fill(0);
  return Math.max(0, pass.exp - now);
}

async function registerPass(fetch, origin, certificate, pop) {
  let response;
  try {
    response = await fetch(`${origin}/api/auth/passes`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ certificate, pop }),
    });
  } catch {
    throw statusError("Could not reach the gateway to register a boarding pass.", 503);
  }
  if (response.ok) return;
  const { status } = response;
  const body = await response.json().catch(() => null);
  if (status === 403 && ["passport_not_owned", "passport_not_eligible", "passport_retiring"].includes(body?.error)) {
    throw statusError("The gateway refused boarding pass registration. Check that the passport is owned, active, and current.", status);
  }
  if (status === 409 && body?.error === "pass_limit_reached") {
    throw statusError("The agent has reached its boarding pass limit. Wait or revoke an unused pass.", status);
  }
  if (status === 429) {
    throw statusError("The gateway rate-limited boarding pass registration. Retry shortly.", status);
  }
  throw statusError(`The gateway refused boarding pass registration (HTTP ${status}).`, status);
}

/** Keeps the current pass in memory and optionally persists it through a PassStore. */
export function createPassManager({ origin, passportId, passportSecret, fetch, now, store, deferRootValidation = false }) {
  const rootSeed = deferRootValidation ? null : matchingRootSeed(passportId, passportSecret);
  if (deferRootValidation) requirePqPassportId(passportId);
  const cacheKey = passCacheKey(origin, passportId);
  const seconds = () => Math.floor(now() / 1000);
  let current = null;
  let pending = null;
  const refused = new Map();

  function usable(pass, at) {
    return !!pass && !refused.has(pass.pid) && pass.nbf <= at && pass.exp > at;
  }

  async function create(registrationFetch) {
    const nbf = seconds();
    const exp = nbf + 86400;
    const seed = globalThis.crypto.getRandomValues(new Uint8Array(ALGS[INSTANCE_ALG].seedBytes));
    const key = deriveKeyPair(INSTANCE_ALG, seed);
    try {
      const jwk = publicKeyToJwk(key);
      const signingSeed = rootSeed ?? decodePassportRootSeed(passportSecret);
      let certificate;
      try {
        certificate = createPassCertificate({ rootSeed: signingSeed, iss: origin, key: jwk, nbf, exp, expectedPassportId: passportId });
      } finally {
        if (!rootSeed) signingSeed.fill(0);
      }
      const pid = passIdFor(jwk);
      await registerPass(registrationFetch, origin, certificate, passPop(certificate, key));
      try {
        await store?.save(cacheKey, { v: 1, seed: b64url(seed), certificate });
      } catch {
        // Registration succeeded. This process can keep using the pass in memory.
      }
      return { pid, nbf, exp, key };
    } catch (error) {
      key.secretKey.fill(0);
      throw error;
    } finally {
      seed.fill(0);
    }
  }

  async function select(registrationFetch) {
    const at = seconds();
    for (const [pid, expiry] of refused) {
      if (expiry <= at) refused.delete(pid);
    }
    if (usable(current, at) && current.exp - at >= RENEWAL_SECONDS) return current;

    async function readStore() {
      const disk = await readCachedPass({ store, cacheKey, origin, passportId, now: seconds() });
      if (usable(disk, seconds()) && (!usable(current, seconds()) || disk.exp > current.exp)) current = disk;
      else disk?.key.secretKey.fill(0);
      return usable(current, seconds()) && current.exp - seconds() >= RENEWAL_SECONDS;
    }

    if (await readStore()) return current;
    try {
      if (store?.withRenewalLock) {
        return await store.withRenewalLock(cacheKey, async () => {
          // A different process may have registered since the initial read.
          if (!await readStore()) current = await create(registrationFetch);
          return current;
        }, async () => await readStore() ? current : null);
      }
      current = await create(registrationFetch);
      return current;
    } catch (error) {
      if (usable(current, seconds())) return current;
      throw error;
    }
  }

  function getPass(registrationFetch) {
    pending ??= select(registrationFetch).finally(() => { pending = null; });
    return pending;
  }

  function rejectPass(pass) {
    refused.set(pass.pid, pass.exp);
  }

  async function withPass(use, retry = true, registrationFetch = fetch) {
    const pass = await getPass(registrationFetch);
    try {
      return await use(pass);
    } catch (error) {
      if (!isPassRefusal(error?.status, error?.code)) throw error;
      rejectPass(pass);
      if (!retry) throw error;
    }
    return withPass(use, false, registrationFetch);
  }

  return { rejectPass, withPass };
}
