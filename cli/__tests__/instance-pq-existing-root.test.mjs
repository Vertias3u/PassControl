import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { generateRootKey, rootFromSeed, verifyInstanceCert } from "../pq-root.mjs";

// Cloud's root was made offline on 2026-12-07 and its anchor is published. The
// production working keys must be certified by THAT root, not a new one, so the
// ceremony takes the existing seed (hidden prompt or env, never argv), checks it
// against the expected public thumbprint, and never prints it.

const cli = fileURLToPath(new URL("../../bin/passcontrol.mjs", import.meta.url));
const issuer = "https://instance.example";
let cwd;
let envFile;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pc-pq-existing-root-"));
  envFile = join(cwd, "prod-pq.env");
});
afterEach(() => rmSync(cwd, { force: true, recursive: true }));

function run(seed, pin) {
  return spawnSync(process.execPath, [cli, "keygen", "instance-pq", "--issuer", issuer,
    "--existing-root", pin, "--write-env", envFile], {
    cwd, env: { ...process.env, PASSCONTROL_ISSUER: "", PASSCONTROL_PQ_ROOT_SEED: seed }, encoding: "utf8", timeout: 25_000,
  });
}

it("certifies new working keys with the existing root and never prints its seed", () => {
  const { seed, root, thumbprint } = generateRootKey();
  const result = run(seed, thumbprint);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout + result.stderr).not.toContain(seed);

  const env = parseEnv(readFileSync(envFile, "utf8"));
  expect(env.INSTANCE_ROOT_THUMBPRINT).toBe(thumbprint);
  expect(env.INSTANCE_PQ_SIGNING_KEY).toBeTruthy();
  expect(env.CHECKPOINT_SIGNING_KEY).toBeTruthy();
  expect(env.PASSCONTROL_PQ_ROOT_SEED).toBeUndefined();

  const sql = result.stdout;
  expect(sql.startsWith("insert into public.instance_keys")).toBe(true);
  expect(sql).toContain(`('${thumbprint}', '${root.alg}', 'root', '${root.pub}', null, 0, 0)`);
  const certs = [...sql.matchAll(/'(instance|checkpoint)', '[^']+', '([^']+)'/g)];
  expect(certs.map((m) => m[1]).sort()).toEqual(["checkpoint", "instance"]);
  for (const [, use, cert] of certs) {
    const nbf = Number(sql.match(new RegExp(`'${use}', '[^']+', '[^']+', (\\d+)`))[1]);
    expect(verifyInstanceCert(cert, { issuer, rootKey: root, rootThumbprint: thumbprint, use, at: nbf }).ok).toBe(true);
  }
});

it("refuses a seed that is not the expected root and changes nothing", () => {
  const expected = generateRootKey();
  const other = generateRootKey();
  writeFileSync(envFile, "KEEP=1\n");
  const result = run(other.seed, expected.thumbprint);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(/does not match/);
  expect(result.stdout + result.stderr).not.toContain(other.seed);
  expect(readFileSync(envFile, "utf8")).toBe("KEEP=1\n");
  expect(rootFromSeed(other.seed).thumbprint).not.toBe(expected.thumbprint);
});

it("refuses an --existing-root that is not a thumbprint", () => {
  const { seed } = generateRootKey();
  const result = run(seed, "not-a-thumbprint");
  expect(result.status).not.toBe(0);
});
