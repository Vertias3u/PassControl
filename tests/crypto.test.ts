import { describe, it, expect, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import { decodeAgentWireBase64 } from "../cli/ed25519-verification.mjs";
import { verifySignature, passportIdToPublicKey } from "../lib/crypto/ed25519";
import { bytesToBase64url, utf8ToBytes, jsonToBase64url, base64urlToBytes } from "../lib/encoding";
import { scopeAllows } from "../lib/scope";
import { withNonzeroTrailingBits } from "./helpers/ed25519-encoding";

describe("ed25519 passport verification", () => {
  const priv = ed25519.utils.randomPrivateKey();
  const pub = ed25519.getPublicKey(priv);
  const passportId = bytesToBase64url(pub);
  const payload = jsonToBase64url({ passport_id: passportId, ts: Date.now(), nonce: "n1" });
  const payloadBytes = base64urlToBytes(payload);
  const sig = ed25519.sign(payloadBytes, priv);

  it("accepts a valid signature", () => {
    expect(verifySignature(sig, payloadBytes, pub)).toBe(true);
  });

  it("rejects a tampered message", () => {
    const tampered = new Uint8Array(payloadBytes);
    tampered[0] = tampered[0]! ^ 0xff;
    expect(verifySignature(sig, tampered, pub)).toBe(false);
  });

  it("rejects a tampered signature", () => {
    const badSig = new Uint8Array(sig);
    badSig[0] = badSig[0]! ^ 0xff;
    expect(verifySignature(badSig, payloadBytes, pub)).toBe(false);
  });

  it("round-trips passport_id <-> public key", () => {
    expect(passportIdToPublicKey(passportId)).toEqual(pub);
  });

  it("rejects malformed passport_id", () => {
    expect(passportIdToPublicKey("not-32-bytes")).toBeNull();
  });
});

describe("scope matching", () => {
  const scopes = [{ provider: "anthropic", models: ["claude-*"] }, { provider: "openai", models: ["gpt-4o"] }];
  it("allows wildcard model match", () => {
    expect(scopeAllows(scopes, "anthropic", "claude-3-5-sonnet-20241022")).toBe(true);
  });
  it("allows exact model match", () => {
    expect(scopeAllows(scopes, "openai", "gpt-4o")).toBe(true);
  });
  it("denies model outside scope", () => {
    expect(scopeAllows(scopes, "openai", "gpt-4o-mini")).toBe(false);
  });
  it("denies wrong provider", () => {
    expect(scopeAllows(scopes, "anthropic", "gpt-4o")).toBe(false);
  });
});

it.each([
  ["identity", Uint8Array.of(1, ...new Uint8Array(31))],
  ["all zero", new Uint8Array(32)],
  ["ZIP-215 small-order alias", Uint8Array.of(1, ...new Uint8Array(30), 128)],
  ["non-point", Uint8Array.of(2, ...new Uint8Array(31))],
])("rejects a canonical 32-byte passport ID encoding %s", (_, bytes) => {
  expect(passportIdToPublicKey(bytesToBase64url(bytes))).toBeNull();
});

describe("decodeAgentWireBase64", () => {
  const fourValidSpellings = (bytes: Uint8Array) => {
    const standardPadded = Buffer.from(bytes).toString("base64");
    const standardUnpadded = standardPadded.replace(/=+$/, "");
    const urlSafePadded = standardPadded.replace(/\+/g, "-").replace(/\//g, "_");
    const urlSafeUnpadded = Buffer.from(bytes).toString("base64url");
    return [
      ["standard padded", standardPadded],
      ["standard unpadded", standardUnpadded],
      ["URL-safe padded", urlSafePadded],
      ["URL-safe unpadded", urlSafeUnpadded],
    ] as const;
  };

  it("decodes lengths 1–66 across all four valid spellings, with and without expectedBytes", () => {
    for (let len = 1; len <= 66; len++) {
      // Seed pattern hits both "+"/"-" (0xfb) and "/"/"_" (0xff) across alignments.
      const bytes = Uint8Array.from({ length: len }, (_, i) => (i % 2 === 0 ? 0xfb : 0xff) ^ ((i * 7) & 0x0f));
      for (const [label, encoded] of fourValidSpellings(bytes)) {
        expect(decodeAgentWireBase64(encoded), `len=${len} ${label}`).toEqual(bytes);
        expect(decodeAgentWireBase64(encoded, len), `len=${len} ${label} expectedBytes`).toEqual(bytes);
      }

      // All-alphanumeric inputs (no "+"/"-"/"/"/"_") across padded and unpadded spellings.
      const zeros = new Uint8Array(len);
      for (const [, encoded] of fourValidSpellings(zeros)) {
        expect(decodeAgentWireBase64(encoded), `zeros len=${len}`).toEqual(zeros);
        expect(decodeAgentWireBase64(encoded, len), `zeros len=${len} expectedBytes`).toEqual(zeros);
      }
    }

    // Exercise both single-byte special characters explicitly ("+w=="/"-w==" and "/w=="/"_w==").
    for (const byte of [0xfb, 0xff]) {
      const single = Uint8Array.of(byte);
      for (const [, encoded] of fourValidSpellings(single)) {
        expect(decodeAgentWireBase64(encoded, 1)).toEqual(single);
      }
    }
  });

  it("enforces expectedBytes boundaries 63, 64, 65, 66 and the 85-character tail", () => {
    const bytes63 = Uint8Array.from({ length: 63 }, (_, i) => (i * 11 + 3) & 0xff);
    const bytes64 = Uint8Array.from({ length: 64 }, (_, i) => (i * 11 + 3) & 0xff);
    const bytes65 = Uint8Array.from({ length: 65 }, (_, i) => (i * 11 + 3) & 0xff);
    const bytes66 = Uint8Array.from({ length: 66 }, (_, i) => (i * 11 + 3) & 0xff);

    for (const [, encoded] of fourValidSpellings(bytes63)) {
      expect(decodeAgentWireBase64(encoded, 63)).toEqual(bytes63);
      expect(decodeAgentWireBase64(encoded, 64)).toBeNull();
      expect(decodeAgentWireBase64(encoded, 65)).toBeNull();
    }
    for (const [, encoded] of fourValidSpellings(bytes64)) {
      expect(decodeAgentWireBase64(encoded, 63)).toBeNull();
      expect(decodeAgentWireBase64(encoded, 64)).toEqual(bytes64);
      expect(decodeAgentWireBase64(encoded, 65)).toBeNull();
    }
    for (const [, encoded] of fourValidSpellings(bytes65)) {
      expect(decodeAgentWireBase64(encoded, 63)).toBeNull();
      expect(decodeAgentWireBase64(encoded, 64)).toBeNull();
      expect(decodeAgentWireBase64(encoded, 65)).toEqual(bytes65);
    }
    // 66 unpadded bytes is 88 chars — same length as padded 64 and padded 65.
    for (const [, encoded] of fourValidSpellings(bytes66)) {
      expect(decodeAgentWireBase64(encoded, 64)).toBeNull();
      expect(decodeAgentWireBase64(encoded, 65)).toBeNull();
      expect(decodeAgentWireBase64(encoded, 66)).toEqual(bytes66);
    }

    // 85-character (% 4 === 1) tail: Math.floor(85 * 3 / 4) === 63, never valid base64.
    const tail85 = "A".repeat(85);
    expect(decodeAgentWireBase64(tail85)).toBeNull();
    expect(decodeAgentWireBase64(tail85, 63)).toBeNull();
    expect(decodeAgentWireBase64(tail85, 64)).toBeNull();
    expect(decodeAgentWireBase64(tail85, 65)).toBeNull();
    expect(decodeAgentWireBase64(`${tail85}=`)).toBeNull();
    expect(decodeAgentWireBase64(`${tail85}==`)).toBeNull();

    // Non-positive and non-integer expectedBytes always fail closed.
    for (const badExpected of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(decodeAgentWireBase64("", badExpected)).toBeNull();
      expect(decodeAgentWireBase64("AAAA", badExpected)).toBeNull();
    }
  });

  it("returns null for 'A' without throwing", () => {
    expect(() => decodeAgentWireBase64("A")).not.toThrow();
    expect(decodeAgentWireBase64("A")).toBeNull();
  });

  it.each([
    ["3-char tail with double padding", "AAA=="],
    ["4-char tail with single padding", "AAAA="],
    ["4-char tail with double padding", "AAAA=="],
    ["2-char tail with partial padding", "AA="],
    ["2-char tail with triple padding", "AA==="],
    ["1-char tail (unpadded)", "A"],
    ["1-char tail with single padding", "A="],
    ["1-char tail with double padding", "A=="],
    ["5-char tail (% 4 === 1)", "AAAAA"],
    ["bare single padding", "="],
    ["bare double padding", "=="],
    ["misplaced interior padding", "AA=A"],
    ["concatenated padded blocks", "AA==AA=="],
    ["empty string", ""],
    ["trailing newline", "AA==\n"],
    ["leading newline", "\nAA=="],
    ["interior newline", "A\nA=="],
    ["trailing carriage return", "AA==\r"],
    ["leading carriage return", "\rAA=="],
    ["interior carriage return", "A\rA=="],
    ["trailing tab", "AA==\t"],
    ["leading tab", "\tAA=="],
    ["interior tab", "A\tA=="],
    ["leading space", " AA=="],
    ["trailing space", "AA== "],
    ["interior space", "A A=="],
    ["mixed alphabet (+ and -)", "+-"],
    ["mixed alphabet (- and +)", "-+"],
    ["mixed alphabet (_ and /)", "_/"],
    ["mixed alphabet (/ and _)", "/_"],
    ["mixed alphabet (+ and _) padded", "+_=="],
    ["mixed alphabet (- and /) padded", "-/=="],
    ["mixed alphabet in 64-byte payload", `+-${"A".repeat(84)}`],
    ["nonzero trailing bits (2-char tail unpadded)", withNonzeroTrailingBits("AA")],
    ["nonzero trailing bits (2-char tail padded)", `${withNonzeroTrailingBits("AA")}==`],
    ["nonzero trailing bits (3-char tail unpadded)", withNonzeroTrailingBits("AAA")],
    ["nonzero trailing bits (3-char tail padded)", `${withNonzeroTrailingBits("AAA")}=`],
    ["nonzero trailing bits (64-byte unpadded)", withNonzeroTrailingBits("A".repeat(86))],
    ["nonzero trailing bits (64-byte padded)", `${withNonzeroTrailingBits("A".repeat(86))}==`],
  ])("rejects malformed input: %s (%j)", (_label, input) => {
    expect(decodeAgentWireBase64(input)).toBeNull();
  });

  it("rejects non-string values", () => {
    for (const bad of [null, undefined, 123, {}, ["AA"]]) {
      expect(decodeAgentWireBase64(bad)).toBeNull();
      expect(decodeAgentWireBase64(bad, 1)).toBeNull();
    }
  });

  it.each([
    ["63-byte string when expecting 64", "A".repeat(84), 64],
    ["85-char tail when expecting 64", "A".repeat(85), 64],
    ["87-char string when expecting 64", "A".repeat(87), 64],
    ["89-char string when expecting 64", "A".repeat(89), 64],
    ["oversized string when expecting 64", "A".repeat(100_000), 64],
    ["empty string when expecting 64", "", 64],
    ["83-char string when expecting 63", "A".repeat(83), 63],
    ["85-char string when expecting 63", "A".repeat(85), 63],
    ["86-char string when expecting 65", "A".repeat(86), 65],
    ["89-char string when expecting 65", "A".repeat(89), 65],
    ["non-positive expectedBytes", "AAAA", 0],
    ["negative expectedBytes", "AAAA", -1],
    ["fractional expectedBytes", "AAAA", 1.5],
  ])("checks exact length before any regex or string copy when expectedBytes is given (%s)", (_label, input, expectedBytes) => {
    const testSpy = vi.spyOn(RegExp.prototype, "test");
    const replaceSpy = vi.spyOn(String.prototype, "replace");
    let decoded: Uint8Array | null;
    let testCalls: number;
    let replaceCalls: number;
    try {
      decoded = decodeAgentWireBase64(input, expectedBytes);
      testCalls = testSpy.mock.calls.length;
      replaceCalls = replaceSpy.mock.calls.length;
    } finally {
      testSpy.mockRestore();
      replaceSpy.mockRestore();
    }
    expect(decoded).toBeNull();
    expect(testCalls).toBe(0);
    expect(replaceCalls).toBe(0);
  });
});
