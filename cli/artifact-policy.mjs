// Wire and policy rules shared by the standalone CLI and the TypeScript SDK.
export const PQ_RECEIPT_VER = 6;
export const RECEIPT_VERSION = { claim: "ver", lastEd25519: 5, max: PQ_RECEIPT_VER };
export const AGENT_TOKEN_VERSION = { claim: "ver", lastEd25519: 1, max: 2, legacyLifetime: 900 };
export const CRL_VERSION = { claim: "v", max: 2, legacyLifetime: 300 };
export const STATEMENT_VERSION = { claim: "v", max: 2 };
export const SESSION_VERSION = { claim: "v", max: 2 };
export const MANDATE_VCT_PREFIX = "eu.vertias.passcontrol.mandate.act.";
export const MANDATE_VERSION = { claim: "vct", max: 2, legacyLifetime: 7 * 86400 };
export const UPGRADE_DOCS = "https://passcontrol.vertias.eu/developers/verify";

export function artifactVersionNumber(marker, profile) {
  let version = marker;
  if (profile.claim === "vct") {
    const suffix = typeof marker === "string" && marker.startsWith(MANDATE_VCT_PREFIX)
      ? marker.slice(MANDATE_VCT_PREFIX.length) : "";
    if (!/^[1-9][0-9]*$/.test(suffix)) return null;
    version = Number(suffix);
  }
  return Number.isSafeInteger(version) && version >= 1 ? version : null;
}

const isPq = alg => alg === "ML-DSA-44" || alg === "SLH-DSA-SHA2-128s";
const recognizedAlgorithm = alg => isPq(alg) || alg === "EdDSA";
const forbiddenExtensions = header => header.crit !== undefined || header.b64 !== undefined;

/** Identify which gate owns a malformed version/algorithm verdict. */
export function malformedSignatureStep(header, claims, profile) {
  return !recognizedAlgorithm(header.alg) || forbiddenExtensions(header) ||
    artifactVersionNumber(claims[profile.claim], profile) !== null
    ? "algorithm" : "version";
}

export const LATTICE_REFUSAL = "lattice_signatures_refused";
export const SIGNATURES_PAUSED = "Sender proofs and request signatures are paused during the lattice signature emergency.";

export function latticeSignaturesRefused() {
  const value = typeof process === "undefined" ? undefined : process.env?.LATTICE_SIGNATURES;
  if (value === undefined) return false;
  if (value === "refuse") return true;
  throw new Error("LATTICE_SIGNATURES must be unset or set to refuse.");
}

const liveLifetimes = { delegation_link: 86400, sender_proof: 30, request_signature: 300, delegated_login: 90 };
const rootFallback = new Set(["passport_login", "delegated_login", "delegation_link", "pass_registration"]);
const liveProofs = new Set(["request_signature", "sender_proof"]);
const rootArtifacts = new Set(["certificate", "archive_seal", "checkpoint"]);

/** Shared registry policy. Check this before dispatching to a signature primitive. */
export function acceptSignature({ artifact, alg, version: marker, iat, policy = {}, header = {} }) {
  const emergency = latticeSignaturesRefused();
  const pq = isPq(alg);
  if (!recognizedAlgorithm(alg)) return "malformed";
  let lifetime;
  if (typeof artifact === "string") {
    lifetime = Object.hasOwn(liveLifetimes, artifact) ? liveLifetimes[artifact] : undefined;
    if (artifact === "delegation_link" && policy.chainAlgorithm !== undefined && policy.chainAlgorithm !== alg) {
      return "algorithm_downgrade";
    }
    if ((artifact === "passport_login" || artifact === "delegated_login") && alg === "EdDSA") return "passport_algorithm_retired";
    if (liveProofs.has(artifact)) {
      if (emergency) return LATTICE_REFUSAL;
      if (alg === "SLH-DSA-SHA2-128s") return "malformed";
    }
    if (rootFallback.has(artifact)) {
      if (emergency && alg !== "SLH-DSA-SHA2-128s") return LATTICE_REFUSAL;
      if (!emergency && alg === "SLH-DSA-SHA2-128s") return "root_login_disabled";
    }
    if (artifact === "passport_proof" && emergency && alg !== "SLH-DSA-SHA2-128s") return LATTICE_REFUSAL;
    if (rootArtifacts.has(artifact) && alg !== "SLH-DSA-SHA2-128s") return "malformed";
    if ((artifact === "passport_proof" || artifact === "anchor") && alg === "ML-DSA-44") return "malformed";
  } else {
    lifetime = artifact.legacyLifetime;
    const version = artifactVersionNumber(marker, artifact);
    const lastEd25519 = artifact.lastEd25519 ?? artifact.max - 1;
    if (version === null) return "malformed";
    // Preserve the published refusal reason for forbidden headers on legacy EdDSA.
    if (forbiddenExtensions(header)) return !pq && version <= lastEd25519 ? "bad_signature" : "malformed";
    if (version > artifact.max) return "unsupported_version";
    if (pq !== (version > lastEd25519)) return "malformed";
    if (emergency && (alg === "ML-DSA-44" || (lifetime !== undefined && alg === "EdDSA"))) return LATTICE_REFUSAL;
  }
  if (pq) return null;
  if (policy.priorPq) return "algorithm_downgrade";
  if (policy.cutover !== undefined &&
      (!Number.isSafeInteger(policy.cutover) || !Number.isSafeInteger(iat) ||
        iat - policy.cutover > (policy.strictCutover ? 0 : lifetime ?? 0))) return "legacy_after_cutover";
  if (policy.requirePostQuantum) return "archive_proof_required";
  return null;
}

/** Adapt compact JWS wire fields to the shared policy. */
export function acceptCompactSignature(header, claims, artifact, policy) {
  return acceptSignature({ artifact, alg: header.alg, version: claims[artifact.claim], iat: claims.iat, policy, header });
}
