import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import * as sdk from "@/sdk/verify";
// @ts-expect-error The standalone CLI module is plain JavaScript.
import * as cli from "@/cli/verify.mjs";
// @ts-expect-error The standalone CLI module is plain JavaScript.
import { signArchiveSeal } from "@/cli/pq-root.mjs";
import { signCompactJws } from "@/lib/crypto/jws";

// The issuer check ignores trailing slashes; the sealed-cutover lookup must agree.
// Otherwise an Ed25519 receipt minted after the cutover (the forgery the archive
// exists to stop) passes by spelling its issuer "https://issuer//": trusted as the
// issuer, but not recognised as the pinned origin, so the cutover was never read.
const v = JSON.parse(readFileSync("tests/fixtures/archive-seal.json", "utf8"));
const seed = new Uint8Array(32).fill(9);
const kid = "S".repeat(42) + "A";
const edKey = { kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x: Buffer.from(ed25519.getPublicKey(seed)).toString("base64url") };
const claims = JSON.parse(Buffer.from(v.token.split(".")[1], "base64url").toString());
const seal = signArchiveSeal({ issuer: v.issuer, root: null, leafCount: 0, cutover: claims.iat - 100,
  ed25519Kids: [kid], pin: v.pin, rootSeed: Buffer.alloc(48, 14).toString("base64url") });
const fetch = async (input: RequestInfo | URL) => String(input).endsWith("/.well-known/passcontrol-archive-seal.json")
  ? Response.json({ jws: seal }) : Response.json({ keys: [...v.jwks.keys, edKey] });
const sign = (iss: string, iat = claims.iat) => signCompactJws({ seed, kid, typ: "passcontrol-receipt+jwt", claims: { ...claims, iss, iat } });
const verifiers = [
  ["SDK", (t: string) => sdk.verifyReceipt(t, { trustedIssuers: [v.issuer], pinnedRoots: { [v.issuer]: v.pin }, checkpoint: false, fetch })],
  ["CLI", (t: string) => cli.verifyReceipt(t, { issuer: v.issuer, pinnedRoots: { [v.issuer]: v.pin }, checkpoint: false, fetch })],
] as const;

for (const [name, verify] of verifiers) {
  it.each(["", "/", "//", "///"])(`${name} refuses a post-cutover Ed25519 receipt whose issuer ends in %j`, async suffix => {
    expect(await verify(sign(v.issuer + suffix))).toMatchObject({ ok: false, reason: "legacy_after_cutover" });
  });

  it(`${name} still accepts a pre-cutover Ed25519 receipt`, async () => {
    expect(await verify(sign(v.issuer, claims.iat - 200))).toMatchObject({ ok: true });
  });
}
