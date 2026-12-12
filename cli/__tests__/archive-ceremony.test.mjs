import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { decodeJson } from "../pq-core.mjs";
import { rootFromSeed } from "../pq-root.mjs";
import { verifyReceipt } from "../verify.mjs";

const cli = fileURLToPath(new URL("../../bin/passcontrol.mjs", import.meta.url));
it("seals offline only with the configured root and never writes it to the artifact", async () => {
  const vector = JSON.parse(readFileSync("tests/fixtures/archive-seal.json", "utf8"));
  const payload = decodeJson(vector.seals.valid.split(".")[1]);
  const seed = Buffer.alloc(48, 14).toString("base64url");
  const directory = mkdtempSync(join(tmpdir(), "archive-ceremony-"));
  const output = join(directory, "seal.json");
  const args = ["instance", "seal-archive", "--issuer", vector.issuer, "--root", payload.root,
    "--leaf-count", "3", "--cutover", String(payload.cutover), "--ed25519-kids", payload.ed25519_kids.join(","), "--out", output];
  const run = (pin) => spawnSync(process.execPath, [cli, ...args], { cwd: directory, encoding: "utf8",
    env: { ...process.env, INSTANCE_ROOT_THUMBPRINT: pin, PASSCONTROL_PQ_ROOT_SEED: seed }, timeout: 15_000 });
  try {
    const bad = run(rootFromSeed(Buffer.alloc(48, 2).toString("base64url")).thumbprint);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/INSTANCE_ROOT_THUMBPRINT/);
    expect(existsSync(output)).toBe(false);
    const good = run(vector.pin);
    expect(good.status, good.stderr).toBe(0);
    const file = readFileSync(output, "utf8");
    expect(file + good.stdout + good.stderr).not.toContain(seed);
    const [header, claims] = JSON.parse(file).jws.split(".").map((part, i) => i < 2 ? decodeJson(part) : part);
    expect(header).toEqual({ alg: "SLH-DSA-SHA2-128s", typ: "passcontrol-archive-seal+jws", kid: vector.pin });
    expect(claims).toEqual(payload);
    expect(await verifyReceipt(vector.token, {
      issuer: vector.issuer, pinnedRoots: { [vector.issuer]: vector.pin }, requirePostQuantum: true,
      fetch: async () => Response.json(vector.jwks),
      archive: { seal: JSON.parse(file).jws, inclusion: vector.inclusion },
    })).toMatchObject({ ok: true, finality: "pq_final" });
    const evidenceFile = join(directory, "evidence.json");
    writeFileSync(evidenceFile, JSON.stringify({ seal: JSON.parse(file).jws, inclusion: vector.inclusion }));
    const keysOnly = join(directory, "keys-only.mjs");
    writeFileSync(keysOnly, `globalThis.fetch = async (url) => {
      if (String(url) !== ${JSON.stringify(vector.issuer + "/.well-known/jwks.json")}) throw new Error("unexpected lookup");
      return Response.json(${JSON.stringify(vector.jwks)});
    };`);
    const verified = spawnSync(process.execPath, ["--import", pathToFileURL(keysOnly).href, cli,
      "verify", "receipt", vector.token, "--issuer", vector.issuer, "--root-thumbprint", vector.pin,
      "--archive-proof", evidenceFile, "--require-post-quantum"], {
      cwd: directory, encoding: "utf8", timeout: 15_000,
    });
    expect(verified.status, verified.stdout + verified.stderr).toBe(0);
    expect(verified.stdout).toContain("Post-quantum final.");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);
