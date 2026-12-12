// Ed25519 verification and key eligibility policies shared across runtimes.
import { ed25519 } from "@noble/curves/ed25519";
import { sha512 } from "@noble/hashes/sha512";

const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;

function bytesToLittleEndianBigInt(bytes) {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[i]);
  }
  return value;
}

function verifyCofactorlessEquation(signature, message, publicKey) {
  if (!(signature instanceof Uint8Array) || signature.length !== 64) return false;
  if (!(message instanceof Uint8Array)) return false;
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== 32) return false;
  const rBytes = signature.subarray(0, 32);
  const sBytes = signature.subarray(32, 64);
  const s = bytesToLittleEndianBigInt(sBytes);
  if (s >= ED25519_L) return false;
  const R = ed25519.Point.fromHex(rBytes, false);
  const A = ed25519.Point.fromHex(publicKey, false);
  const h = sha512.create().update(rBytes).update(publicKey).update(message).digest();
  const k = bytesToLittleEndianBigInt(h) % ED25519_L;
  const lhs = s === 0n ? ed25519.Point.ZERO : ed25519.Point.BASE.multiplyUnsafe(s);
  const rhs = k === 0n ? R : R.add(A.multiplyUnsafe(k));
  return lhs.equals(rhs);
}

function decodeFixedBase64url(value, encodedLength) {
  if (typeof value !== "string" || value.length !== encodedLength || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const canonical = btoa(decoded).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return canonical === value ? Uint8Array.from(decoded, (c) => c.charCodeAt(0)) : null;
}

function isStrictNonSmallOrderKey(key) {
  return !ed25519.Point.fromHex(key, false).isSmallOrder();
}

// 32-byte keys and 64-byte signatures have 43 and 86 unpadded characters.
export function decodeEd25519PublicKey(value) {
  const key = decodeFixedBase64url(value, 43);
  if (!key) return null;
  try {
    return isStrictNonSmallOrderKey(key) ? key : null;
  } catch {
    return null;
  }
}

export function decodeEd25519Signature(value) {
  return decodeFixedBase64url(value, 86);
}

/** Decode an agent request field that permits either base64 alphabet and exact optional padding. */
export function decodeAgentWireBase64(value, expectedBytes) {
  if (typeof value !== "string") return null;
  if (expectedBytes !== undefined) {
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1) return null;
    const fullTriples = Math.floor(expectedBytes / 3);
    const rem = expectedBytes % 3;
    const unpaddedLength = fullTriples * 4 + (rem === 0 ? 0 : rem + 1);
    const paddedLength = (fullTriples + (rem === 0 ? 0 : 1)) * 4;
    if (value.length !== unpaddedLength && value.length !== paddedLength) return null;
  }
  if (!/^(?:[A-Za-z0-9_-]+|[A-Za-z0-9+/]+)={0,2}$/.test(value)) return null;

  const standard = value.replace(/-/g, "+").replace(/_/g, "/");
  const unpadded = standard.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  if (expectedBytes !== undefined && Math.floor(unpadded.length * 3 / 4) !== expectedBytes) return null;

  const decoded = atob(unpadded);
  // The round trip checks both unused trailing bits and the exact padding, if supplied.
  const canonical = btoa(decoded);
  if (standard !== canonical && standard !== canonical.replace(/=+$/, "")) return null;
  return Uint8Array.from(decoded, (c) => c.charCodeAt(0));
}

/** Restore a stored passport ID as a workspace note. Never use for key eligibility. */
export function decodePassportIdForWorkspaceRestore(value) {
  const bytes = decodeFixedBase64url(value, 43);
  if (!bytes) return null;
  try {
    if (ed25519.Point.fromHex(bytes, true).isSmallOrder()) return null;
  } catch {
    // Older exports can contain non-points. Restore keeps these as notes on keyless rows.
  }
  return bytes;
}

/** Verify with ZIP215 disabled and the strict RFC 8032 §5.1.7 cofactorless equation ([S]B == R + [k]A). May throw. */
export function verifyEd25519Zip215False(signature, message, publicKey) {
  // One equation, not two: [S]B == R + [k]A implies the cofactored equation
  // noble's verify checks, so running both would only double the cost.
  // fromHex(..., false) keeps noble's strict (non-ZIP215) point decoding.
  return verifyCofactorlessEquation(signature, message, publicKey);
}

/** Verify raw bytes with an explicit non-small-order key precheck. Never throws. */
export function verifyEd25519Strict(signature, message, publicKey) {
  try {
    return isStrictNonSmallOrderKey(publicKey) &&
      verifyEd25519Zip215False(signature, message, publicKey);
  } catch {
    return false;
  }
}

/** Verify a signature against a canonical, eligible Ed25519 public key. */
export function verifyEd25519WithCanonicalPublicKey(signature, message, x) {
  const publicKey = decodeEd25519PublicKey(x);
  if (!publicKey) return false;
  try {
    return verifyEd25519Zip215False(signature, message, publicKey);
  } catch {
    return false;
  }
}
