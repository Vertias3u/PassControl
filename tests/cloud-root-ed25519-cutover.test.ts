import { expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import cloudRoot from "@/cli/cloud-root.json";
import * as sdk from "@/sdk/verify";
import { signCompactJws } from "@/lib/crypto/jws";

// T0.3 pinned Cloud's post-quantum root in the verifiers. From then on an Ed25519
// artifact from Cloud is pre-cutover evidence: without the root-signed archive seal
// it must be refused, never accepted on the Ed25519 key alone.
const issuer = "https://passcontrol.vertias.eu";
const seed = new Uint8Array(32).fill(6);
const key = { kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: "ours",
  x: Buffer.from(ed25519.getPublicKey(seed)).toString("base64url") };
const now = Math.floor(Date.now() / 1000);

it("ships Cloud's root pin", () => {
  expect(cloudRoot).toEqual({ issuer, thumbprint: "bprpGtCrG6yWpSvYesfaP0Ixctc0sbq8JO2XWSM1ylM" });
});

it("refuses a hosted Ed25519 agent token when no archive seal is published", async () => {
  const token = signCompactJws({ seed, kid: "ours", typ: "passcontrol-agent+jwt",
    claims: { iss: issuer, sub: "passport", agid: "agent", own: null, aud: "door", iat: now, exp: now + 300, jti: "j", ver: 1 } });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) =>
    String(input).endsWith("/.well-known/jwks.json") ? Response.json({ keys: [key] }) : new Response("not found", { status: 404 }));
  const result = await sdk.verifyAgent(token, { audience: "door", fetch });
  expect(result).toEqual({ ok: false, reason: "archive_unavailable" });
});
