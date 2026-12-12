import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { instanceKeyFromSeed, rootFromSeed, verifyInstanceCert } from "../pq-root.mjs";

const cli = fileURLToPath(new URL("../../bin/passcontrol.mjs", import.meta.url));
const issuer = "https://instance.example";
let cwd;
let envFile;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pc-pq-ceremony-"));
  envFile = join(cwd, ".env.local");
  writeFileSync(envFile, '# existing\nVISA_SECRET=preserved\nINSTANCE_PQ_SIGNING_KEY=\n', { mode: 0o644 });
});
afterEach(() => rmSync(cwd, { force: true, recursive: true }));

function run(...flags) {
  return spawnSync(process.execPath, [cli, "keygen", "instance-pq", "--issuer", issuer, ...flags], {
    cwd, env: { ...process.env, PASSCONTROL_ISSUER: issuer }, encoding: "utf8", timeout: 25_000,
  });
}

it("creates private env settings and public SQL for both certificates in one ceremony", () => {
  const command = run("--yes-print-secret");
  expect(command.status).toBe(0);
  const output = command.stdout;
  const rootSeed = /PASSCONTROL_PQ_ROOT_SEED=([\w-]+)/.exec(command.stderr)?.[1];
  expect(Boolean(rootSeed)).toBe(true);
  expect(command.stderr.match(/PASSCONTROL_PQ_ROOT_SEED=/g)?.length).toBe(1);
  const { root, thumbprint } = rootFromSeed(rootSeed);
  const contents = readFileSync(envFile, "utf8");
  const env = parseEnv(contents);
  expect(env.INSTANCE_ROOT_THUMBPRINT).toBe(thumbprint);
  expect(env.VISA_SECRET).toBe("preserved");
  expect(contents).toContain("# existing");
  expect(contents.includes(rootSeed)).toBe(false);
  expect(output.includes(rootSeed)).toBe(false);
  expect(statSync(envFile).mode & 0o777).toBe(0o600);
  expect(output).toContain("insert into public.instance_keys");
  expect(output).toContain(`('${thumbprint}', '${root.alg}', 'root', '${root.pub}', null, 0, 0)`);
  const certRows = [...output.matchAll(/\('([\w-]+)', '([\w-]+)', '(instance|checkpoint)', '([\w-]+)', '([\w.-]+)', (\d+), (\d+)\)/g)];
  expect(certRows).toHaveLength(2);
  for (const [, kid, alg, use, pub, cert, nbf, exp] of certRows) {
    const seed = use === "instance" ? env.INSTANCE_PQ_SIGNING_KEY : env.CHECKPOINT_SIGNING_KEY;
    expect(output.includes(seed)).toBe(false);
    const derived = instanceKeyFromSeed(use, seed);
    expect(derived).toEqual({ key: { kty: "AKP", alg, pub }, thumbprint: kid });
    expect(verifyInstanceCert(cert, { rootKey: root, rootThumbprint: thumbprint, issuer, use, at: Number(nbf) }))
      .toMatchObject({ ok: true, claims: { kid, nbf: Number(nbf), exp: Number(exp) } });
  }
  expect(run("--yes-print-secret").status).not.toBe(0);
  expect(readFileSync(envFile, "utf8") === contents).toBe(true);
}, 30_000);

it("refuses non-terminal output without explicit opt-in before changing files", () => {
  const before = readFileSync(envFile, "utf8");
  const result = run();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("--yes-print-secret");
  expect(result.stdout + result.stderr).not.toContain("PASSCONTROL_PQ_ROOT_SEED=");
  expect(readFileSync(envFile, "utf8")).toBe(before);
});


it("provisions an explicit env file for a loopback issuer", () => {
  const local = "http://[::1]:3100";
  const target = join(cwd, ".env.docker");
  writeFileSync(target, `PASSCONTROL_ISSUER=${local}\n`);
  const result = spawnSync(process.execPath, [cli, "keygen", "instance-pq", "--issuer", local,
    "--write-env", target, "--yes-print-secret"], {
    cwd, env: { ...process.env, PASSCONTROL_ISSUER: local }, encoding: "utf8", timeout: 25_000,
  });
  expect(result.status).toBe(0);
  expect(Boolean(parseEnv(readFileSync(target, "utf8")).INSTANCE_ROOT_THUMBPRINT)).toBe(true);
  expect(Boolean(parseEnv(readFileSync(envFile, "utf8")).INSTANCE_ROOT_THUMBPRINT)).toBe(false);
  expect(result.stdout.startsWith("insert into public.instance_keys")).toBe(true);
}, 30_000);

// Node 26 reads --env-file from anywhere on its command line, including after the
// script: a missing file stops node before the CLI runs, an existing one is loaded
// into the CLI's environment. The ceremony's flag is therefore --write-env.
it("writes a new env file named with --write-env, even when it does not exist yet", () => {
  const local = "http://localhost:3000";
  const target = join(cwd, "fresh", "preview-pq.env");
  mkdirSync(join(cwd, "fresh"));
  const result = spawnSync(process.execPath, [cli, "keygen", "instance-pq", "--issuer", local,
    "--write-env", target, "--yes-print-secret"], {
    cwd, env: { ...process.env, PASSCONTROL_ISSUER: local }, encoding: "utf8", timeout: 25_000,
  });
  expect(result.status).toBe(0);
  expect(Boolean(parseEnv(readFileSync(target, "utf8")).INSTANCE_PQ_SIGNING_KEY)).toBe(true);
  expect(statSync(target).mode & 0o777).toBe(0o600);
}, 30_000);

it("refuses --env-file and names --write-env", () => {
  const target = join(cwd, ".env.docker");
  writeFileSync(target, "PASSCONTROL_ISSUER=http://localhost:3000\n");
  const result = spawnSync(process.execPath, [cli, "keygen", "instance-pq", "--issuer", "http://localhost:3000",
    "--env-file", target, "--yes-print-secret"], { cwd, encoding: "utf8", timeout: 25_000 });
  expect(result.status).not.toBe(0);
  expect(result.stderr + result.stdout).toContain("--write-env");
  expect(parseEnv(readFileSync(target, "utf8")).INSTANCE_PQ_SIGNING_KEY).toBeUndefined();
});
