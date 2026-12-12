import { execFile } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  certifyInstanceKey, createAnchor, generateInstanceKey, instanceKeyFromSeed,
  rootFromSeed, verifyAnchor, verifyInstanceCert,
} from "../cli/pq-root.mjs";

const ROOT = Buffer.alloc(48, 7).toString("base64url");
const OTHER_ROOT = Buffer.alloc(48, 9).toString("base64url");
const ISSUER = "https://cert.example";
const NBF = 1796601600;
const EXP = NBF + 400 * 86400;
const CERT_TYPE = "passcontrol-instance-cert+jws";
const ROOT_ALG = "SLH-DSA-SHA2-128s";
const USES = [
  ["instance", "ML-DSA-44", "INSTANCE_PQ_SIGNING_KEY", 32, 1312],
  ["checkpoint", ROOT_ALG, "CHECKPOINT_SIGNING_KEY", 48, 32],
] as const;

const encode = (json: unknown) => Buffer.from(JSON.stringify(json)).toString("base64url");
const decode = (encoded: string) => JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
const input = (header: string, payload: string) => Buffer.from(`${header}.${payload}`, "ascii");
function compactParts(compact: string): [string, string, string] {
  const [header, payload, signature, ...extra] = compact.split(".");
  if (!header || !payload || !signature || extra.length) throw new Error("Expected three compact JWS parts.");
  return [header, payload, signature];
}
const exec = promisify(execFile);
const run = (args: string[], env: Record<string, string> = {}) =>
  exec(process.execPath, ["bin/passcontrol.mjs", ...args], {
    env: { ...process.env, PASSCONTROL_NO_UPDATE_CHECK: "1", NO_COLOR: "1", ...env },
  });

describe("PQ instance certificates", () => {
  let cert: string;
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  let options: { rootKey: ReturnType<typeof rootFromSeed>["root"]; rootThumbprint: string };
  let dir: string;
  let rootFile: string;
  let certFile: string;

  beforeAll(async () => {
    const { root, thumbprint } = rootFromSeed(ROOT);
    options = { rootKey: root, rootThumbprint: thumbprint };
    const { key } = instanceKeyFromSeed("instance", Buffer.alloc(32, 11).toString("base64url"));
    cert = certifyInstanceKey({ issuer: ISSUER, rootSeed: ROOT, key, use: "instance", nbf: NBF });
    const [encodedHeader, encodedClaims] = compactParts(cert);
    header = decode(encodedHeader);
    claims = decode(encodedClaims);
    dir = await mkdtemp(join(tmpdir(), "passcontrol-instance-cert-"));
    rootFile = join(dir, "root.json");
    certFile = join(dir, "instance.jws");
    await writeFile(rootFile, JSON.stringify(root));
    await writeFile(certFile, cert);
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it.each(USES)("generates and certifies a %s key with the exact wire members", (use, alg, _env, seedBytes, keyBytes) => {
    const { seed, key, thumbprint } = generateInstanceKey(use);
    expect(Buffer.from(seed, "base64url")).toHaveLength(seedBytes);
    expect(instanceKeyFromSeed(use, seed)).toEqual({ key, thumbprint });
    expect(key).toEqual({ kty: "AKP", alg, pub: expect.any(String) });
    expect(Buffer.from(key.pub, "base64url")).toHaveLength(keyBytes);
    expect(thumbprint).toBe(createHash("sha256")
      .update(JSON.stringify({ alg, kty: "AKP", pub: key.pub }))
      .digest("base64url"));

    const compact = certifyInstanceKey({ issuer: `${ISSUER}/`, rootSeed: ROOT, key, use, nbf: NBF });
    const [protectedHeader, payload] = compactParts(compact);
    expect(decode(protectedHeader)).toEqual({ alg: ROOT_ALG, typ: CERT_TYPE, kid: options.rootThumbprint });
    const expected = { v: 1, iss: ISSUER, key, kid: thumbprint, use, nbf: NBF, exp: EXP };
    expect(decode(payload)).toEqual(expected);
    expect(verifyInstanceCert(compact, { ...options, issuer: ISSUER, use, at: NBF }))
      .toEqual({ ok: true, claims: expected });
  });

  it("uses the current Unix second by default", () => {
    const before = Math.floor(Date.now() / 1000);
    const { key } = generateInstanceKey("checkpoint");
    const compact = certifyInstanceKey({ issuer: ISSUER, rootSeed: ROOT, key, use: "checkpoint" });
    const { nbf, exp } = decode(compactParts(compact)[1]);
    expect(nbf).toBeGreaterThanOrEqual(before);
    expect(nbf).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(exp).toBe(nbf + 400 * 86400);
  });

  // Re-sign changed JSON so the tests exercise each check with a valid signature.
  function resign(protectedHeader: object, payload: object, seed = ROOT) {
    const encodedHeader = encode(protectedHeader);
    const encodedClaims = encode(payload);
    const message = input(encodedHeader, encodedClaims);
    const { secretKey } = slh_dsa_sha2_128s.keygen(Buffer.from(seed, "base64url"));
    const signature = slh_dsa_sha2_128s.sign(message, secretKey);
    return `${message.toString("ascii")}.${Buffer.from(signature).toString("base64url")}`;
  }

  const corruptions: [string, () => string, RegExp][] = [
    ["wrong typ", () => resign({ ...header, typ: "passcontrol-pq-anchor+jws" }, claims), /typ/i],
    ["wrong header kid", () => resign({ ...header, kid: claims.kid }, claims), /protected.*key ID/i],
    ["wrong header alg", () => resign({ ...header, alg: "EdDSA" }, claims), /algorithm/i],
    ["signature under a different root", () => resign(header, claims, OTHER_ROOT), /signature/i],
    ["wrong payload kid", () => resign(header, { ...claims, kid: header.kid }), /thumbprint/i],
    ["wrong version", () => resign(header, { ...claims, v: 2 }), /version/i],
    ["invalid issuer", () => resign(header, { ...claims, iss: "http://cert.example" }), /issuer/i],
    ["invalid use", () => resign(header, { ...claims, use: "root" }), /use/i],
    ["algorithm does not match use", () => resign(header, { ...claims, use: "checkpoint" }), /algorithm.*use/i],
    ["extra header member", () => resign({ ...header, jku: ISSUER }, claims), /header.*members/i],
    ["missing header member", () => resign({ alg: header.alg, kid: header.kid }, claims), /header.*members/i],
    ["extra payload member", () => resign(header, { ...claims, extra: true }), /payload.*members/i],
    ["missing payload member", () => {
      const payload = { ...claims };
      delete payload.nbf;
      return resign(header, payload);
    }, /payload.*members/i],
    ["extra JWK member", () => resign(header, { ...claims, key: { ...(claims.key as object), x: "extra" } }), /public AKP JWK/i],
    ["crit present", () => resign({ ...header, crit: ["kid"] }, claims), /crit/i],
    ["incorrect lifetime", () => resign(header, { ...claims, exp: EXP + 1 }), /400 days/i],
    ["fractional timestamp", () => resign(header, { ...claims, nbf: NBF + 0.5 }), /integer Unix seconds/i],
    ["root key as checkpoint", () => resign(header, {
      ...claims, key: options.rootKey, kid: options.rootThumbprint, use: "checkpoint",
    }), /root.*checkpoint/i],
  ];
  it.each(corruptions)("refuses %s", (_label, malformed, reason) => {
    expect(verifyInstanceCert(malformed(), options)).toEqual({ ok: false, reason: expect.stringMatching(reason) });
  });

  it.each([
    [{ issuer: "https://elsewhere.example" }, /issuer/i],
    [{ use: "checkpoint" as const }, /use/i],
    [{ at: EXP }, /expired/i],
    [{ at: NBF - 1 }, /not yet valid/i],
    [{ at: NaN }, /integer Unix seconds/i],
    [{ rootThumbprint: "invalid" }, /root thumbprint/i],
    [{ rootKey: rootFromSeed(OTHER_ROOT).root }, /root.*thumbprint/i],
  ])("refuses a mismatch or invalid verifier input (%j)", (expectations, reason) => {
    expect(verifyInstanceCert(cert, { ...options, ...expectations }))
      .toEqual({ ok: false, reason: expect.stringMatching(reason) });
  });

  it("accepts the last valid second and leaves the time check to callers supplying at", () => {
    expect(verifyInstanceCert(cert, { ...options, at: EXP - 1 }).ok).toBe(true);
    expect(verifyInstanceCert(cert, options).ok).toBe(true);
  });

  it("refuses to certify an algorithm for the wrong use, or a root key as a checkpoint", () => {
    expect(() => certifyInstanceKey({ issuer: ISSUER, rootSeed: ROOT, key: options.rootKey, use: "instance" }))
      .toThrow(/algorithm.*use/i);
    expect(() => certifyInstanceKey({ issuer: ISSUER, rootSeed: ROOT, key: options.rootKey, use: "checkpoint" }))
      .toThrow(/root.*checkpoint/i);
  });

  it("keeps anchors and certificates disjoint, including their protected headers", () => {
    const anchor = createAnchor({
      issuer: ISSUER, rootSeed: ROOT, ed25519Seed: Buffer.alloc(32, 11).toString("base64url"), iat: NBF,
    });
    expect(verifyAnchor(anchor, { offline: true }).ok).toBe(true);
    expect(verifyAnchor(cert, { offline: true }).ok).toBe(false);
    expect(verifyInstanceCert(anchor, options).ok).toBe(false);
    const entry = anchor.signatures[1];
    expect(verifyInstanceCert(`${entry.protected}.${anchor.payload}.${entry.signature}`, options))
      .toEqual({ ok: false, reason: expect.stringMatching(/typ/i) });
    const [certHeader, , certSignature] = compactParts(cert);
    expect(verifyAnchor({
      ...anchor, signatures: [anchor.signatures[0], { protected: certHeader, signature: certSignature }],
    }, { offline: true })).toEqual({ ok: false, reason: expect.stringMatching(/protected header/i) });
  });

  it.skipIf(Number(process.versions.node.split(".")[0]) < 26 || process.env.PQ_CROSSCHECK === "off")("cross-checks the certificate and operational signatures with OpenSSL", () => {
    const [protectedHeader, payload, signature] = compactParts(cert);
    const rootPublic = createPublicKey({
      key: Buffer.concat([Buffer.from("3030300b0609608648016503040314032100", "hex"),
        Buffer.from(options.rootKey.pub, "base64url")]),
      format: "der", type: "spki",
    });
    const message = input(protectedHeader, payload);
    expect(verify(null, message, rootPublic, Buffer.from(signature, "base64url"))).toBe(true);

    const { key } = decode(payload);
    const instancePublic = createPublicKey({
      key: Buffer.concat([Buffer.from("30820532300b06096086480165030403110382052100", "hex"),
        Buffer.from(key.pub, "base64url")]),
      format: "der", type: "spki",
    });
    const { secretKey } = ml_dsa44.keygen(Buffer.alloc(32, 11));
    expect(verify(null, message, instancePublic, ml_dsa44.sign(message, secretKey))).toBe(true);
  });

  it.each(USES)("round trips a %s key through the CLI", async (use, _alg, envName) => {
    await expect(run(["keygen", "instance-key", "--use", use])).rejects.toMatchObject({
      code: 1, stdout: "", stderr: expect.stringContaining("--yes-print-secret"),
    });
    const { stdout } = await run(["keygen", "instance-key", "--use", use, "--yes-print-secret"]);
    const seed = stdout.match(new RegExp(`^  ${envName}=([A-Za-z0-9_-]+)$`, "m"))?.[1];
    expect(seed).toBeDefined();
    expect(stdout.split(seed!).length - 1).toBe(1);
    const { key, thumbprint } = instanceKeyFromSeed(use, seed!);
    expect(stdout).toContain(thumbprint);
    const jwk = stdout.match(/\{[\s\S]+\}/)?.[0];
    expect(jwk && JSON.parse(jwk)).toEqual(key);

    const keyFile = join(dir, `${use}-key.json`);
    const out = join(dir, `${use}-cli.jws`);
    await writeFile(keyFile, jwk!);
    const args = ["instance", "certify", "--issuer", ISSUER, "--key", keyFile, "--use", use, "--nbf", String(NBF)];
    const output = await run(use === "instance" ? [...args, "--out", out] : args, { PASSCONTROL_PQ_ROOT_SEED: ROOT });
    if (use === "instance") expect(output.stdout).toBe("");
    const compact = use === "instance" ? await readFile(out, "utf8") : output.stdout;
    if (use === "checkpoint") await writeFile(out, compact);
    expect(`${output.stdout}${output.stderr}${compact}`).not.toContain(ROOT);
    expect(verifyInstanceCert(compact.trim(), options)).toMatchObject({
      ok: true, claims: { key, kid: thumbprint, use, nbf: NBF, exp: EXP },
    });
    const verifyArgs = ["instance", "verify-cert", out, "--root-thumbprint", options.rootThumbprint,
      "--root-key", rootFile, "--issuer", ISSUER, "--at", String(NBF), "--use", use];
    await expect(run(verifyArgs)).resolves.toMatchObject({ stdout: expect.stringContaining("Certificate is valid") });
    await expect(run([...verifyArgs.slice(0, -1), use === "instance" ? "checkpoint" : "instance"]))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/certificate.*use/i) });
  });

  it("verify-cert checks validity now by default, and at --at when given", async () => {
    const base = ["instance", "verify-cert", certFile, "--root-thumbprint", options.rootThumbprint, "--root-key", rootFile];
    await expect(run([...base, "--at", String(EXP)])).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/expired/i) });
    await expect(run([...base, "--at", String(NBF - 1)])).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/not yet valid/i) });
    await expect(run([...base, "--at", String(EXP - 1)])).resolves.toMatchObject({ stdout: expect.stringContaining("Certificate is valid") });
    const now = Math.floor(Date.now() / 1000);
    const nowValid = now >= NBF && now < EXP;
    if (nowValid) await expect(run(base)).resolves.toMatchObject({ stdout: expect.stringContaining("Certificate is valid") });
    else await expect(run(base)).rejects.toMatchObject({ code: 1 });
  });

  it("refuses invalid CLI options as usage errors", async () => {
    for (const args of [
      ["keygen", "instance-key", "--use"],
      ["keygen", "instance-key", "--use", "instance", "--yes-print-secret=1"],
      ["keygen", "instance-key", "--use", "checkpoint", "--seed", "unused"],
      ["instance", "certify", "--issuer", ISSUER, "--key", rootFile, "--use", "checkpoint", "--nbf", "1.5"],
      ["instance", "verify-cert", certFile, "--root-key", rootFile, "--root-thumbprint", "invalid"],
      ["instance", "verify-cert", certFile, "--root-key", rootFile, "--root-thumbprint", options.rootThumbprint, "--at", "soon"],
    ]) {
      await expect(run(args)).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("Usage") });
    }
  });
});
