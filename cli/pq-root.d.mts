import type { InstanceJwk, InstanceKeyUse, RootJwk } from "./pq-core.mjs";
export type { InstanceCertClaims, InstanceJwk, InstanceKeyUse, RootJwk } from "./pq-core.mjs";
export { certifyInstanceKey, instanceKeyFromSeed, normalizeAnchorIssuer, verifyInstanceCert } from "./pq-core.mjs";

export interface AnchorClaims {
  typ: "passcontrol-pq-root-anchor";
  v: 1;
  iss: string;
  iat: number;
  root: RootJwk;
  root_thumbprint: string;
  ed25519: { kty: "OKP"; crv: "Ed25519"; x: string };
  ed25519_kid: string;
  statement: string;
}

export interface AnchorSignature {
  protected: string;
  signature: string;
}

export interface Anchor {
  payload: string;
  signatures: [AnchorSignature, AnchorSignature];
}

export function rootFromSeed(seed: string): { root: RootJwk; thumbprint: string };
export function generateRootKey(): { seed: string; root: RootJwk; thumbprint: string };
export function generateInstanceKey(use: InstanceKeyUse, options?: { emergency?: boolean }): { seed: string; key: InstanceJwk; thumbprint: string };
export function createAnchor(options: {
  issuer: string;
  rootSeed: string;
  ed25519Seed: string;
  iat?: number;
}): Anchor;
/** Pass the issuer's JWKS (binds the anchor to its issuer) or `offline: true`
 *  (internal consistency only). Neither, or both, is refused. */
export function verifyAnchor(anchor: unknown, options: { jwks: unknown } | { offline: true }):
  { ok: true; claims: AnchorClaims; issuerBound: boolean } | { ok: false; reason: string };
