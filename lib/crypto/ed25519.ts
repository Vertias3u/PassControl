// The shared Noble implementation is synchronous and works in Edge runtimes.
import { decodeEd25519PublicKey, verifyEd25519Strict } from "@/cli/ed25519-verification.mjs";
import { ed25519JwkThumbprint } from "@/cli/ed25519-thumbprint.mjs";

/** RFC 7638 thumbprint of an Ed25519 public JWK. */
export function jwkThumbprint(x: string): string {
  return ed25519JwkThumbprint(x, { legacyUnescapedX: true });
}

/** Verify an Ed25519 signature over raw message bytes. Never throws. */
export function verifySignature(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  return verifyEd25519Strict(signature, message, publicKey);
}

/** Decode a canonical passport ID to an eligible Ed25519 public key. */
export function passportIdToPublicKey(passportId: string): Uint8Array | null {
  return decodeEd25519PublicKey(passportId);
}
