export interface ArtifactPolicy {
  /** Root thumbprints keyed by HTTPS or HTTP loopback issuer origin. */
  pinnedRoots?: Readonly<Record<string, string>>;
  /** Trust a dual-signed anchor fetched from the issuer when no static pin exists. */
  trustOnFirstUse?: boolean;
  /** Require archive inclusion for Ed25519 signatures. */
  requirePostQuantum?: boolean;
  /** Explicit verifier cutoff, in Unix seconds. Public verifiers treat this as a strict override. */
  cutover?: number;
}
export interface ArtifactVersion {
  claim: "ver" | "v" | "vct";
  max: number;
  lastEd25519?: number;
  legacyLifetime?: number;
}
export const PQ_RECEIPT_VER: 6;
export const RECEIPT_VERSION: ArtifactVersion & { lastEd25519: 5; max: 6 };
export const AGENT_TOKEN_VERSION: ArtifactVersion & { lastEd25519: 1; max: 2 };
export const CRL_VERSION: ArtifactVersion;
export const STATEMENT_VERSION: ArtifactVersion;
export const SESSION_VERSION: ArtifactVersion;
export const MANDATE_VCT_PREFIX: "eu.vertias.passcontrol.mandate.act.";
export const MANDATE_VERSION: ArtifactVersion;
export const UPGRADE_DOCS: string;
export function artifactVersionNumber(marker: unknown, profile: ArtifactVersion): number | null;
export const LATTICE_REFUSAL: "lattice_signatures_refused";
export const SIGNATURES_PAUSED: string;
export function latticeSignaturesRefused(): boolean;
type SignaturePolicy = ArtifactPolicy & { chainAlgorithm?: string; priorPq?: boolean; strictCutover?: boolean };
export type SignatureRefusal = "algorithm_downgrade" | "malformed" | "bad_signature" | "unsupported_version" | "archive_proof_required" |
  "legacy_after_cutover" | "lattice_signatures_refused" | "root_login_disabled" | "passport_algorithm_retired";
export function acceptSignature(input: {
  artifact: ArtifactVersion | "passport_login" | "delegated_login" | "passport_proof" | "pass_registration" |
    "delegation_link" | "sender_proof" | "request_signature" | "certificate" | "archive_seal" | "checkpoint" | "anchor";
  alg: unknown;
  version?: unknown;
  iat?: unknown;
  policy?: SignaturePolicy;
  header?: Record<string, unknown>;
}): SignatureRefusal | null;
export function acceptCompactSignature(
  header: Record<string, unknown>, claims: Record<string, unknown>, profile: ArtifactVersion, policy?: SignaturePolicy,
): Exclude<SignatureRefusal, "root_login_disabled" | "passport_algorithm_retired"> | null;
export function malformedSignatureStep(
  header: Record<string, unknown>, claims: Record<string, unknown>, profile: ArtifactVersion,
): "algorithm" | "version";
