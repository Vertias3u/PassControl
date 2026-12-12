import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PassControl, type StoredPass } from "../sdk/passcontrol";
import { fakeGateway, pqPassport } from "./support/pq-fake-gateway.mjs";

const GATEWAY = "https://sdk-pass-store.example";
const { passportId, passportSecret } = pqPassport(new Uint8Array(48).fill(31));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function withTempConfigDir(run: (configDir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pc-sdk-pass-store-"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("PassControl default boarding pass file store", () => {
  it("reuses the cached pass across fresh PassControl instances on Node without re-registering", async () => {
    await withTempConfigDir(async (dir) => {
      const fake = fakeGateway({ passportId });
      const first = new PassControl({
        gateway: GATEWAY,
        passportId,
        passportSecret,
        fetch: fake.transport,
      });

      const visa1 = await first.getVisa();
      expect(visa1).toMatch(/^visa-/);
      expect(fake.registrations).toHaveLength(1);

      const passesDir = join(dir, "passcontrol", "passes");
      const files = await readdir(passesDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/);

      const filePath = join(passesDir, files[0]!);
      if (process.platform !== "win32") {
        expect((await stat(passesDir)).mode & 0o777).toBe(0o700);
        expect((await stat(filePath)).mode & 0o777).toBe(0o600);
      }
      const raw = await readFile(filePath, "utf8");
      expect(raw).not.toContain(passportSecret);

      // Fresh instance simulates a new process starting with the same gateway + passport.
      const second = new PassControl({
        gateway: GATEWAY,
        passportId,
        passportSecret,
        fetch: fake.transport,
      });
      const visa2 = await second.getVisa();
      expect(visa2).toMatch(/^visa-/);
      expect(fake.registrations).toHaveLength(1);
      expect(fake.logins).toEqual([fake.registrations[0]?.pid, fake.registrations[0]?.pid]);
    });
  });

  it("lets an explicit passStore override the file default", async () => {
    await withTempConfigDir(async (dir) => {
      const fake = fakeGateway({ passportId });
      const memory = new Map<string, StoredPass>();
      const passStore = {
        load: vi.fn(async (key: string) => memory.get(key) ?? null),
        save: vi.fn(async (key: string, entry: StoredPass) => {
          memory.set(key, entry);
        }),
      };

      const first = new PassControl({
        gateway: GATEWAY,
        passportId,
        passportSecret,
        fetch: fake.transport,
        passStore,
      });
      await first.getVisa();

      const second = new PassControl({
        gateway: GATEWAY,
        passportId,
        passportSecret,
        fetch: fake.transport,
        passStore,
      });
      await second.getVisa();

      expect(fake.registrations).toHaveLength(1);
      expect(fake.logins).toEqual([fake.registrations[0]?.pid, fake.registrations[0]?.pid]);
      expect(passStore.save).toHaveBeenCalledTimes(1);
      expect(passStore.load).toHaveBeenCalledTimes(2);
      expect(existsSync(join(dir, "passcontrol", "passes"))).toBe(false);
    });
  });

  it("falls back to memory silently when saving to the file store fails", async () => {
    await withTempConfigDir(async (dir) => {
      // Point XDG_CONFIG_HOME at a regular file so mkdir/save cannot create passes/.
      const blockingFile = join(dir, "not-a-directory");
      await writeFile(blockingFile, "block", "utf8");
      vi.stubEnv("XDG_CONFIG_HOME", blockingFile);

      const stdout = vi.spyOn(process.stdout, "write");
      const stderr = vi.spyOn(process.stderr, "write");
      const log = vi.spyOn(console, "log");
      const warn = vi.spyOn(console, "warn");
      const error = vi.spyOn(console, "error");

      const fake = fakeGateway({ passportId });
      const sdk = new PassControl({
        gateway: GATEWAY,
        passportId,
        passportSecret,
        fetch: fake.transport,
      });

      expect(await sdk.getVisa()).toMatch(/^visa-/);
      sdk.invalidate();
      expect(await sdk.getVisa()).toMatch(/^visa-/);

      expect(fake.registrations).toHaveLength(1);
      expect(fake.logins).toEqual([fake.registrations[0]?.pid, fake.registrations[0]?.pid]);
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    });
  });

  it("falls back to memory silently when importing the file store fails", async () => {
    await withTempConfigDir(async (dir) => {
      const stdout = vi.spyOn(process.stdout, "write");
      const stderr = vi.spyOn(process.stderr, "write");
      const log = vi.spyOn(console, "log");
      const warn = vi.spyOn(console, "warn");
      const error = vi.spyOn(console, "error");

      vi.resetModules();
      vi.doMock("../cli/pass-store.mjs", () => {
        throw new Error("node:fs unavailable");
      });
      try {
        const { PassControl: FreshPassControl } = await import("../sdk/passcontrol");
        const fake = fakeGateway({ passportId });
        const sdk = new FreshPassControl({
          gateway: GATEWAY,
          passportId,
          passportSecret,
          fetch: fake.transport,
        });

        expect(await sdk.getVisa()).toMatch(/^visa-/);
        sdk.invalidate();
        expect(await sdk.getVisa()).toMatch(/^visa-/);

        expect(fake.registrations).toHaveLength(1);
        expect(fake.logins).toEqual([fake.registrations[0]?.pid, fake.registrations[0]?.pid]);
        expect(existsSync(join(dir, "passcontrol", "passes"))).toBe(false);
        expect(stdout).not.toHaveBeenCalled();
        expect(stderr).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
      } finally {
        vi.doUnmock("../cli/pass-store.mjs");
        vi.resetModules();
      }
    });
  });

  it("keeps sdk/passcontrol.ts and sdk/index.ts free of top-level node: imports", () => {
    for (const rel of ["../sdk/passcontrol.ts", "../sdk/index.ts"]) {
      const source = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(source, `${rel} must not contain a top-level node: import`).not.toMatch(
        /^\s*(?:import|export)\b[^;\n]*["']node:/m
      );
      expect(source, `${rel} must not statically reference node: modules`).not.toMatch(
        /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)["']node:/
      );
    }
  });
});
