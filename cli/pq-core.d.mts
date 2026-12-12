export type Alg = "Ed25519" | PqAlg;
export type PqAlg = "ML-DSA-44" | "SLH-DSA-SHA2-128s";
export type PassportAlg = "Ed25519" | "SLH-DSA-SHA2-128s";
export type PublicKey<A extends Alg = Alg> = { alg: A; publicKey: Uint8Array };
export type SecretKey<A extends Alg = Alg> = { alg: A; secretKey: Uint8Array };
export type KeyPair<A extends PqAlg = PqAlg> = PublicKey<A> & SecretKey<A>;

export type AkpJwk<A extends PqAlg = PqAlg> = { kty: "AKP"; alg: A; pub: string };
export type OkpJwk = { kty: "OKP"; crv: "Ed25519"; x: string; alg?: "EdDSA" | "Ed25519" };
export type PublicJwk = AkpJwk | OkpJwk;
export type VerificationResult<T> = { ok: true; claims: T } | { ok: false; reason: string };

export const ALGS: Readonly<Record<Alg, Readonly<{
  publicKeyBytes: number;
  signatureBytes: number;
  seedBytes: number;
}>>>;
export function deriveKeyPair<A extends PqAlg>(alg: A, seed: Uint8Array): KeyPair<A>;
/** Internal primitive selector shared with the ACVP harness. */
export function pqPrimitiveFor(alg: PqAlg):
  typeof import("@noble/post-quantum/ml-dsa.js").ml_dsa44 | typeof import("@noble/post-quantum/slh-dsa.js").slh_dsa_sha2_128s;
/** Uses an expanded secret key. Throws for unsupported algorithms or invalid signing inputs. */
export function sign(alg: string, secret: SecretKey, message: Uint8Array, options?: { deterministic?: boolean }): Uint8Array;
/** Throws for an unknown algorithm. Returns false when key type, lengths or signature fail. */
export function verifySignature(alg: string, key: PublicKey, message: Uint8Array, signature: Uint8Array): boolean;

export function publicKeyToJwk<A extends PqAlg>(key: PublicKey<A>): AkpJwk<A>;
export function publicKeyToJwk(key: PublicKey<"Ed25519">): OkpJwk;
export function publicKeyToJwk(key: PublicKey): PublicJwk;
export function jwkToPublicKey(jwk: unknown): PublicKey | null;
export function jwkThumbprint(jwk: unknown): string;
export function encodeSpki(key: PublicKey<PqAlg>): Uint8Array;
export function decodeSpki(der: unknown): PublicKey<PqAlg> | null;

export function parsePassportId(id: unknown): PublicKey<PassportAlg> | null;
export function formatPassportId(alg: string, publicKey: Uint8Array): string;
/** Returns the canonical thumbprint segment. */
export function parsePassId(id: unknown): string | null;
export function passIdFor(key: AkpJwk<"ML-DSA-44">): string;

export interface PassCertClaims {
  v: 1;
  iss: string;
  sub: string;
  pid: string;
  key: AkpJwk<"ML-DSA-44">;
  nbf: number;
  exp: number;
  purpose: "agent-pass";
}

export interface PassCertOptions {
  iss: string;
  now: number;
}

export function createPassCertificate(options: {
  expectedPassportId?: string;
  rootSeed: Uint8Array;
  iss: string;
  key: AkpJwk<"ML-DSA-44">;
  nbf: number;
  exp?: number;
}): string;
export const MAX_PASS_CERTIFICATE_CHARS: number;
export function verifyPassCertificate(cert: unknown, options: PassCertOptions): VerificationResult<PassCertClaims>;
/** Authenticate a pass certificate at an artifact's creation time. */
export function verifyArtifactPass(
  record: { certificate: string; revokedAt: number | null } | undefined,
  options: { issuer: string; passport: string; pid: string; created: number },
): PassCertClaims | null;
/** Returns the base64url signature over the domain-separated certificate digest. */
export function passPop(certificate: string, secret: SecretKey<PqAlg>): string;
/** Verifies the certificate and checks the proof against the certified pass key. */
export function verifyPassPop(certificate: unknown, pop: unknown, options: PassCertOptions): VerificationResult<PassCertClaims>;

export type InstanceKeyUse = "instance" | "checkpoint";
export function instanceKeyAlgorithm(use: InstanceKeyUse): PqAlg;
export function instanceKeyFromSeed(use: InstanceKeyUse, seed: string, options?: { emergency?: boolean }): { key: InstanceJwk; thumbprint: string };
export type RootJwk = AkpJwk<"SLH-DSA-SHA2-128s">;
export type InstanceRootJwk = RootJwk & { kid?: string; pc_use?: "root" };
export type InstanceJwk = RootJwk | AkpJwk<"ML-DSA-44">;
export interface InstanceCertClaims {
  v: 1;
  iss: string;
  key: InstanceJwk;
  kid: string;
  use: InstanceKeyUse;
  nbf: number;
  exp: number;
}
export interface InstanceCertOptions {
  rootThumbprint: string;
  rootKey: InstanceRootJwk;
  issuer?: string;
  use?: InstanceKeyUse;
  at?: number;
  emergency?: boolean;
}

export function certifyInstanceKey(options: {
  issuer: string;
  rootSeed: string;
  key: InstanceJwk;
  use: InstanceKeyUse;
  emergency?: boolean;
  nbf?: number;
}): string;
export function verifyInstanceCert(cert: unknown, options: InstanceCertOptions): VerificationResult<InstanceCertClaims>;
export function acceptInstanceKey(entry: unknown, options: Required<Omit<InstanceCertOptions, "emergency">>): VerificationResult<InstanceCertClaims>;

export type BudgetName =
  | "challengeBody" | "agentTokenBody" | "delegatedBody" | "delegationLink"
  | "senderProof" | "requestSignatureHeader" | "passRegistrationBody" | "receiptReadback"
  | "endingReceipt" | "jwks" | "doorToken" | "sessionReceipts";
export const SIZE_BUDGETS: Readonly<Record<BudgetName, Readonly<Record<PqAlg, number | null>>>>;
export function budgetFor(name: string, alg: string): number | null;

// Helpers shared with the offline CLI root tool.
export const ROOT_ALG: "SLH-DSA-SHA2-128s";
export const INSTANCE_ALG: "ML-DSA-44";
export function akpThumbprint(jwk: AkpJwk): string;
export function b64url(bytes: Uint8Array): string;
export function decodeCanonical(value: unknown, length?: number): Uint8Array | null;
export function decodeJson(value: unknown): unknown;
export function deriveRoot(seed: string): KeyPair<"SLH-DSA-SHA2-128s">;
export function edThumbprint(x: string): string;
export function encodeJson(value: unknown): string;
export function exactMembers(value: unknown, fields: string[]): boolean;
export function normalizeAnchorIssuer(value: unknown): string | null;
export function rootJwk(publicKey: Uint8Array): RootJwk;
export function rootThumbprint(pub: string): string;
export function signingInput(header: string, payload: string): Uint8Array;

export function passportProofMessage(userId: string, passportPubkey: string, audience: string): Uint8Array;
