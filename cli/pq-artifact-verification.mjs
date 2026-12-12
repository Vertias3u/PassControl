import { CLOUD_ROOT_THUMBPRINT, DEFAULT_AGENT_ISSUER, fetchPinnedJson, instanceRootOrigin, PQ_ANCHOR_PATH } from "./artifact-jwks.mjs";
import { verifyAnchor } from "./pq-anchor-verification.mjs";
import { ALGS, ROOT_ALG, SIZE_BUDGETS, acceptInstanceKey, decodeCanonical, decodeJson, exactMembers,
  jwkToPublicKey, parsePassId, parsePassportId, rootThumbprint, signingInput, verifySignature } from "./pq-core.mjs";

export function decodePqArtifact(parts) {
  try {
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return null;
    const header = decodeJson(parts[0]);
    const claims = decodeJson(parts[1]);
    return exactMembers(header, ["alg", "typ", "kid"]) && typeof header.kid === "string" && header.kid &&
      claims && typeof claims === "object" && !Array.isArray(claims) && Number.isSafeInteger(claims.iat)
      ? { header, claims } : null;
  } catch {
    return null;
  }
}

/** Validate the identity bound by a v2 Agent-Token after signature verification. */
export function validPqAgentTokenIdentity(claims, alg) {
  return parsePassportId(claims.sub)?.alg === ROOT_ALG && Object.hasOwn(claims, "pid") &&
    (claims.pid === null ? alg === ROOT_ALG : !!parsePassId(claims.pid));
}

// Only opted-in callers can use an anchor learned through this transport.
const learnedRoots = new WeakMap();

/** An invalid or conflicting configured pin still takes precedence over TOFU. */
export function findPinnedRoot(pins, issuer) {
  if (pins !== undefined) {
    if (pins === null || typeof pins !== "object" || Array.isArray(pins)) return { pin: null };
    const prototype = Object.getPrototypeOf(pins);
    if (prototype !== Object.prototype && prototype !== null) return { pin: null };
  }
  let pin;
  for (const key of Object.getOwnPropertyNames(pins ?? {})) {
    if (instanceRootOrigin(key) !== issuer) continue;
    const value = pins[key];
    if (!decodeCanonical(value, 32) || (pin !== undefined && pin !== value)) return { pin: null };
    pin = value;
  }
  if (pin === undefined && issuer === DEFAULT_AGENT_ISSUER && CLOUD_ROOT_THUMBPRINT !== "") {
    return { pin: decodeCanonical(CLOUD_ROOT_THUMBPRINT, 32) ? CLOUD_ROOT_THUMBPRINT : null };
  }
  return { pin };
}

export async function resolveInstanceRoot(issuer, keys, options = {}, pinnedRoot) {
  issuer = instanceRootOrigin(issuer);
  if (!issuer) return { ok: false, reason: "untrusted_issuer" };
  const { pin } = pinnedRoot ?? findPinnedRoot(options.pinnedRoots, issuer);
  if (pin === null) return { ok: false, reason: "root_not_pinned" };
  if (pin !== undefined) {
    const rootKey = keys.find(key => exactMembers(key, ["kty", "alg", "pub", "kid", "pc_use"]) &&
      key.pc_use === "root" && key.kid === pin &&
      jwkToPublicKey(key)?.alg === ROOT_ALG && rootThumbprint(key.pub) === pin);
    return rootKey ? { ok: true, rootKey, rootThumbprint: pin } : { ok: false, reason: "unknown_key" };
  }
  if (options.trustOnFirstUse === true) {
    const transport = options.fetch ?? fetch;
    let roots = learnedRoots.get(transport);
    if (!roots) {
      roots = new Map();
      learnedRoots.set(transport, roots);
    }
    const learned = roots.get(issuer);
    if (learned) return learned;
    try {
      const url = issuer + PQ_ANCHOR_PATH;
      const result = verifyAnchor(await fetchPinnedJson(url, transport), { jwks: { keys } });
      if (result.ok && result.claims.iss === issuer) {
        // Concurrent first reads keep the first validated root.
        const first = roots.get(issuer);
        if (first) return first;
        const trust = { ok: true, rootKey: result.claims.root, rootThumbprint: result.claims.root_thumbprint };
        roots.set(issuer, trust);
        return trust;
      }
    } catch {
      return { ok: false, reason: "root_not_pinned" };
    }
  }
  return { ok: false, reason: "root_not_pinned" };
}

export function instanceCandidates(keys, { kid, alg }, trust) {
  return keys.filter(key => key?.kty === "AKP" && key.kid === kid && key.alg === alg &&
    acceptInstanceKey(key, { ...trust, use: trust.use ?? "instance" }).ok);
}

export function matchPqSignature(parts, alg, candidates) {
  const signature = decodeCanonical(parts[2], ALGS[alg].signatureBytes);
  if (!signature) return "malformed";
  const signed = signingInput(parts[0], parts[1]);
  return candidates.some(key => verifySignature(alg, jwkToPublicKey(key), signed, signature))
    ? null : "bad_signature";
}

export function matchesRootPassportJwk(jwk, passport) {
  const decoded = jwkToPublicKey(jwk);
  return exactMembers(jwk, ["kty", "alg", "pub"]) && decoded?.alg === ROOT_ALG &&
    passport === `slh1.${jwk.pub}`;
}

export function pqSessionReceiptLimit(alg) {
  return SIZE_BUDGETS.sessionReceipts[alg] ?? 0;
}
