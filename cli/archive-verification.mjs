import { stripTrailingSlashes } from "./text-suffix.mjs";
import { acceptSignature } from "./artifact-policy.mjs";
import { sha256 } from "@noble/hashes/sha256";
import { fetchPinnedJson, instanceRootOrigin } from "./artifact-jwks.mjs";
import { checkpointLeaf, proofDepth, verifyIndexedMerkleProof } from "./indexed-merkle.mjs";
import { findPinnedRoot, matchPqSignature, resolveInstanceRoot } from "./pq-artifact-verification.mjs";
import { decodeCanonical, decodeJson, exactMembers, ROOT_ALG, rootThumbprint as thumbprint } from "./pq-core.mjs";

export const ARCHIVE_SEAL_TYP = "passcontrol-archive-seal+jws";
export const ARCHIVE_SEAL_MAX_CHARS = 65_536;
const SEAL_PATH = "/.well-known/passcontrol-archive-seal.json";
const INCLUSION_PATH = "/api/public/v1/archive/inclusion?jws_sha256=";
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;

export function validArchiveSealClaims(claims, issuer) {
  return exactMembers(claims, ["v", "iss", "root", "leaf_count", "cutover", "ed25519_kids"]) &&
    !!issuer && claims.v === 1 && claims.iss === issuer && nonnegative(claims.cutover) &&
    nonnegative(claims.leaf_count) && (claims.leaf_count === 0 ? claims.root === null : !!decodeCanonical(claims.root, 32)) &&
    Array.isArray(claims.ed25519_kids) && (claims.leaf_count === 0 || claims.ed25519_kids.length > 0) &&
    claims.ed25519_kids.every(kid => decodeCanonical(kid, 32)) &&
    new Set(claims.ed25519_kids).size === claims.ed25519_kids.length;
}

function readInclusion(inclusion, count) {
  if (!exactMembers(inclusion, ["leaf_index", "leaf_count", "proof"]) || inclusion.leaf_count !== count ||
      !nonnegative(inclusion.leaf_index) || inclusion.leaf_index >= count || !Array.isArray(inclusion.proof) ||
      inclusion.proof.length > proofDepth(count)) return null;
  const steps = [];
  for (const hash of inclusion.proof) {
    if (typeof hash !== "string" || hash.length !== 64 || !/^[0-9a-f]{64}$/.test(hash)) return null;
    steps.push({ hash: Uint8Array.from(hash.match(/../g), byte => Number.parseInt(byte, 16)) });
  }
  return steps;
}

/** Authenticate the cutover independently of the JWKS and of any inclusion proof. */
export function verifyArchiveSeal(seal, { issuer, rootKey, rootThumbprint }) {
  if (typeof seal !== "string" || seal.length > ARCHIVE_SEAL_MAX_CHARS) return null;
  try {
    if (thumbprint(rootKey?.pub) !== rootThumbprint) return null;
    const parts = seal.split(".");
    if (parts.length !== 3) return null;
    const header = decodeJson(parts[0]);
    const claims = decodeJson(parts[1]);
    return exactMembers(header, ["alg", "typ", "kid"]) && header.alg === ROOT_ALG &&
      header.typ === ARCHIVE_SEAL_TYP && header.kid === rootThumbprint &&
      validArchiveSealClaims(claims, issuer) && !acceptSignature({ artifact: "archive_seal", alg: header.alg }) && !matchPqSignature(parts, ROOT_ALG, [rootKey])
      ? claims : null;
  } catch {
    return null;
  }
}

export function verifyArchiveInclusion(jws, artifact, kid, claims, inclusion) {
  if (!claims || claims.leaf_count === 0 || !nonnegative(artifact.iat) || artifact.iat > claims.cutover ||
      !claims.ed25519_kids.includes(kid)) return false;
  const proof = readInclusion(inclusion, claims.leaf_count);
  return proof !== null && verifyIndexedMerkleProof(checkpointLeaf(jws), inclusion.leaf_index,
    claims.leaf_count, proof, decodeCanonical(claims.root, 32));
}

async function readArchiveSeal(issuer, keys, options, pin) {
  if (!pin.pin) return null;
  const trust = await resolveInstanceRoot(issuer, keys, {}, pin);
  if (!trust.ok) return null;
  const seal = options.archive?.seal;
  const document = seal === undefined
    ? await fetchPinnedJson(issuer + SEAL_PATH, options.fetch ?? fetch, false, "optional")
    : { jws: seal };
  if (document === undefined) return undefined;
  return exactMembers(document, ["jws"]) ? verifyArchiveSeal(document.jws, { issuer, ...trust }) : null;
}

export async function authenticatedCutover(issuer, keys, options) {
  try {
    // Read the issuer as the trust check does (trailing slashes ignored). An issuer
    // spelled "https://host//" is trusted as https://host, so its sealed cutover must
    // apply too, or a post-cutover Ed25519 artifact skips the date check.
    const origin = instanceRootOrigin(stripTrailingSlashes(String(issuer)));
    const pin = origin ? findPinnedRoot(options.pinnedRoots, origin) : undefined;
    if (pin?.pin === undefined) return { ok: true, cutover: undefined };
    const seal = await readArchiveSeal(origin, keys, options, pin);
    if (seal !== null) return { ok: true, cutover: seal?.cutover };
  } catch {
    // An unreadable seal cannot establish that the issuer has not cut over.
  }
  return { ok: false, reason: "archive_unavailable" };
}

/** Check the exact stored bytes after ordinary signature verification. */
export async function verifyArchivedReceipt(jws, receipt, kid, keys, options) {
  try {
    const issuer = instanceRootOrigin(receipt.iss);
    const evidence = options.archive;
    if (evidence !== undefined && (!exactMembers(evidence, ["seal", "inclusion"]) || typeof evidence.seal !== "string")) return false;
    const claims = await readArchiveSeal(issuer, keys, options, findPinnedRoot(options.pinnedRoots, issuer));
    if (!claims) return false;
    let inclusion = evidence?.inclusion;
    if (evidence === undefined) {
      const digest = sha256(new TextEncoder().encode(jws));
      const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
      inclusion = await fetchPinnedJson(issuer + INCLUSION_PATH + hex, options.fetch ?? fetch);
    }
    return verifyArchiveInclusion(jws, receipt, kid, claims, inclusion);
  } catch {
    return false;
  }
}
