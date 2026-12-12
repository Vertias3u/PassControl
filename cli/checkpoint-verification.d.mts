import type { ArtifactPolicy } from "./artifact-policy.mjs";

export const CHECKPOINT_TYP: "passcontrol-checkpoint+jws";
export interface CheckpointClaims {
  v: 1;
  iss: string;
  seq: number;
  prev: string | null;
  tree_size: number;
  root: string;
  covered_until: number;
  built_at: number;
}
export interface CheckpointInclusion {
  seq: number;
  leaf_index: number;
  tree_size: number;
  proof: string[];
}
export interface CheckpointEvidence {
  inclusion: CheckpointInclusion;
  checkpoint: string;
  previous?: string;
}
export type ReceiptFinality = "pq_final" | "pending" | "unverified";
export type CheckpointCache = Map<string, {
  jws: string;
  claims: CheckpointClaims;
  scope: string | typeof fetch;
}>;
type CheckpointOptions = ArtifactPolicy & {
  fetch?: typeof fetch;
  jwksCache?: Map<string, any[]>;
  checkpointCache?: CheckpointCache;
  checkpoint?: CheckpointEvidence | false;
};
export function isCheckpointReceiptId(value: unknown): value is string;
export function verifyCheckpoint(jws: string, options: CheckpointOptions & { trustedIssuers: string[] }): Promise<
  { ok: true; claims: CheckpointClaims } |
  { ok: false; reason: "malformed" | "untrusted_issuer" | "root_not_pinned" | "jwks_unreachable" | "unknown_key" | "bad_signature" }
>;
export function verifyCheckpointChain(chain: readonly string[], options: CheckpointOptions & { trustedIssuers: string[] }): Promise<boolean>;
export function receiptCheckpointFinality(jws: string, claims: { iss: string; jti: unknown }, options: CheckpointOptions): Promise<ReceiptFinality>;
