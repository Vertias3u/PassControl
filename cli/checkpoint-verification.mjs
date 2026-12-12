import { acceptSignature } from "./artifact-policy.mjs";
import { sha256 } from "@noble/hashes/sha256";
import { fetchPinnedJson, instanceRootOrigin, JWKS_PATH } from "./artifact-jwks.mjs";
import { findPinnedRoot, instanceCandidates, matchPqSignature, resolveInstanceRoot } from "./pq-artifact-verification.mjs";
import { b64url, decodeCanonical, decodeJson, exactMembers, ROOT_ALG } from "./pq-core.mjs";
import { checkpointLeaf, proofDepth, verifyIndexedMerkleProof } from "./indexed-merkle.mjs";

export const CHECKPOINT_TYP = "passcontrol-checkpoint+jws";
const FEED = "/api/public/v1/checkpoints";
const RECEIPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_HASH = /^[0-9a-f]{64}$/;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;

export function isCheckpointReceiptId(value) {
  return typeof value === "string" && value.length === 36 && RECEIPT_ID.test(value);
}

function parseCheckpoint(jws) {
  if (typeof jws !== "string" || jws.length > 16_384) return null;
  try {
    const parts = jws.split(".");
    if (parts.length !== 3) return null;
    const header = decodeJson(parts[0]);
    const claims = decodeJson(parts[1]);
    if (!exactMembers(header, ["alg", "typ", "kid"]) || header.alg !== ROOT_ALG || header.typ !== CHECKPOINT_TYP ||
        !decodeCanonical(header.kid, 32) ||
        !exactMembers(claims, ["v", "iss", "seq", "prev", "tree_size", "root", "covered_until", "built_at"]) ||
        claims.v !== 1 || !nonnegative(claims.seq) || !nonnegative(claims.tree_size) || claims.tree_size === 0 ||
        !decodeCanonical(claims.root, 32) || (claims.seq === 0 ? claims.prev !== null : !decodeCanonical(claims.prev, 32)) ||
        !nonnegative(claims.covered_until) || claims.covered_until % 3600 !== 0 ||
        !nonnegative(claims.built_at) || claims.built_at < claims.covered_until) return null;
    return { parts, header, claims };
  } catch {
    return null;
  }
}

/** Verify the checkpoint signature and its exact, root-certified key purpose. */
export async function verifyCheckpoint(jws, options) {
  const parsed = parseCheckpoint(jws);
  if (!parsed) return { ok: false, reason: "malformed" };
  const { parts, header, claims } = parsed;
  const issuer = instanceRootOrigin(claims.iss);
  if (!issuer || !options.trustedIssuers.some(value => instanceRootOrigin(value) === issuer)) {
    return { ok: false, reason: "untrusted_issuer" };
  }
  const pin = findPinnedRoot(options.pinnedRoots, issuer);
  if (pin.pin === null || (pin.pin === undefined && options.trustOnFirstUse !== true)) {
    return { ok: false, reason: "root_not_pinned" };
  }

  const transport = options.fetch ?? fetch;
  async function load(revalidate) {
    if (!revalidate && options.jwksCache?.has(issuer)) return options.jwksCache.get(issuer);
    try {
      const doc = await fetchPinnedJson(issuer + JWKS_PATH, transport, revalidate);
      if (!Array.isArray(doc?.keys)) return null;
      options.jwksCache?.set(issuer, doc.keys);
      return doc.keys;
    } catch {
      return null;
    }
  }

  async function select(keys) {
    const trust = await resolveInstanceRoot(issuer, keys, options, pin);
    if (!trust.ok) return trust;
    const candidates = instanceCandidates(keys, header, { ...trust, issuer, at: claims.built_at, use: "checkpoint" });
    return candidates.length ? { ok: true, candidates } : { ok: false, reason: "unknown_key" };
  }

  const keys = await load(false);
  if (!keys) return { ok: false, reason: "jwks_unreachable" };
  let selection = await select(keys);
  if (!selection.ok && selection.reason === "unknown_key" && options.jwksCache) {
    const fresh = await load(true);
    if (fresh) selection = await select(fresh);
  }
  if (!selection.ok) return selection;
  const reason = acceptSignature({ artifact: "checkpoint", alg: ROOT_ALG }) ??
    matchPqSignature(parts, ROOT_ALG, selection.candidates);
  return reason ? { ok: false, reason } : { ok: true, claims };
}

function follows(current, previous, previousJws) {
  return current.iss === previous.iss && current.seq === previous.seq + 1 &&
    current.covered_until > previous.covered_until &&
    current.prev === b64url(sha256(new TextEncoder().encode(previousJws)));
}

/** Verify an ascending sequence from genesis, including each signature and link. */
export async function verifyCheckpointChain(chain, options) {
  if (!Array.isArray(chain) || chain.length === 0) return false;
  const jwksCache = options.jwksCache ?? new Map();
  let previous;
  let previousJws;
  for (const jws of chain) {
    const verified = await verifyCheckpoint(jws, { ...options, jwksCache });
    if (!verified.ok || (previous
      ? !follows(verified.claims, previous, previousJws)
      : verified.claims.seq !== 0)) return false;
    previous = verified.claims;
    previousJws = jws;
  }
  return true;
}

function readInclusion(inclusion) {
  if (!exactMembers(inclusion, ["seq", "leaf_index", "tree_size", "proof"]) ||
      !nonnegative(inclusion.seq) || !nonnegative(inclusion.leaf_index) ||
      !nonnegative(inclusion.tree_size) || inclusion.leaf_index >= inclusion.tree_size ||
      !Array.isArray(inclusion.proof) || inclusion.proof.length > proofDepth(inclusion.tree_size)) return null;

  const steps = [];
  for (const hex of inclusion.proof) {
    if (typeof hex !== "string" || hex.length !== 64 || !HEX_HASH.test(hex)) return null;
    steps.push({ hash: Uint8Array.from(hex.match(/../g), byte => Number.parseInt(byte, 16)) });
  }
  return steps;
}

// A caller that shares JWKS for a batch also shares its verified checkpoints.
const batchCheckpoints = new WeakMap();

function checkpointCache(options, jwksCache) {
  if (options.checkpointCache) return options.checkpointCache;
  if (!batchCheckpoints.has(jwksCache)) batchCheckpoints.set(jwksCache, new Map());
  return batchCheckpoints.get(jwksCache);
}

/** Check evidence only after the caller has verified the receipt and its issuer. */
export async function receiptCheckpointFinality(jws, claims, options) {
  const issuer = instanceRootOrigin(claims.iss);
  if (!issuer) return "unverified";
  const jwksCache = options.jwksCache ?? new Map();
  const trust = { ...options, trustedIssuers: [issuer], jwksCache };
  const transport = options.fetch ?? fetch;
  const online = options.checkpoint === undefined;
  const { pin } = findPinnedRoot(options.pinnedRoots, issuer);
  // TOFU trust is attached to the fetch transport by resolveInstanceRoot.
  const scope = pin === undefined && options.trustOnFirstUse === true ? transport : pin;
  const cache = online && scope ? checkpointCache(options, jwksCache) : undefined;
  const keyFor = seq => issuer + "/" + seq;

  async function getCheckpoint(seq, savedJws) {
    const cached = cache?.get(keyFor(seq));
    if (cached && cached.scope === scope) return cached;
    let wire = savedJws;
    if (online) {
      const doc = await fetchPinnedJson(issuer + FEED + "/" + seq, transport);
      if (!exactMembers(doc, ["seq", "jws"]) || doc.seq !== seq) return null;
      wire = doc.jws;
    }
    const verified = await verifyCheckpoint(wire, trust);
    return verified.ok && verified.claims.seq === seq ? { jws: wire, claims: verified.claims, scope } : null;
  }

  try {
    let inclusion = options.checkpoint?.inclusion;
    if (online) {
      const url = issuer + "/api/public/v1/receipts/" + claims.jti + "/inclusion";
      const pending = doc => exactMembers(doc, ["error"]) && exactMembers(doc.error, ["code"]) && doc.error.code === "pending";
      inclusion = await fetchPinnedJson(url, transport, false, 404);
      if (pending(inclusion)) {
        // An empty page wakes the self-host builder without downloading a page of JWSs.
        try {
          await fetchPinnedJson(issuer + FEED + "?after=" + Number.MAX_SAFE_INTEGER, transport);
        } catch {
          return "pending";
        }
        inclusion = await fetchPinnedJson(url, transport, false, 404);
        if (pending(inclusion)) return "pending";
      }
    }

    const steps = readInclusion(inclusion);
    if (!steps) return "unverified";
    const current = await getCheckpoint(inclusion.seq, options.checkpoint?.checkpoint);
    if (!current || current.claims.tree_size !== inclusion.tree_size ||
        !verifyIndexedMerkleProof(checkpointLeaf(jws), inclusion.leaf_index, current.claims.tree_size, steps,
          decodeCanonical(current.claims.root, 32))) return "unverified";
    if (inclusion.seq > 0) {
      const previous = await getCheckpoint(inclusion.seq - 1, options.checkpoint?.previous);
      if (!previous || !follows(current.claims, previous.claims, previous.jws)) return "unverified";
      cache?.set(keyFor(inclusion.seq - 1), previous);
    }
    cache?.set(keyFor(inclusion.seq), current);
    return "pq_final";
  } catch {
    return "unverified";
  }
}
