// Operator-side helpers for the deployment's Ed25519 signing key.
//
// The app half lives in lib/crypto/instanceKey.ts. This is the plain-ESM twin
// the CLI uses to GENERATE a key and to check that a running deployment
// actually publishes it. Both use the same portable thumbprint implementation.
import { deriveEd25519PublicKey, randomEd25519Seed } from "./ed25519-signing.mjs";
import { JWKS_PATH, loopbackInstanceOrigin, readJwks } from "./artifact-jwks.mjs";
import { findPinnedRoot, instanceCandidates, resolveInstanceRoot } from "./pq-artifact-verification.mjs";
import { ed25519JwkThumbprint } from "./ed25519-thumbprint.mjs";

const b64url = (bytes) =>
  Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const fromB64url = (value) =>
  new Uint8Array(Buffer.from(String(value).replace(/-/g, "+").replace(/_/g, "/"), "base64"));

/** RFC 7638 JWK thumbprint — the same value the app publishes as `kid`. */
export function instanceKidFromSeed(seed) {
  const publicKey = deriveEd25519PublicKey(fromB64url(seed));
  const x = b64url(publicKey);
  return ed25519JwkThumbprint(x);
}

/** Generate a fresh instance signing key. The seed is printed once, never stored. */
export function generateInstanceKey() {
  const seed = b64url(randomEd25519Seed());
  return { seed, kid: instanceKidFromSeed(seed) };
}

/**
 * Turn a retiring SEED into the `<kid>:<x>` pair that goes in
 * INSTANCE_SIGNING_KEY_HISTORY — public half only, so a retired key can never
 * sign again.
 *
 * This exists because the operator cannot derive a public key by hand. Without
 * it they would paste the seed, which is also 32 base64url bytes and would sail
 * through any length check; the app rejects that pair because the kid does not
 * recompute, but "rejected" only helps if there is a right value to type
 * instead. Throws on anything that is not a 32-byte seed.
 */
export function retiredKeyEntry(seed) {
  const bytes = fromB64url(seed);
  if (bytes.length !== 32) throw new Error("A signing seed is 32 bytes, base64url-encoded.");
  const x = b64url(deriveEd25519PublicKey(bytes));
  const kid = ed25519JwkThumbprint(x);
  return { entry: `${kid}:${x}`, kid };
}

/**
 * Verify that PASSCONTROL_ISSUER resolves to a deployment publishing OUR key.
 *
 * A missing signing key is loud — nothing gets signed. The quiet failure is an
 * issuer pointing at a host that serves a different key set (or none): every
 * receipt then carries an `iss` whose JWKS cannot verify it, so third-party
 * verification fails universally while the gateway itself looks perfectly
 * healthy. This is the check that makes a self-hosted deployment debuggable
 * without reading someone else's logs.
 */
export async function checkIssuerPublishesKey(options) {
  const { issuer, kid, fetch: fetchImpl = fetch, at = Math.floor(Date.now() / 1000) } = options;
  const { origin, protocol } = new URL(issuer);
  if (protocol === "http:" && !loopbackInstanceOrigin(issuer)) {
    return { ok: false, reason: "untrusted_issuer" };
  }
  const url = new URL(JWKS_PATH, issuer).toString();
  const pinnedRoot = findPinnedRoot(options.pinnedRoots, origin);
  async function load(revalidate) {
    const init = revalidate ? { cache: "no-cache" } : undefined;
    const res = await fetchImpl(url, protocol === "http:" ? { ...init, redirect: "error", credentials: "omit" } : init);
    if (protocol === "http:" && (res.redirected || (res.url && res.url !== url))) {
      return { error: "The loopback JWKS redirected." };
    }
    if (!res.ok) return { error: `${url} responded ${res.status}` };
    const body = await readJwks(res);
    return { keys: Array.isArray(body?.keys) ? body.keys : [] };
  }
  async function contains(keys) {
    if (keys.some(key => key?.kty === "OKP" && key.crv === "Ed25519" && key.kid === kid)) return { ok: true };
    const pq = keys.filter(key => key?.kty === "AKP" && key.kid === kid);
    if (pq.length === 0) return { ok: false };
    const root = await resolveInstanceRoot(origin, keys, options, pinnedRoot);
    if (!root.ok) return root;
    return { ok: pq.some(key => instanceCandidates([key], { kid, alg: key.alg }, { ...root, issuer: origin, at }).length > 0) };
  }
  try {
    const initial = await load(false);
    if (initial.error) return { ok: false, reason: initial.error };
    let result = await contains(initial.keys);
    if (!result.ok && result.reason !== "root_not_pinned") {
      const fresh = await load(true).catch(() => null);
      if (fresh?.keys) result = await contains(fresh.keys);
    }
    if (result.ok) return { ok: true, reason: `${url} publishes ${kid}` };
    if (result.reason === "root_not_pinned") return { ok: false, reason: "root_not_pinned" };
    if (!initial.keys.length) return { ok: false, reason: `${url} publishes no keys` };
    return { ok: false, reason: `${url} does not publish the key this deployment signs with (${kid})` };
  } catch (error) {
    return { ok: false, reason: `${url} is unreachable (${error.message})` };
  }
}
