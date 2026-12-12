import { describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import { createHash } from "node:crypto";
import { verifyReceipt } from "../sdk/verify";
import { signCompactJws, RECEIPT_TYP } from "../lib/crypto/jws";
import { createReceiptVerifier } from "../examples/verify-receipt/verify.mjs";

const issuer = "https://issuer.example";
function key(n: number) {
  const seed = new Uint8Array(32).fill(n);
  const x = Buffer.from(ed25519.getPublicKey(seed)).toString("base64url");
  const kid = createHash("sha256").update(JSON.stringify({ crv: "Ed25519", kty: "OKP", x })).digest("base64url");
  return { seed, jwk: { kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", x, kid } };
}
const old = key(1), current = key(2);
const claims = { iss: issuer, sub: "passport-expected", agid: "agent-expected", jti: "receipt-1", iat: 1700000000, ver: 1, res: { status: "ok", http: 200 }, msn: { id: "mission-expected", h: "hash-expected", d: "in" } };
const sign = (patch = {}, signer = current, kid = signer.jwk.kid) => signCompactJws({ seed: signer.seed, kid, typ: RECEIPT_TYP, claims: { ...claims, ...patch } });
function setup(maxAge = 300) {
  let now = 0;
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ keys: [current.jwk, old.jwk] }), { headers: { "cache-control": `public, max-age=${maxAge}` } }));
  const verifier = createReceiptVerifier({ issuer, fetch: fetcher, now: () => now, verifyReceipt });
  const expected = { sub: claims.sub, agid: claims.agid, authKind: "passport", mission: { id: claims.msn.id, hash: claims.msn.h } };
  return { verifier, expected, fetcher, advance: (ms: number) => { now += ms; } };
}
describe("receipt integration example", () => {
  it("accepts the expected receipt and preserves the raw JWS for re-verification", async () => {
    const { verifier, expected } = setup(); const raw = sign();
    expect(await verifier.verify(raw, expected)).toMatchObject({ raw, claims });
    await expect(verifier.verify(raw, expected)).resolves.toMatchObject({ raw });
  });
  it("rejects an unknown kid", async () => {
    const { verifier, expected } = setup();
    await expect(verifier.verify(sign({}, current, "unknown"), expected)).rejects.toThrow("unknown_key");
  });
  it("verifies a retired public key alongside the current key", async () => {
    const { verifier, expected } = setup();
    await expect(verifier.verify(sign({}, old), expected)).resolves.toMatchObject({ claims });
  });
  it("rejects a tampered payload", async () => {
    const { verifier, expected } = setup(); const parts = sign().split(".");
    parts[1] = Buffer.from(JSON.stringify({ ...claims, cost: 0 })).toString("base64url");
    await expect(verifier.verify(parts.join("."), expected)).rejects.toThrow("bad_signature");
  });
  it.each([{ sub: "someone-else" }, { agid: "someone-else" }])("rejects a foreign agent %j", async patch => {
    const { verifier, expected } = setup();
    await expect(verifier.verify(sign(patch), expected)).rejects.toThrow("agent");
  });
  it("detects duplicate jti after verification, scoped by issuer", async () => {
    const { verifier, expected } = setup(); const seen = new Set<string>();
    const insertOnce = async (id: string) => { if (seen.has(id)) return false; seen.add(id); return true; };
    await verifier.accept(sign(), expected, insertOnce);
    await expect(verifier.accept(sign(), expected, insertOnce)).rejects.toThrow("Duplicate");
  });
  it("expires the JWKS cache using the served max-age", async () => {
    const { verifier, expected, fetcher, advance } = setup(2);
    await verifier.verify(sign(), expected); await verifier.verify(sign(), expected);
    expect(fetcher).toHaveBeenCalledTimes(1); advance(2000);
    await verifier.verify(sign(), expected); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([{ iss: "https://foreign.example" }, { ver: 0 }, { ver: 6 }, { auth: { kind: "delegated" } }, { msn: { id: "other", h: "hash-expected", d: "in" } }])("rejects mismatched policy %j", async patch => {
    const { verifier, expected } = setup();
    await expect(verifier.verify(sign(patch), expected)).rejects.toThrow();
  });
  it("accepts direct-key identity only when explicitly expected", async () => {
    const { verifier, expected } = setup();
    const raw = sign({ ver: 2, sub: claims.agid, auth: { kind: "direct_key", kid: "credential-id", use: "use-id" } });
    await expect(verifier.verify(raw, expected)).rejects.toThrow();
    await expect(verifier.verify(raw, { ...expected, sub: claims.agid, authKind: "direct_key" })).resolves.toBeDefined();
  });
});
