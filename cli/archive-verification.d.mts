import type { ArtifactPolicy } from "./artifact-policy.mjs";

export const ARCHIVE_SEAL_TYP: "passcontrol-archive-seal+jws";

export interface ArchiveInclusion {
  leaf_index: number;
  leaf_count: number;
  proof: string[];
}

export interface ArchiveEvidence {
  seal: string;
  inclusion: ArchiveInclusion;
}

export function verifyArchivedReceipt(jws: string, receipt: { iss?: unknown; iat?: unknown },
  kid: unknown, keys: unknown[], options: ArtifactPolicy & { fetch?: typeof fetch; archive?: ArchiveEvidence }): Promise<boolean>;

export interface ArchiveSealClaims {
  v: 1;
  iss: string;
  root: string | null;
  leaf_count: number;
  cutover: number;
  ed25519_kids: string[];
}
export function verifyArchiveSeal(seal: unknown, trust: { issuer: string; rootKey: unknown; rootThumbprint: string }): ArchiveSealClaims | null;
export function verifyArchiveInclusion(jws: string, artifact: { iat?: unknown }, kid: unknown,
  claims: ArchiveSealClaims | null, inclusion: unknown): boolean;
export function authenticatedCutover(issuer: string, keys: readonly unknown[],
  options: ArtifactPolicy & { fetch?: typeof fetch; archive?: Pick<ArchiveEvidence, "seal"> }): Promise<{ ok: true; cutover: number | undefined } | { ok: false; reason: "archive_unavailable" }>;
