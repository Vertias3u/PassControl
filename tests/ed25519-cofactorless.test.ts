import { createHash, randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import { describe, expect, it } from "vitest";
import {
  deriveEd25519PublicKey,
  randomEd25519Seed,
  signEd25519,
} from "../cli/ed25519-signing.mjs";
import {
  decodeEd25519PublicKey,
  verifyEd25519Strict,
  verifyEd25519WithCanonicalPublicKey,
  verifyEd25519Zip215False,
} from "../cli/ed25519-verification.mjs";

const L = 2n ** 252n + 27742317777372353535851937790883648493n;

// RFC 8032 §7.1 known-answer test vectors (TEST 1, TEST 2, TEST 3),
// matching conformance/python/test_pq_core.py.
const RFC8032_VECTORS: ReadonlyArray<{
  label: string;
  publicKey: Uint8Array;
  message: Uint8Array;
  signature: Uint8Array;
}> = [
  {
    label: "RFC 8032 §7.1 TEST 1 (empty message)",
    publicKey: Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex"),
    message: new Uint8Array(0),
    signature: Buffer.from(
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
      "hex",
    ),
  },
  {
    label: "RFC 8032 §7.1 TEST 2 (0x72)",
    publicKey: Buffer.from("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "hex"),
    message: Buffer.from("72", "hex"),
    signature: Buffer.from(
      "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
        "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
      "hex",
    ),
  },
  {
    label: "RFC 8032 §7.1 TEST 3 (0xaf82)",
    publicKey: Buffer.from("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "hex"),
    message: Buffer.from("af82", "hex"),
    signature: Buffer.from(
      "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac" +
        "18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
      "hex",
    ),
  },
];

function leToBigInt(bytes: Uint8Array): bigint {
  return bytes.reduceRight((acc, b) => (acc << 8n) | BigInt(b), 0n);
}

function bigIntToLe32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = n;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function clampedScalar(seed: Uint8Array): bigint {
  const h = createHash("sha512").update(seed).digest();
  h[0] = (h[0] ?? 0) & 248;
  h[31] = (h[31] ?? 0) & 127;
  h[31] = (h[31] ?? 0) | 64;
  return leToBigInt(h.subarray(0, 32));
}

function toBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function buildTorsionRSig(seed: Uint8Array, message: Uint8Array, torsionHex: string, rScalar = 123456789n) {
  const pk = deriveEd25519PublicKey(seed);
  const scalarA = clampedScalar(seed);
  const torsion = ed25519.ExtendedPoint.fromHex(torsionHex);
  const rBytes = ed25519.ExtendedPoint.BASE.multiply(rScalar).add(torsion).toRawBytes();
  const kBytes = createHash("sha512").update(Buffer.concat([rBytes, pk, message])).digest();
  const sScalar = (rScalar + (leToBigInt(kBytes) % L) * scalarA) % L;
  const signature = new Uint8Array(64);
  signature.set(rBytes, 0);
  signature.set(bigIntToLe32(sScalar), 32);
  return { pk, signature };
}

function buildTorsionASig(seed: Uint8Array, message: Uint8Array, torsionHex: string) {
  const scalarA = clampedScalar(seed);
  const torsion = ed25519.ExtendedPoint.fromHex(torsionHex);
  // A = [a]B + T has order 4*L (not small-order), so strict key eligibility accepts it.
  const pk = ed25519.ExtendedPoint.BASE.multiply(scalarA % L).add(torsion).toRawBytes();

  // Pick r so k mod 4 != 0, ensuring [k]T != O while [8]([k]T) == O.
  let rScalar = 987654321n;
  while (true) {
    const rBytes = ed25519.ExtendedPoint.BASE.multiply(rScalar).toRawBytes();
    const k = leToBigInt(createHash("sha512").update(Buffer.concat([rBytes, pk, message])).digest()) % L;
    if (k % 4n !== 0n) {
      const sScalar = (rScalar + k * scalarA) % L;
      const signature = new Uint8Array(64);
      signature.set(rBytes, 0);
      signature.set(bigIntToLe32(sScalar), 32);
      return { pk, signature, k };
    }
    rScalar += 1n;
  }
}

describe("Ed25519 cofactorless verification (RFC 8032 §5.1.7 strict equation)", () => {
  const seed = new Uint8Array(32).fill(0x23);
  const message = Buffer.from("PassControl JS-Python parity");
  const order4Hex = "00".repeat(32); // order 4: 8*T = 0, T != 0
  const order2Hex = `ec${"ff".repeat(30)}7f`; // order 2: (0, -1), 8*T = 0, T != 0

  it("refuses a torsion-R signature (R = [r]B + T, order-4 T = 00..00) across all three verifiers", () => {
    const { pk, signature } = buildTorsionRSig(seed, message, order4Hex);
    const x = toBase64url(pk);

    // Control: raw Noble cofactored verification accepts this vector.
    expect(ed25519.verify(signature, message, pk, { zip215: false })).toBe(true);

    expect(verifyEd25519Zip215False(signature, message, pk)).toBe(false);
    expect(verifyEd25519Strict(signature, message, pk)).toBe(false);
    expect(verifyEd25519WithCanonicalPublicKey(signature, message, x)).toBe(false);
  });

  it("refuses a torsion-R signature with order-2 T = (0, -1) across all three verifiers", () => {
    const { pk, signature } = buildTorsionRSig(seed, message, order2Hex);
    const x = toBase64url(pk);

    expect(ed25519.verify(signature, message, pk, { zip215: false })).toBe(true);

    expect(verifyEd25519Zip215False(signature, message, pk)).toBe(false);
    expect(verifyEd25519Strict(signature, message, pk)).toBe(false);
    expect(verifyEd25519WithCanonicalPublicKey(signature, message, x)).toBe(false);
  });

  it("refuses a torsion-A signature (A = [a]B + T, R = [r]B, k mod 4 != 0) across all three verifiers", () => {
    const { pk, signature, k } = buildTorsionASig(seed, message, order4Hex);
    const x = toBase64url(pk);

    // A has order 4*L, so it is canonical and non-small-order; Noble cofactored verify accepts it.
    expect(decodeEd25519PublicKey(x)).toEqual(pk);
    expect(k % 4n).not.toBe(0n);
    expect(ed25519.verify(signature, message, pk, { zip215: false })).toBe(true);

    expect(verifyEd25519Zip215False(signature, message, pk)).toBe(false);
    expect(verifyEd25519Strict(signature, message, pk)).toBe(false);
    expect(verifyEd25519WithCanonicalPublicKey(signature, message, x)).toBe(false);
  });

  it("verifies honest signatures from signEd25519 over 50 random messages", () => {
    for (let i = 0; i < 50; i++) {
      const s = randomEd25519Seed();
      const pk = deriveEd25519PublicKey(s);
      const x = toBase64url(pk);
      const msg = i === 0 ? new Uint8Array(0) : Uint8Array.from(randomBytes(i * 17));
      const sig = signEd25519(msg, s);

      expect(verifyEd25519Zip215False(sig, msg, pk), `zip215false #${i}`).toBe(true);
      expect(verifyEd25519Strict(sig, msg, pk), `strict #${i}`).toBe(true);
      expect(verifyEd25519WithCanonicalPublicKey(sig, msg, x), `canonical #${i}`).toBe(true);
    }
  });

  it("verifies RFC 8032 §7.1 known-answer test vectors and rejects tampering", () => {
    for (const vec of RFC8032_VECTORS) {
      const x = toBase64url(vec.publicKey);
      expect(verifyEd25519Zip215False(vec.signature, vec.message, vec.publicKey), vec.label).toBe(true);
      expect(verifyEd25519Strict(vec.signature, vec.message, vec.publicKey), vec.label).toBe(true);
      expect(verifyEd25519WithCanonicalPublicKey(vec.signature, vec.message, x), vec.label).toBe(true);

      const badSig = Uint8Array.from(vec.signature);
      badSig[63] = (badSig[63] ?? 0) ^ 0x01;
      expect(verifyEd25519Zip215False(badSig, vec.message, vec.publicKey), `${vec.label} tampered`).toBe(false);
      expect(verifyEd25519Strict(badSig, vec.message, vec.publicKey), `${vec.label} tampered`).toBe(false);
      expect(verifyEd25519WithCanonicalPublicKey(badSig, vec.message, x), `${vec.label} tampered`).toBe(false);
    }
  });

  it("handles S = 0 without throwing on identity-point edge inputs", () => {
    const identity = Uint8Array.of(1, ...new Uint8Array(31));
    const sigZero = new Uint8Array(64);
    sigZero[0] = 1; // R = identity, S = 0
    // Strict and canonical verifiers reject small-order public key before equation check.
    expect(verifyEd25519Strict(sigZero, message, identity)).toBe(false);
    expect(verifyEd25519WithCanonicalPublicKey(sigZero, message, toBase64url(identity))).toBe(false);
    // Raw helper must not throw RangeError on S = 0.
    expect(() => verifyEd25519Zip215False(sigZero, message, identity)).not.toThrow();
  });
});
