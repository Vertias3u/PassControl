import type { ArtifactPolicy } from "./artifact-policy.mjs";
import type { RootJwk } from "./pq-core.mjs";
interface RootTrust { rootKey: RootJwk; rootThumbprint: string }
interface PinnedRoot { pin: string | null | undefined }
export function decodePqArtifact(parts: string[]): {
  header: { alg: string; typ: string; kid: string }; claims: Record<string, unknown>;
} | null;
export function validPqAgentTokenIdentity(claims: { sub?: unknown; pid?: unknown }, alg: unknown): boolean;
export function findPinnedRoot(pins: ArtifactPolicy["pinnedRoots"], issuer: string): PinnedRoot;
export function resolveInstanceRoot(issuer: string, keys: readonly unknown[], options?: ArtifactPolicy & { fetch?: typeof fetch }, pinnedRoot?: PinnedRoot):
  Promise<({ ok: true } & RootTrust) | { ok: false; reason: "root_not_pinned" | "unknown_key" | "untrusted_issuer" }>;
export function instanceCandidates<T>(keys: T[], header: { kid?: string; alg?: string },
  trust: RootTrust & { issuer: string; at: number; use?: "instance" | "checkpoint" }): T[];
export function matchPqSignature(parts: string[], alg: string, candidates: readonly unknown[]): "malformed" | "bad_signature" | null;
export function matchesRootPassportJwk(jwk: unknown, passport: string): boolean;
export function pqSessionReceiptLimit(alg: string): number;
