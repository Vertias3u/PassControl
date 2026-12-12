import { pqPassport } from "./support/pq-fake-gateway.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain CLI module
import { saveNewPassportKey, resolvePassportKey } from "../cli/passport-key-store.mjs";

afterEach(() => vi.unstubAllEnvs());

const secret = "test-private-key";
function fixture() {
  const values: Record<string, string>[] = [];
  const store = { name: "fake OS store", write: vi.fn(() => ({ ok: true })), read: vi.fn(() => ({ ok: true, secret })).mockReturnValueOnce({ ok: false, secret: "" }), delete: vi.fn() };
  const commitConfig = vi.fn((v: Record<string, string>) => { values.push(v); });
  const warn = vi.fn();
  return { store, values, commitConfig, warn };
}

describe("new passport key custody", () => {
  it("defaults to OS storage and commits only after verified readback", () => {
    const f = fixture();
    saveNewPassportKey({ passportId: "id", secret, env: {}, ...f });
    expect(f.store.write).toHaveBeenCalledWith("id", secret);
    expect(f.store.read).toHaveBeenCalledWith("id");
    expect(f.values).toEqual([{ PASSPORT_ID: "id", PASSPORT_SECRET: "", PASSPORT_KEY_STORAGE: "os" }]);
    expect(f.store.read.mock.invocationCallOrder[0]!).toBeLessThan(f.commitConfig.mock.invocationCallOrder[0]!);
    expect(f.warn).not.toHaveBeenCalled();
  });
  it("falls back to a file with one actionable message when the store is unavailable", () => {
    const f = fixture();
    f.store.write.mockReturnValue({ ok: false });
    saveNewPassportKey({ passportId: "id", secret, env: {}, ...f });
    expect(f.values).toEqual([{ PASSPORT_ID: "id", PASSPORT_SECRET: secret, PASSPORT_KEY_STORAGE: "" }]);
    expect(f.warn).toHaveBeenCalledTimes(1);
    expect(f.warn.mock.calls[0]![0]).toMatch(/file.*passcontrol key migrate --to os/u);
    expect(f.warn.mock.calls[0]![0]).not.toContain(secret);
  });
  it("keeps a file copy after a partial OS write with mismatched readback", () => {
    const f = fixture();
    f.store.read.mockReturnValue({ ok: true, secret: "wrong" });
    saveNewPassportKey({ passportId: "id", secret, env: {}, ...f });
    expect(f.values[0]!.PASSPORT_SECRET).toBe(secret);
    expect(f.values[0]!.PASSPORT_KEY_STORAGE).toBe("");
  });
  it("honours the explicit file opt-out without accessing the OS store", () => {
    const f = fixture();
    saveNewPassportKey({ passportId: "id", secret, env: { PASSCONTROL_KEY_STORAGE: "file" }, ...f });
    expect(f.store.write).not.toHaveBeenCalled();
    expect(f.store.read).not.toHaveBeenCalled();
    expect(f.values[0]!.PASSPORT_SECRET).toBe(secret);
  });
  it("strict mode refuses a file write when OS storage fails", () => {
    const f = fixture();
    f.store.write.mockReturnValue({ ok: false });
    expect(() => saveNewPassportKey({ passportId: "id", secret, env: { PASSCONTROL_KEY_STRICT: "1" }, ...f })).toThrow(/strict.*file/iu);
    expect(f.commitConfig).not.toHaveBeenCalled();
  });
  it("strict mode refuses a partial OS write without ever committing a file secret", () => {
    const f = fixture();
    f.store.read.mockReturnValue({ ok: true, secret: "wrong" });
    expect(() => saveNewPassportKey({ passportId: "id", secret, env: { PASSCONTROL_KEY_STRICT: "1" }, ...f })).toThrow(/strict/iu);
    expect(f.commitConfig).not.toHaveBeenCalled();
  });
  it.each([false, true])("surfaces config commit errors without plaintext retry (strict %s)", (strict) => {
    const f = fixture();
    const error = new Error("EACCES: config write denied");
    f.commitConfig.mockImplementation(() => { throw error; });
    expect(() => saveNewPassportKey({ passportId: "id", secret, env: strict ? { PASSCONTROL_KEY_STRICT: "1" } : {}, ...f })).toThrow(error);
    expect(f.store.write).toHaveBeenCalledWith("id", secret);
    expect(f.store.read).toHaveBeenCalledTimes(2);
    expect(f.store.read.mock.invocationCallOrder[1]!).toBeLessThan(f.commitConfig.mock.invocationCallOrder[0]!);
    expect(f.commitConfig).toHaveBeenCalledTimes(1);
    expect(f.commitConfig).toHaveBeenCalledWith({ PASSPORT_ID: "id", PASSPORT_SECRET: "", PASSPORT_KEY_STORAGE: "os" });
    expect(f.store.delete).toHaveBeenCalledWith("id");
    expect(f.warn).not.toHaveBeenCalled();
  });
  it("preserves a pre-existing OS item on config commit failure", () => {
    const f = fixture();
    f.store.read.mockReset().mockReturnValue({ ok: true, secret });
    f.commitConfig.mockImplementation(() => { throw new Error("disk full"); });
    expect(() => saveNewPassportKey({ passportId: "id", secret, env: {}, ...f })).toThrow(/disk full/);
    expect(f.store.delete).not.toHaveBeenCalled();
    expect(f.commitConfig).toHaveBeenCalledTimes(1);
  });
  it("reads strict mode from the operator environment", () => {
    vi.stubEnv("PASSCONTROL_KEY_STRICT", "1");
    expect(resolvePassportKey({ passportId: "id", fileSecret: secret }).secret).toBe("");
  });
  it("strict mode overrides the file opt-out", () => {
    const f = fixture();
    expect(() => saveNewPassportKey({ passportId: "id", secret, env: { PASSCONTROL_KEY_STRICT: "1", PASSCONTROL_KEY_STORAGE: "file" }, ...f })).toThrow(/strict/iu);
    expect(f.commitConfig).not.toHaveBeenCalled();
  });
});

describe("strict passport resolution", () => {
  it("refuses file fallback on OS read failure", () => {
    const store = { name: "fake OS", read: vi.fn(() => ({ ok: false })) };
    const result = resolvePassportKey({ passportId: "id", fileSecret: secret, storageMarker: "os", strict: true, store });
    expect(result.secret).toBe("");
    expect(result.storage.available).toBe(false);
    expect(result.storage.message).toMatch(/strict.*file/iu);
  });
  it.each([false, true])("refuses a file-only key including explicit environment precedence (%s)", (preferFileSecret) => {
    const result = resolvePassportKey({ passportId: "id", fileSecret: secret, strict: true, preferFileSecret });
    expect(result.secret).toBe("");
    expect(result.storage.message).toMatch(/strict/iu);
  });
  it("strict off preserves file fallback exactly", () => {
    const store = { name: "fake OS", read: () => ({ ok: false }) };
    const result = resolvePassportKey({ passportId: "id", fileSecret: secret, storageMarker: "os", strict: false, store });
    expect(result.secret).toBe(secret);
    expect(result.storage).toMatchObject({ tier: 0, available: true, fallback: true });
  });
  it("strict mode still reads a verified OS key ahead of an environment file secret", () => {
    const store = { name: "fake OS", read: () => ({ ok: true, secret: "os-key" }) };
    expect(resolvePassportKey({ passportId: "id", fileSecret: secret, storageMarker: "os", preferFileSecret: true, strict: true, store }).secret).toBe("os-key");
  });
});

describe("key status strict mode", () => {
  it.each(["0", "1"])("shows strict=%s without migrating an existing file key", async (strict) => {
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-key-status-"));
    const file = path.join(dir, ".passcontrol");
    const original = `PASSPORT_ID=id\nPASSPORT_SECRET=${secret}\n`;
    fs.writeFileSync(file, original, { mode: 0o600 });
    try {
      const result = spawnSync(process.execPath, [path.resolve("bin/passcontrol.mjs"), "key", "status"], {
        cwd: dir, encoding: "utf8", timeout: 20_000,
        env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, NO_COLOR: "1", PASSCONTROL_NO_UPDATE_CHECK: "1", PASSCONTROL_KEY_STRICT: strict },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(new RegExp(`Strict mode:\\s+${strict === "1" ? "on" : "off"}`));
      expect(result.stdout).not.toContain(secret);
      expect(fs.readFileSync(file, "utf8")).toBe(original);
      if (strict === "1") expect(result.stdout).toMatch(/file keys are refused/u);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("init with an existing file key", () => {
  it("strict mode preserves the file when blank input cannot resolve its existing key", async () => {
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-key-init-"));
    const file = path.join(dir, ".passcontrol");
    const { passportId, passportSecret } = pqPassport();
    const original = `PASSPORT_ID=${passportId}\nPASSPORT_SECRET=${passportSecret}\n`;
    fs.writeFileSync(file, original, { mode: 0o600 });
    // Inject terminal answers without a pty or a credential helper.
    const preload = `import rl from 'node:readline/promises'; import {syncBuiltinESMExports} from 'node:module';
      let first=true; rl.createInterface=()=>({question:async()=>{if(first){first=false;return 'yes';}return '';},close(){}});
      syncBuiltinESMExports(); Object.defineProperty(process.stdin,'isTTY',{value:true});
      process.stdin.setRawMode=(active)=>{if(active) queueMicrotask(()=>process.stdin.emit('data',Buffer.from([10])));};`;
    try {
      const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, path.resolve("bin/passcontrol.mjs"), "init"], {
        cwd: dir, encoding: "utf8", timeout: 20_000,
        env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, NO_COLOR: "1", PASSCONTROL_NO_UPDATE_CHECK: "1", PASSCONTROL_KEY_STRICT: "1" },
      });
      expect(fs.readFileSync(file, "utf8")).toBe(original);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/strict/iu);
      expect((result.stdout + result.stderr).includes(passportSecret)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("profile and global config key resolution", () => {
  it("resolves an OS marker for profile consumers without a file secret", async () => {
    // @ts-expect-error plain CLI module
    const { resolveConfiguredPassportKey } = await import("../cli/passport-key-store.mjs");
    const store = { name: "fake OS", read: vi.fn(() => ({ ok: true, secret })) };
    const result = resolveConfiguredPassportKey({ PASSPORT_ID: "id", PASSPORT_SECRET: "", PASSPORT_KEY_STORAGE: "os" }, { store, strict: false });
    expect(result.secret).toBe(secret);
    expect(result.storage.tier).toBe(1);
    expect(store.read).toHaveBeenCalledWith("id");
  });
  it("applies strict mode to raw profile and global file keys", async () => {
    // @ts-expect-error plain CLI module
    const { resolveConfiguredPassportKey } = await import("../cli/passport-key-store.mjs");
    expect(resolveConfiguredPassportKey({ PASSPORT_ID: "id", PASSPORT_SECRET: secret }, { strict: true }).secret).toBe("");
  });
});

describe("OS-backed CLI consumers", () => {
  it.each(["profile-env", "global-mcp"])("accepts an OS marker for %s without a file key", async (consumer) => {
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    // @ts-expect-error plain CLI module
    const { sidecarKey } = await import("../cli/sidecar-token.mjs");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-key-consumer-"));
    const profiles = path.join(dir, "passcontrol", "profiles");
    fs.mkdirSync(profiles, { recursive: true });
    const values = "PASSPORT_ID=id\nPASSPORT_SECRET=\nPASSPORT_KEY_STORAGE=os\n";
    fs.writeFileSync(path.join(dir, "passcontrol", "config"), values, { mode: 0o600 });
    fs.writeFileSync(path.join(profiles, "codex"), values + "SIDECAR_PORT=8791\n", { mode: 0o600 });
    // A fake subprocess seam: no OS helper is ever started by this child.
    const preload = `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
      cp.spawnSync=()=>({status:0,stdout:${JSON.stringify(secret)}}); syncBuiltinESMExports();`;
    const args = consumer === "profile-env" ? ["env", "codex", "--port", "8791"] : ["env", "claude-desktop"];
    try {
      const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, path.resolve("bin/passcontrol.mjs"), ...args], {
        cwd: dir, encoding: "utf8", timeout: 20_000,
        env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, NO_COLOR: "1", PASSCONTROL_NO_UPDATE_CHECK: "1", PASSCONTROL_KEY_STRICT: "1" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout + result.stderr).not.toContain(secret);
      if (consumer === "profile-env") expect(result.stdout).toContain(sidecarKey(secret));
      else expect(result.stdout).toContain("mcpServers");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
