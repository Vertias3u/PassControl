import { execFile } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { ed25519 } from "@noble/curves/ed25519";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { publicJwk } from "@/lib/crypto/instanceKey";
import { createAnchor, generateRootKey, rootFromSeed, verifyAnchor } from "../cli/pq-root.mjs";
import type { Anchor } from "../cli/pq-root.mjs";

const ROOT = Buffer.alloc(48, 7).toString("base64url");
const ED = Buffer.alloc(32, 11).toString("base64url");
const ISSUER = "https://anchor.example";
const IAT = 1796601600;

const encode = (json: unknown) => Buffer.from(JSON.stringify(json)).toString("base64url");
const decode = (encoded: string) => JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
const input = (header: string, payload: string) => Buffer.from(`${header}.${payload}`, "ascii");
const changeByte = (encoded: string) => {
  const bytes = Buffer.from(encoded, "base64url");
  const last = bytes.length - 1;
  bytes[last] = bytes.readUInt8(last) ^ 1;
  return bytes.toString("base64url");
};

const exec = promisify(execFile);
const run = (args: string[], env: Record<string, string> = {}) =>
  exec(process.execPath, ["bin/passcontrol.mjs", ...args], {
    env: { ...process.env, PASSCONTROL_NO_UPDATE_CHECK: "1", NO_COLOR: "1", ...env },
  });

// Re-sign malformed claims and headers to exercise the verifier's format and
// key-binding checks even when the cryptographic signatures themselves are valid.
function resign(anchor: Anchor, index: 0 | 1) {
  const entry = anchor.signatures[index];
  const message = input(entry.protected, anchor.payload);
  const bytes = index === 0
    ? ed25519.sign(message, Buffer.from(ED, "base64url"))
    : slh_dsa_sha2_128s.sign(message, slh_dsa_sha2_128s.keygen(Buffer.from(ROOT, "base64url")).secretKey);
  entry.signature = Buffer.from(bytes).toString("base64url");
}

describe("PQ instance root and anchor", () => {
  let anchor: Anchor;
  let dir: string;
  let file: string;
  let jwks: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "passcontrol-anchor-"));
    anchor = createAnchor({ issuer: ISSUER, rootSeed: ROOT, ed25519Seed: ED, iat: IAT });
    file = join(dir, "anchor.json");
    jwks = join(dir, "jwks.json");
    await writeFile(file, JSON.stringify(anchor));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("generates a 48-byte backup and derives a stable public key and AKP thumbprint", () => {
    const { seed, root, thumbprint } = generateRootKey();
    expect(Buffer.from(seed, "base64url")).toHaveLength(48);
    expect(rootFromSeed(seed)).toEqual({ root, thumbprint });
    expect(root).toMatchObject({ kty: "AKP", alg: "SLH-DSA-SHA2-128s" });
    expect(Buffer.from(root.pub, "base64url")).toHaveLength(32);
    expect(thumbprint).toBe(createHash("sha256")
      .update(`{"alg":"SLH-DSA-SHA2-128s","kty":"AKP","pub":"${root.pub}"}`)
      .digest("base64url"));
  });

  it("round trips through the module and CLI using the server's receipt kid", async () => {
    const { kid } = publicJwk(ed25519.getPublicKey(Buffer.from(ED, "base64url")));
    expect(verifyAnchor(anchor, { offline: true })).toMatchObject({
      ok: true, claims: { iss: ISSUER, iat: IAT, ed25519_kid: kid },
    });
    const { stdout } = await run(["instance", "verify-anchor", file, "--offline"]);
    expect(stdout).toMatch(/does not prove/);
  });

  const corruptions: [string, (value: Anchor) => void][] = [
    ["payload bytes changed with the same claims", (a) => {
      a.payload = Buffer.concat([Buffer.from(a.payload, "base64url"), Buffer.from(" ")]).toString("base64url");
    }],
    ["Ed25519 signature changed", (a) => { a.signatures[0].signature = changeByte(a.signatures[0].signature); }],
    ["SLH-DSA signature changed", (a) => { a.signatures[1].signature = changeByte(a.signatures[1].signature); }],
    ["signature values swapped", (a) => {
      [a.signatures[0].signature, a.signatures[1].signature] =
        [a.signatures[1].signature, a.signatures[0].signature];
    }],
    ["extra top-level member", (a) => { Object.assign(a, { extra: true }); }],
    ["extra signature member", (a) => { Object.assign(a.signatures[0], { header: {} }); }],
    ["third signature", (a) => { a.signatures.push(a.signatures[0]); }],
    ["padded base64url", (a) => { a.payload += "="; }],
    ["nonzero base64url pad bits", (a) => {
      const signature = a.signatures[0].signature;
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      a.signatures[0].signature = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.slice(-1)) + 1];
    }],
  ];
  it.each(corruptions)("refuses %s", (_label, mutate) => {
    const malformed = structuredClone(anchor);
    mutate(malformed);
    expect(verifyAnchor(malformed, { offline: true }).ok).toBe(false);
  });

  it.each([
    { root_thumbprint: ROOT.slice(0, 43) },
    { ed25519_kid: ED },
    { extra: true },
    { statement: "An alternative statement." },
    { iat: IAT + 0.5 },
    { iss: "http://anchor.example" },
  ])("refuses signed malformed claims %j", (change) => {
    const malformed = structuredClone(anchor);
    const claims = { ...decode(malformed.payload), ...change };
    malformed.payload = encode(claims);
    malformed.signatures[0].protected = encode({
      ...decode(malformed.signatures[0].protected), kid: claims.ed25519_kid,
    });
    malformed.signatures[1].protected = encode({
      ...decode(malformed.signatures[1].protected), kid: claims.root_thumbprint,
    });
    resign(malformed, 0);
    resign(malformed, 1);
    expect(verifyAnchor(malformed, { offline: true }).ok).toBe(false);
  });

  const badHeaders = [
    [1, { kid: ED }],
    [0, { alg: "none" }],
    [1, { alg: "SLH-DSA-SHA2-128f" }],
    [0, { crit: ["unknown"] }],
  ] as const;
  it.each(badHeaders)("refuses signed malformed header %s %j", (index, change) => {
    const malformed = structuredClone(anchor);
    malformed.signatures[index].protected = encode({
      ...decode(malformed.signatures[index].protected), ...change,
    });
    resign(malformed, index);
    expect(verifyAnchor(malformed, { offline: true }).ok).toBe(false);
  });

  it("verifies with a matching JWKS and refuses a different x under the same kid", async () => {
    const claims = decode(anchor.payload);
    const key = { ...claims.ed25519, kid: claims.ed25519_kid };
    await writeFile(jwks, JSON.stringify({ keys: [key] }));
    await expect(run(["instance", "verify-anchor", file, "--jwks", jwks])).resolves.toMatchObject({
      stdout: expect.stringContaining("Anchor is valid"),
    });
    await writeFile(jwks, JSON.stringify({ keys: [{ ...key, x: ED }] }));
    await expect(run(["instance", "verify-anchor", file, "--jwks", jwks])).rejects.toMatchObject({
      code: 1, stderr: expect.stringMatching(/invalid.*JWKS/i),
    });
  });

  it.skipIf(process.env.PQ_CROSSCHECK === "off")("cross-checks pure SLH-DSA with OpenSSL in both directions", () => {
    const crosscheck = structuredClone(anchor);
    const { root } = decode(crosscheck.payload);
    const entry = crosscheck.signatures[1];
    const message = input(entry.protected, crosscheck.payload);
    const publicKey = createPublicKey({
      key: Buffer.concat([Buffer.from("3030300b0609608648016503040314032100", "hex"), Buffer.from(root.pub, "base64url")]),
      format: "der", type: "spki",
    });
    expect(verify(null, message, publicKey, Buffer.from(entry.signature, "base64url"))).toBe(true);

    const { secretKey } = slh_dsa_sha2_128s.keygen(Buffer.from(ROOT, "base64url"));
    // PKCS#8 AlgorithmIdentifier and OCTET STRING for the 64-byte SLH-DSA private key.
    const privateKey = createPrivateKey({
      key: Buffer.concat([Buffer.from("3052020100300b06096086480165030403140440", "hex"), secretKey]),
      format: "der", type: "pkcs8",
    });
    entry.signature = sign(null, message, privateKey).toString("base64url");
    expect(verifyAnchor(crosscheck, { offline: true }).ok).toBe(true);
  });

  it("writes a valid anchor without printing or persisting either env seed", async () => {
    const out = join(dir, "owned-anchor.json");
    const { stdout, stderr } = await run(["instance", "anchor", "--issuer", `${ISSUER}/`, "--out", out], {
      PASSCONTROL_PQ_ROOT_SEED: ROOT,
      INSTANCE_SIGNING_KEY: Buffer.from(ED, "base64url").toString("base64"),
    });
    const contents = await readFile(out, "utf8");
    expect(verifyAnchor(JSON.parse(contents), { offline: true })).toMatchObject({ ok: true, claims: { iss: ISSUER } });
    expect(stdout).toBe("");
    for (const secret of [ROOT, ED, Buffer.from(ED, "base64url").toString("base64")]) {
      for (const output of [stdout, stderr, contents]) expect(output).not.toContain(secret);
    }
  });

  it("checks the issuer JWKS on request and writes only after the check passes", async () => {
    const preload = join(dir, "mock-fetch.mjs");
    const out = join(dir, "issuer-check.json");
    const issuer = `${ISSUER}/deployment`;
    const { ed25519_kid: kid } = decode(anchor.payload);
    await writeFile(preload, `
      globalThis.fetch = async (url) => {
        if (url !== ${JSON.stringify(`${issuer}/.well-known/jwks.json`)}) throw new Error("Unexpected URL");
        return Response.json({ keys: [{ kty: "OKP", crv: "Ed25519", kid: process.env.TEST_PUBLISHED_KID }] });
      };
    `);
    const env = {
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      PASSCONTROL_PQ_ROOT_SEED: ROOT,
      INSTANCE_SIGNING_KEY: ED,
    };
    const args = ["instance", "anchor", "--issuer", issuer, "--check-issuer"];
    const { stdout } = await run(args, { ...env, TEST_PUBLISHED_KID: kid });
    expect(verifyAnchor(JSON.parse(stdout), { offline: true })).toMatchObject({ ok: true, claims: { iss: issuer } });

    await writeFile(out, "previous contents");
    await expect(run([...args, "--out", out], { ...env, TEST_PUBLISHED_KID: "different-kid" }))
      .rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("JWKS") });
    expect(await readFile(out, "utf8")).toBe("previous contents");
  });

  it("keeps invalid seeds out of anchor errors", async () => {
    const malformed = "invalid-test-seed";
    await expect(run(["instance", "anchor", "--issuer", ISSUER], {
      PASSCONTROL_PQ_ROOT_SEED: malformed, INSTANCE_SIGNING_KEY: ED,
    })).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.not.stringContaining(malformed) });
  });

  it("refuses redirected keygen unless explicitly confirmed and prints the seed once", async () => {
    await expect(run(["keygen", "instance-root"])).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("--yes-print-secret"),
    });
    const { stdout } = await run(["keygen", "instance-root", "--yes-print-secret"]);
    const seed = stdout.match(/PASSCONTROL_PQ_ROOT_SEED=([A-Za-z0-9_-]+)/)?.[1];
    expect(seed).toBeDefined();
    expect(stdout.split(seed!).length - 1).toBe(1);
    expect(stdout).toContain(rootFromSeed(seed!).root.pub);
  });

  it("returns usage exit code 2 for missing file or JWKS argument", async () => {
    for (const args of [[], [file, "--jwks"]]) {
      await expect(run(["instance", "verify-anchor", ...args])).rejects.toMatchObject({
        code: 2, stderr: expect.stringContaining("Usage"),
      });
    }
  });
});

// Without the issuer's published key list, an anchor only proves it agrees with
// itself: anyone can make a self-consistent anchor that NAMES passcontrol.vertias.eu
// with keys they generated. So the default must bind it to the issuer.
describe("verify-anchor binds the anchor to its issuer by default", () => {
  let dir: string;
  let real: Anchor;
  let forged: Anchor;
  let realFile: string;
  let forgedFile: string;
  let preload: string;
  let realJwks: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "passcontrol-anchor-issuer-"));
    real = createAnchor({ issuer: ISSUER, rootSeed: ROOT, ed25519Seed: ED, iat: IAT });
    // An attacker's anchor: same issuer name, their own Ed25519 and root keys.
    forged = createAnchor({
      issuer: ISSUER,
      rootSeed: Buffer.alloc(48, 9).toString("base64url"),
      ed25519Seed: Buffer.alloc(32, 13).toString("base64url"),
      iat: IAT,
    });
    realFile = join(dir, "real.json");
    forgedFile = join(dir, "forged.json");
    await writeFile(realFile, JSON.stringify(real));
    await writeFile(forgedFile, JSON.stringify(forged));
    const claims = decode(real.payload);
    realJwks = JSON.stringify({ keys: [{ ...claims.ed25519, kid: claims.ed25519_kid, use: "sig" }] });
    preload = join(dir, "mock-fetch.mjs");
    await writeFile(preload, `
      globalThis.fetch = async (url) => {
        if (process.env.TEST_NO_FETCH === "1") throw new Error("fetch must not be called");
        if (url !== process.env.TEST_JWKS_URL) throw new Error("Unexpected URL " + url);
        return new Response(process.env.TEST_JWKS, { headers: { "content-type": "application/json" } });
      };
    `);
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const withIssuer = (extra: Record<string, string> = {}) => ({
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    TEST_JWKS_URL: `${ISSUER}/.well-known/jwks.json`,
    TEST_JWKS: realJwks,
    ...extra,
  });

  it("module: refuses to call an anchor valid with no key list and no explicit offline", () => {
    // @ts-expect-error the type also forbids calling it without jwks or offline
    const result = verifyAnchor(real);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/issuer/i);
  });

  it("module: says whether the result is bound to the issuer", () => {
    expect(verifyAnchor(real, { offline: true })).toMatchObject({ ok: true, issuerBound: false });
    expect(verifyAnchor(real, { jwks: JSON.parse(realJwks) })).toMatchObject({ ok: true, issuerBound: true });
    expect(verifyAnchor(forged, { jwks: JSON.parse(realJwks) }).ok).toBe(false);
  });

  it("CLI: fetches the issuer's JWKS from the anchor's iss and accepts the real anchor", async () => {
    const { stdout } = await run(["instance", "verify-anchor", realFile], withIssuer());
    expect(stdout).toContain("Anchor is valid");
    expect(stdout).toContain(ISSUER);
  });

  it("CLI: fetches a loopback anchor's own JWKS over HTTP", async () => {
    const issuer = "http://localhost:3000";
    const file = join(dir, "loopback.json");
    await writeFile(file, JSON.stringify(createAnchor({ issuer, rootSeed: ROOT, ed25519Seed: ED, iat: IAT })));
    const jwks = issuer + "/.well-known/jwks.json";
    const { stdout } = await run(["instance", "verify-anchor", file], withIssuer({ TEST_JWKS_URL: jwks }));
    expect(stdout).toContain("Anchor is valid");
    await expect(run(["instance", "verify-anchor", file, "--jwks", "http://127.0.0.1:3000/.well-known/jwks.json"],
      withIssuer({ TEST_NO_FETCH: "1" }))).rejects.toMatchObject({ code: 1 });
  });

  it("CLI: refuses a forged anchor that names the issuer with someone else's keys", async () => {
    await expect(run(["instance", "verify-anchor", forgedFile], withIssuer())).rejects.toMatchObject({
      code: 1, stderr: expect.stringMatching(/invalid/i),
    });
  });

  it("CLI: refuses when the issuer's JWKS cannot be fetched", async () => {
    await expect(run(["instance", "verify-anchor", realFile], withIssuer({ TEST_JWKS_URL: "https://elsewhere.example/" })))
      .rejects.toMatchObject({ code: 1 });
  });

  it("CLI: --offline checks only self-consistency, says so, and fetches nothing", async () => {
    const { stdout, stderr } = await run(
      ["instance", "verify-anchor", forgedFile, "--offline"],
      withIssuer({ TEST_NO_FETCH: "1" }),
    );
    expect(`${stdout}${stderr}`).toMatch(/does not prove/i);
    expect(stdout).not.toContain("Anchor is valid.");
  });

  it("CLI: --offline with --jwks is a usage error", async () => {
    await expect(run(["instance", "verify-anchor", realFile, "--offline", "--jwks", realFile]))
      .rejects.toMatchObject({ code: 2 });
  });

  it("CLI: refuses a plain-http JWKS URL", async () => {
    await expect(run(["instance", "verify-anchor", realFile, "--jwks", "http://anchor.example/jwks.json"], withIssuer()))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/https/i) });
  });
});
