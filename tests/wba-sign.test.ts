import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import * as sdk from "@/sdk/index";
const privateKey = new Uint8Array(32).fill(17);
const passportId = Buffer.from(ed25519.getPublicKey(privateKey)).toString("base64url");
const issuer = "https://passcontrol.vertias.eu";
const thumb = Buffer.from(sha256(new TextEncoder().encode(JSON.stringify({ crv: "Ed25519", kty: "OKP", x: passportId })))).toString("base64url");
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z")); });
afterEach(() => vi.useRealTimers());
it("SDK signs the RFC signature base, with a dictionary member and all required parameters", async () => {
  const input = new Request("https://door.test:8443/path?a=1", { method: "POST", headers: { "x-keep": "yes" }, body: "payload" });
  const out = await sdk.signAgentRequest(input, { passportId, privateKey, issuer, expiresIn: 60 });
  const created = Math.floor(Date.now()/1000);
  const nonce = /;nonce="([A-Za-z0-9_-]+)"/.exec(out.headers.get("signature-input")!)![1]!;
  expect(nonce.length).toBeGreaterThanOrEqual(22);
  const params = `("@authority" "@method" "@target-uri" "signature-agent";key="pc");created=${created};expires=${created+60};keyid="${thumb}";alg="ed25519";tag="web-bot-auth";nonce="${nonce}"`;
  expect(out.headers.get("signature-input")).toBe(`pc=${params}`);
  expect(out.headers.get("signature-agent")).toBe(`pc="${issuer}/agents/${passportId}/keys"`);
  const base = `"@authority": door.test:8443\n"@method": POST\n"@target-uri": https://door.test:8443/path?a=1\n"signature-agent";key="pc": "${issuer}/agents/${passportId}/keys"\n"@signature-params": ${params}`;
  const wire = out.headers.get("signature")!;
  expect(wire).toMatch(/^pc=:[A-Za-z0-9+/]+={0,2}:$/);
  expect(ed25519.verify(Buffer.from(wire.slice(4,-1), "base64"), new TextEncoder().encode(base), ed25519.getPublicKey(privateKey))).toBe(true);
  expect(out.headers.get("x-keep")).toBe("yes"); expect(await out.text()).toBe("payload");
  expect(input.headers.has("signature")).toBe(false); expect(input.bodyUsed).toBe(false);
});
it("accepts canonical base64url private seeds and defaults to a short lifetime", async () => {
  const out = await sdk.signAgentRequest(new Request("https://door.test/"), { passportId, privateKey: Buffer.from(privateKey).toString("base64url"), issuer });
  expect(out.headers.get("signature-input")).toContain(`expires=${Math.floor(Date.now()/1000)+300}`);
});
it.each([0, -1, 1.5, Infinity, 301])("refuses invalid expiresIn %s", async expiresIn => {
  await expect(sdk.signAgentRequest(new Request("https://door.test/"), { passportId, privateKey, issuer, expiresIn })).rejects.toThrow();
});
it.each(["http://issuer.test", "https://ISSUER.test", "https://issuer.test/path", "https://xn--example.test", "https://іssuer.test"])("refuses noncanonical issuer %s", async issuer => {
  await expect(sdk.signAgentRequest(new Request("https://door.test/"), { passportId, privateKey, issuer })).rejects.toThrow();
});
it("refuses malformed key material and passport selectors", async () => {
  await expect(sdk.signAgentRequest(new Request("https://door.test/"), { passportId, privateKey: new Uint8Array(3), issuer })).rejects.toThrow();
  await expect(sdk.signAgentRequest(new Request("https://door.test/"), { passportId: "bad!", privateKey, issuer })).rejects.toThrow();
});
