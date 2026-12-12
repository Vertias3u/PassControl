import { fakeGateway, pqPassport } from "./support/pq-fake-gateway.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { describe, expect, it, vi } from "vitest";
import { checkDelegationChain, createDelegationLink, DELEGATION_TYP, delegationChainHash, verifyReceiptDelegation } from "../cli/delegation.mjs";
// @ts-expect-error plain ESM CLI module
import * as cli from "../cli/verify.mjs";
import { jwkThumbprint } from "@/lib/crypto/ed25519";
import { AGENT_TOKEN_TYP, RECEIPT_TYP, signCompactJws, verifyCompactJws } from "@/lib/crypto/jws";
import { verifyDelegationChain } from "@/lib/delegation/chain";
import { AGENT_DIRECTORY_MEDIA_TYPE, signAgentRequest, verifyAgentRequest } from "@/sdk/agent-request";
import { PassControl } from "@/sdk/passcontrol";
import * as sdk from "@/sdk/verify";

const issuer = "https://issuer.example";
const audience = "https://door.example";
const encode = (value: string | Uint8Array) =>
  Buffer.from(typeof value === "string" ? new TextEncoder().encode(value) : value).toString("base64url");
const seed = new Uint8Array(32).fill(17);
const workerSeed = new Uint8Array(32).fill(23);
const publicKey = ed25519.getPublicKey(seed);
const passport = encode(publicKey);
const worker = encode(ed25519.getPublicKey(workerSeed));
const jwk = { kty: "OKP", crv: "Ed25519", kid: jwkThumbprint(passport), x: passport };
const base64urlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const workerJwk = { ...jwk, kid: jwkThumbprint(worker), x: worker };
const jwks = (...keys: unknown[]) => vi.fn<typeof fetch>(async () => Response.json({ keys }));
const options = (fetchImpl = jwks(jwk)) => ({ issuer, trustedIssuers: [issuer], fetch: fetchImpl });
const header = { alg: "EdDSA", typ: RECEIPT_TYP, kid: jwk.kid };
const receiptClaims = { iss: issuer, ver: 1 };

function compact(protectedHeader: unknown, claims: unknown, key = seed) {
  const input = `${encode(JSON.stringify(protectedHeader))}.${encode(JSON.stringify(claims))}`;
  return `${input}.${encode(ed25519.sign(new TextEncoder().encode(input), key))}`;
}

const receipt = signCompactJws({ typ: RECEIPT_TYP, kid: jwk.kid, claims: receiptClaims, seed });

describe("F1 passport request directory selector", () => {
  it.each([
    ["other passport in the directory", passport, { ok: false, reason: "unknown_key" }],
    ["own passport", worker, { ok: true, passport: worker }],
  ] as const)("checks a key's own selector during rotation grace: %s", async (_label, selector, expected) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ keys: [jwk, workerJwk] }, {
      headers: { "content-type": AGENT_DIRECTORY_MEDIA_TYPE },
    }));
    const signed = await signAgentRequest(new Request(audience), { passportId: selector, privateKey: workerSeed, issuer });
    expect(await verifyAgentRequest(signed, { trustedIssuers: [issuer], fetch: fetchImpl })).toMatchObject(expected);
  });
});

const scope = [{ provider: "anthropic", models: ["claude-*", "~prefix"] }];
const now = Math.floor(Date.now() / 1000);
const firstClaims = {
  iss: passport, sub: worker, aud: issuer, jti: "parent-link-00001",
  iat: now - 60, exp: now + 60, dep: 1, max: 2, scope, cap: 100,
};
const delegationHeader = { alg: "EdDSA", typ: DELEGATION_TYP };
const firstLink = (claims: Record<string, unknown> = {}) => compact(delegationHeader, { ...firstClaims, ...claims });
function twoLinks(claims: Record<string, unknown>) {
  const parent = firstLink();
  const child = createDelegationLink({
    signerPrivateKey: encode(workerSeed), workerPublicKey: passport, audience: issuer,
    scope: [{ provider: "anthropic", models: ["claude-haiku"] }], capMicrocents: 50,
    ttlSeconds: 30, nowMs: now * 1000, parentChain: [parent], jti: "child-link-000001",
  });
  const payload = JSON.parse(Buffer.from(child.split(".")[1]!, "base64url").toString("utf8"));
  return [parent, compact(delegationHeader, { ...payload, ...claims }, workerSeed)];
}

describe("F2 strict delegation keys and signatures", () => {
  it.each([
    ["small-order subject", encode(Uint8Array.of(1, ...new Uint8Array(31)))],
    ["noncanonical subject encoding", worker.slice(0, -1) + base64urlAlphabet[base64urlAlphabet.indexOf(worker.at(-1)!) + 1]],
  ])("rejects a link signed by the root with a %s", (_label, sub) => {
    expect(checkDelegationChain({ chain: [firstLink({ sub })], rootPassportId: passport, nowSeconds: now }))
      .toEqual({ ok: false, reason: "malformed" });
  });

  it("requests strict Ed25519 verification for delegation links", () => {
    // Every Ed25519 check goes through cli/ed25519-verification.mjs (the registry
    // drift test enforces it), which decodes R and A strictly (zip215 = false) and
    // checks the cofactorless equation; tests/ed25519-cofactorless.test.ts proves the rest.
    const spy = vi.spyOn(ed25519.Point, "fromHex");
    try {
      expect(checkDelegationChain({ chain: [firstLink()], rootPassportId: passport, nowSeconds: now }).ok).toBe(true);
      expect(spy).toHaveBeenCalledWith(publicKey, false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("F3 delegation chain rules", () => {
  it.each([
    ["matching literal", "anthropic", "claude-haiku", true],
    ["identical wildcard", "anthropic", "claude-*", true],
    ["identical tilde pattern", "anthropic", "~prefix", true],
    ["narrower wildcard", "anthropic", "claude-h*", false],
    ["different model", "anthropic", "gpt-4", false],
    ["different provider", "openai", "claude-haiku", false],
    ["line terminator", "anthropic", "claude-\nhaiku", false],
  ] as const)("agrees with the server on scope narrowing: %s", (_label, provider, model, allowed) => {
    const chain = twoLinks({ scope: [{ provider, models: [model] }] });
    const server = verifyDelegationChain({ chain, root: { passportId: passport, scope, expiresAtSeconds: null }, audience: issuer, nowSeconds: now });
    const expected = allowed ? { ok: true } : { ok: false, reason: "scope" };
    expect(server).toMatchObject(expected);
    expect(checkDelegationChain({ chain, rootPassportId: passport, nowSeconds: now })).toMatchObject(expected);
  });

  it.each([
    ["null root scope", 1, { scope: null }, "malformed"],
    ["invalid child scope", 2, { scope: [{ provider: "Anthropic", models: ["claude-*"] }] }, "malformed"],
    ["unbounded model glob", 2, { scope: [{ provider: "anthropic", models: ["a*b*c*d*e*"] }] }, "malformed"],
    ["non-string ID", 1, { jti: ["parent-link-00001"] }, "malformed"],
    ["session ID", 1, { jti: "ses_00000000000000" }, "malformed"],
    ["mission ID", 1, { jti: "msn_00000000000000" }, "malformed"],
    ["repeated ID", 2, { jti: firstClaims.jti }, "malformed"],
    ["non-string audience", 1, { aud: [issuer] }, "malformed"],
    ["different child audience", 2, { aud: audience }, "audience"],
  ] as const)("rejects %s", (_label, position, overrides, reason) => {
    const chain = position === 1 ? [firstLink(overrides)] : twoLinks(overrides);
    expect(verifyDelegationChain({ chain, root: { passportId: passport, scope, expiresAtSeconds: null }, audience: issuer, nowSeconds: now }))
      .toEqual({ ok: false, reason });
    expect(checkDelegationChain({ chain, rootPassportId: passport, nowSeconds: now })).toEqual({ ok: false, reason });
  });

  it.each([
    ["expired", { iat: now - 120, exp: now - 60 }],
    ["issued in the future", { iat: now + 120, exp: now + 180 }],
  ] as const)("uses the current time by default: %s", (_label, claims) => {
    const chain = [firstLink(claims)];
    expect(checkDelegationChain({ chain, rootPassportId: passport })).toEqual({ ok: false, reason: "expiry" });
  });

  it("allows explicit historical verification and keeps receipt verification historical", () => {
    const chain = [firstLink({ iat: now - 120, exp: now - 60 })];
    expect(checkDelegationChain({ chain, rootPassportId: passport, nowSeconds: null }).ok).toBe(true);
    expect(verifyReceiptDelegation({
      sub: passport, iss: issuer,
      auth: { kind: "delegated", act: worker, dlg: firstClaims.jti, dep: 1, ch: delegationChainHash(chain) },
    }, chain).ok).toBe(true);
  });
});

describe("F4 version and receipt claim gates", () => {
  it.each([undefined, null, "6", "v6", [99], 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((ver) => ({ ver })))
    ("rejects malformed receipt version $ver in both clients", async ({ ver }) => {
      const artifact = compact(header, { iss: issuer, ver });
      for (const verifier of [cli, sdk]) {
        expect.soft(await verifier.verifyReceipt(artifact, options())).toEqual({ ok: false, reason: "malformed" });
      }
    });

  it("rejects a future receipt version", async () => {
    for (const verifier of [cli, sdk]) {
      expect.soft(await verifier.verifyReceipt(compact(header, { iss: issuer, ver: 7 }), options()))
        .toEqual({ ok: false, reason: "unsupported_version" });
      expect.soft(await verifier.verifyReceipt(compact(header, { iss: issuer, ver: 6 }), options()))
        .toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("uses the agent-token ceiling independently of the receipt ceiling", async () => {
    for (const [ver, expected] of [
      [1, { ok: true }],
      [2, { ok: false, reason: "malformed" }],
      [3, { ok: false, reason: "unsupported_version" }],
    ] as const) {
      const token = compact({ ...header, typ: AGENT_TOKEN_TYP }, { iss: issuer, aud: audience, ver, exp: now + 600 });
      for (const verifier of [cli, sdk]) {
        expect.soft(await verifier.verifyAgentToken(token, { ...options(), audience })).toMatchObject(expected);
      }
    }
  });

  it("rejects gateway ending claims outside receipt version 4", async () => {
    const artifact = compact(header, { ...receiptClaims, auth: { kind: "gateway_ending" } });
    for (const verifier of [cli, sdk]) {
      expect.soft(await verifier.verifyReceipt(artifact, options())).toEqual({ ok: false, reason: "claims" });
    }
  });
});

describe("F5 strict compact JWS and malformed inputs", () => {
  it("requests strict Ed25519 verification on all three compact JWS paths", async () => {
    const spy = vi.spyOn(ed25519.Point, "fromHex");
    try {
      expect(await sdk.verifyReceipt(receipt, options())).toMatchObject({ ok: true });
      expect(await cli.verifyReceipt(receipt, options())).toMatchObject({ ok: true });
      expect(verifyCompactJws(receipt, publicKey)).not.toBeNull();
      // Each of the three paths decodes its key strictly once per verification.
      const strictKeyDecodes = spy.mock.calls.filter(([bytes, zip215]) =>
        zip215 === false && bytes instanceof Uint8Array && bytes.length === 32 &&
        bytes.every((b, i) => b === publicKey[i]));
      expect(strictKeyDecodes.length).toBeGreaterThanOrEqual(3);
      expect(spy.mock.calls.some(([, zip215]) => zip215 === true)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects a valid key published with a noncanonical JWK encoding", async () => {
    const padded = { ...jwk, x: jwk.x + "=" };
    for (const verifier of [cli, sdk]) {
      expect.soft(await verifier.verifyReceipt(receipt, options(jwks(padded)))).toMatchObject({ ok: false });
    }
  });

  it("rejects a small-order key before attempting JWS signature verification", async () => {
    const smallOrder = Uint8Array.of(1, ...new Uint8Array(31));
    const spy = vi.spyOn(ed25519, "verify");
    try {
      expect(await sdk.verifyReceipt(receipt, options(jwks({ ...jwk, x: encode(smallOrder) })))).toMatchObject({ ok: false });
      expect(await cli.verifyReceipt(receipt, options(jwks({ ...jwk, x: encode(smallOrder) })))).toMatchObject({ ok: false });
      expect(verifyCompactJws(receipt, smallOrder)).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["null header", compact(null, receiptClaims)],
    ["array header", compact([], receiptClaims)],
    ["null claims", compact(header, null)],
    ["array claims", compact(header, [])],
    ["invalid signature segment", receipt.replace(/[^.]+$/, "!")],
    ["wrong signature length", receipt.replace(/[^.]+$/, "AQ")],
    ["noncanonical signature encoding", receipt + "="],
  ])("returns malformed for %s", async (_label, artifact) => {
    expect.soft(await sdk.verifyReceipt(artifact, options())).toEqual({ ok: false, reason: "malformed" });
    expect.soft(await cli.verifyReceipt(artifact, options())).toEqual({ ok: false, reason: "malformed" });
    expect.soft(verifyCompactJws(artifact, publicKey)).toBeNull();
  });
});

describe("F6 compact JWS headers, key metadata and rotation", () => {
  it.each([{ crit: ["exp"] }, { b64: false }, { b64: true }])("refuses unsupported protected header %j", async (extra) => {
    const artifact = compact({ ...header, ...extra }, receiptClaims);
    for (const verifier of [cli, sdk]) {
      expect.soft(await verifier.verifyReceipt(artifact, options())).toEqual({ ok: false, reason: "bad_signature" });
    }
    expect.soft(verifyCompactJws(artifact, publicKey)).toBeNull();
  });

  it.each([{ alg: "RS256" }, { alg: "" }, { use: "enc" }, { use: null }])("refuses JWK metadata %j", async (extra) => {
    for (const verifier of [cli, sdk]) {
      expect.soft(await verifier.verifyReceipt(receipt, options(jwks({ ...jwk, ...extra })))).toEqual({ ok: false, reason: "unknown_key" });
    }
  });

  it("continues to verify legacy receipts without a kid", async () => {
    const artifact = compact({ alg: "EdDSA", typ: RECEIPT_TYP }, receiptClaims);
    for (const verifier of [cli, sdk]) {
      expect.soft(await verifier.verifyReceipt(artifact, options())).toMatchObject({ ok: true });
    }
    expect(verifyCompactJws(artifact, publicKey)).not.toBeNull();
  });

  it("revalidates cached keys once and verifies a receipt from the rotated key", async () => {
    const fetchImpl = jwks(jwk);
    const jwksCache = new Map([[issuer, [workerJwk]]]);
    expect(await cli.verifyReceipt(receipt, { ...options(fetchImpl), jwksCache })).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${issuer}/.well-known/jwks.json`, { cache: "no-cache" });
    expect(jwksCache.get(issuer)).toEqual([jwk]);
  });

  it("retries at most once and preserves unknown_key when revalidation fails", async () => {
    const fetchImpl = jwks(workerJwk).mockRejectedValueOnce(new Error("offline"));
    const jwksCache = new Map([[issuer, [workerJwk]]]);
    expect(await cli.verifyReceipt(receipt, { ...options(fetchImpl), jwksCache })).toEqual({ ok: false, reason: "unknown_key" });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${issuer}/.well-known/jwks.json`, { cache: "no-cache" });
  });
});

describe("F7 passport exchange redirects and purpose", () => {
  it.each(["challenge", "delegated"] as const)("SDK stops a redirect from the %s exchange", async (purpose) => {
    const refusal = () => new Response(null, { status: 307, headers: { location: audience } });
    const fake = fakeGateway({ onChallenge: refusal });
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => purpose === "delegated" ? refusal() : fake.transport(url, init));
    const client = purpose === "delegated"
      ? PassControl.fromDelegation({ gateway: issuer, chain: [firstLink()], workerPrivateKey: encode(workerSeed), fetch: fetchImpl })
      : new PassControl({ gateway: issuer, ...pqPassport(), fetch: fetchImpl });
    await expect(client.getVisa()).rejects.toThrow(/challenge failed.*307/i);
    expect(fetchImpl).toHaveBeenLastCalledWith(`${issuer}/api/auth/${purpose}`, expect.objectContaining({ redirect: "manual" }));
    expect(fetchImpl).toHaveBeenCalledTimes(purpose === "delegated" ? 1 : 2);
  });

  it("CLI call sends a signed challenge purpose and stops a redirect", () => {
    const credentials = pqPassport();
    const helper = new URL("./support/pq-fake-gateway.mjs", import.meta.url).href;
    const stub = `import { fakeGateway, isPqAuthRequest } from ${JSON.stringify(helper)};
    const fake = fakeGateway({ onChallenge: (request, claims) => {
      console.log(JSON.stringify({ redirect: request.redirect, passId: claims.pass_id, purpose: claims.purpose }));
      return new Response(null, { status: 307, headers: { location: '${audience}' } });
    } });
    globalThis.fetch = async (url, init) => {
      if (!isPqAuthRequest(url)) throw new Error('Unexpected request: ' + url);
      return fake.transport(url, init);
    };`;
    const dir = mkdtempSync(join(tmpdir(), "pc-client-exchange-"));
    try {
      const result = spawnSync(process.execPath, [
        "--import", `data:text/javascript;base64,${Buffer.from(stub).toString("base64")}`,
        new URL("../bin/passcontrol.mjs", import.meta.url).pathname, "call", "--provider", "anthropic",
      ], {
        cwd: dir, encoding: "utf8", timeout: 10_000,
        env: {
          NODE_ENV: "test", PATH: process.env.PATH, XDG_CONFIG_HOME: dir, NO_COLOR: "1",
          PASSCONTROL_FORCE_INSTALLED: "1", PASSCONTROL_GATEWAY: issuer, PASSCONTROL_KEY_STORAGE: "file",
          PASSPORT_ID: credentials.passportId, PASSPORT_SECRET: credentials.passportSecret,
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("307");
      const line = result.stdout.split("\n").find((output) => output.startsWith("{"));
      expect(line, result.stdout + result.stderr).toBeDefined();
      const proof = JSON.parse(line!);
      expect(proof).toMatchObject({ redirect: "manual", purpose: "challenge" });
      expect(proof.passId).toMatch(/^pass1\./);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
