import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { databaseGate } from "./database-gate";
import { inventorySource, checkInventory, pruneRegister } from "../../scripts/check-test-skips.mjs";

const dirs: string[] = [];
afterAll(() => dirs.forEach((p) => rmSync(p, { recursive: true, force: true })));
const root = resolve(__dirname, "../..");
function fixture(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "pc-skip-gate-"));
  dirs.push(dir);
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "tests/probe.test.ts"), source);
  return dir;
}
function runProbe(source: string, strict: "ci" | "release" | "local") {
  const dir = fixture(source);
  // A private fixture config: no application imports, no services, one worker.
  writeFileSync(join(dir, "vitest.config.mjs"), `export default { test: {
    reporters: ['default', ${JSON.stringify(join(root, "tests/support/skip-reporter.ts"))}],
    maxWorkers: 1, include: ['tests/*.test.ts']
  } };`);
  // Vitest must resolve from this worktree's installed dependencies.
  const result = spawnSync(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"),
    "run", "--root", dir, "--config", join(dir, "vitest.config.mjs")], {
    cwd: root, encoding: "utf8", timeout: 20_000,
    env: { ...process.env, CI: strict === "ci" ? "true" : "",
      PASSCONTROL_RELEASE_GATE: strict === "release" ? "1" : "", NO_COLOR: "1" },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("ship gate: missing database", () => {
  it("runs reachable databases, but throws for absent CI and release prerequisites", () => {
    expect(databaseGate({ reachable: true, target: "local test DB", ci: true })).toBe(true);
    expect(() => databaseGate({ reachable: false, target: "local test DB", ci: true })).toThrow(/database.*local test DB/i);
    expect(() => databaseGate({ reachable: false, target: "local test DB", ci: false, release: true })).toThrow(/database/i);
    expect(databaseGate({ reachable: false, target: "local test DB", ci: false, release: false })).toBe(false);
  });
  for (const strict of ["ci", "release"] as const) {
    it(`exits nonzero in ${strict} before an unreachable database can skip its assertions`, () => {
      const r = runProbe(`import { describe, it, expect } from ${JSON.stringify(join(root, "node_modules/vitest/dist/index.js"))};
        import { databaseGate } from ${JSON.stringify(join(root, "tests/support/database-gate.ts"))};
        const live = databaseGate({ reachable: false, target: 'absent-test-database' });
        describe.skipIf(!live)('database', () => { it('must execute', () => expect(true).toBe(true)); });`, strict);
      expect(r.status).not.toBe(0);
      expect(r.output).toContain("absent-test-database");
      expect(r.output).toContain("Database gate FAILED");
    });
  }
});

describe("shared gate wiring in an actual database suite", () => {
  for (const strict of ["ci", "release", "local"] as const) {
    it(`handles a missing Docker database in ${strict} without contacting Docker`, () => {
      const dir = fixture("");
      writeFileSync(join(dir, "docker"), "#!/bin/sh\nexit 73\n");
      chmodSync(join(dir, "docker"), 0o755);
      const r = spawnSync(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"),
        "run", "tests/signed-delegation.db.test.ts", "--maxWorkers=1"], {
        cwd: root, encoding: "utf8", timeout: 20_000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`,
          TEST_DB_CONTAINER: "absent-database-fixture", PASSCONTROL_TEST_LANE: "",
          CI: strict === "ci" ? "true" : "",
          PASSCONTROL_RELEASE_GATE: strict === "release" ? "1" : "", NO_COLOR: "1" },
      });
      const output = `${r.stdout}${r.stderr}`;
      if (strict === "local") {
        expect(r.status).toBe(0);
        expect(output).toContain("SKIPPED DATABASE SECURITY TESTS");
        expect(output).toContain("skipped");
      } else {
        expect(r.status).not.toBe(0);
        expect(output).toContain("Database gate FAILED");
        expect(output).toContain("absent-database-fixture");
      }
    });
  }
});

describe("ship gate: registered syntax and observed execution", () => {
  it.each(["it.skip('x', () => {});", "it.skipIf(true)('x', () => {});",
    "describe.runIf(false)('x', () => {});", "test.todo('x');",
    "it.fails('unaccepted', () => {});", "it('x', { skip: true }, () => {});",
    "it('x', { fails: true }, () => {});", "xit('x', () => {});", "it('x', () => { if (!database) return; });",
    "it('x', () => { if (!database) return Promise.resolve(); });",
    "it('x', () => { if (!database) return false; });",
    "const ignored = it['skip'];", "it('x', ctx => ctx.skip());"])("inventories %s", (source) => {
    expect(inventorySource("tests/probe.test.ts", source).length).toBeGreaterThan(0);
    expect(checkInventory(fixture(source), { sites: [], expectedFailures: [] }).length).toBeGreaterThan(0);
  });
  it("ignores comments, strings and fixture source text", () => {
    expect(inventorySource("tests/probe.test.ts", `// it.skip('x')\nconst fixture = "it.fails('x')";`)).toEqual([]);
  });
  it("fails the CLI on an unregistered skip", () => {
    const dir = fixture("it.skip('unregistered', () => {});");
    writeFileSync(join(dir, "register.json"), JSON.stringify({ sites: [], expectedFailures: [] }));
    const r = spawnSync(process.execPath, [join(root, "scripts/check-test-skips.mjs"),
      "--root", dir, "--register", join(dir, "register.json")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Unregistered skip");
  });
  it.each(["ci", "release"] as const)("fails an observed skip in %s even through an alias", (strict) => {
    const r = runProbe(`import { it } from ${JSON.stringify(join(root, "node_modules/vitest/dist/index.js"))};
      const hidden = it; hidden.skip('unregistered runtime skip', () => {});`, strict);
    expect(r.status).not.toBe(0);
    expect(r.output).toContain("Skipped security test");
  });
  it("rejects an expected failure at runtime without named owner acceptance", () => {
    const r = runProbe(`import { it } from ${JSON.stringify(join(root, "node_modules/vitest/dist/index.js"))};
      const hidden = it; hidden.fails('unregistered expected failure', () => { throw new Error('property fails'); });`, "ci");
    expect(r.status).not.toBe(0);
    expect(r.output).toContain("Expected failure needs named owner acceptance");
  });
  it("prunes absent Cloud files only during curation; private deletion stays stale", () => {
    const dir = fixture("it('core runs', () => {});");
    const cloud = inventorySource("tests/cloud-only.test.ts", "it.skip('cloud', () => {});")
      .map((site) => ({ ...site, reason: "Local Cloud fixture; strict runtime cannot skip" }));
    const register = { sites: cloud, expectedFailures: [] };
    expect(checkInventory(dir, register).join("\n")).toContain("Stale registered");
    expect(pruneRegister(dir, register).tree).toBe("curated");
    expect(checkInventory(dir, pruneRegister(dir, register))).toEqual([]);
    writeFileSync(join(dir, "tests/probe.test.ts"), "it.skip('new core gap', () => {});");
    expect(checkInventory(dir, pruneRegister(dir, register)).join("\n")).toContain("Unregistered skip");
  });
  it("prunes Cloud-only blocks within a surviving file without accepting new skips", () => {
    const dir = fixture("it('core runs', () => {});");
    const register = { sites: inventorySource("tests/probe.test.ts", "it.skip('Cloud block', () => {});")
      .map((site) => ({ ...site, reason: "Cloud-only block" })), expectedFailures: [] };
    expect(pruneRegister(dir, register).tree).toBe("curated");
    expect(checkInventory(dir, pruneRegister(dir, register))).toEqual([]);
    writeFileSync(join(dir, "tests/probe.test.ts"), "it.skip('unexpected replacement', () => {});");
    expect(checkInventory(dir, pruneRegister(dir, register)).join("\n")).toContain("Unregistered skip");
  });
  it("checks that expected failures have named owner acceptance and an exact title", () => {
    const dir = fixture("it.fails('B3-06 property', () => {});");
    const sites = inventorySource("tests/probe.test.ts", readFileSync(join(dir, "tests/probe.test.ts"), "utf8")).map((site) => ({ ...site, reason: "Test acceptance fixture" }));
    expect(checkInventory(dir, { sites, expectedFailures: [] }).join("\n")).toContain("owner acceptance");
    expect(checkInventory(dir, { sites, expectedFailures: [{ id: "B3-06", file: "tests/probe.test.ts",
      title: "B3-06 property", owner: "Kristiyan Ivanov", disposition: "Re-confirm for 2.0" }] })).toEqual([]);
  });
});

describe("macOS-only security tests skip on Linux only because a Mac job runs them", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const macJob = (files: string) => `jobs:\n  keychain-macos:\n    runs-on: macos-latest\n    steps:\n      - run: npx vitest run ${files}\n`;
  it("accepts a Linux skip of a listed file when a macOS job runs it", async () => {
    const { macLaneCovers, MAC_LANE_FILES } = await import("./skip-reporter");
    for (const file of MAC_LANE_FILES) expect(macLaneCovers(file, "linux", macJob(file))).toBe(true);
  });
  it("refuses it on a Mac, for an unlisted file, or when no macOS job runs the file", async () => {
    const { macLaneCovers, MAC_LANE_FILES } = await import("./skip-reporter");
    const file = MAC_LANE_FILES[0] as string;
    expect(macLaneCovers(file, "darwin", macJob(file))).toBe(false);
    expect(macLaneCovers("tests/holds.redis.test.ts", "linux", macJob("tests/holds.redis.test.ts"))).toBe(false);
    expect(macLaneCovers(file, "linux", macJob("tests/other.test.ts"))).toBe(false);
    expect(macLaneCovers(file, "linux", macJob(file).replace("macos-latest", "ubuntu-latest"))).toBe(false);
    expect(macLaneCovers(file, "linux", "")).toBe(false);
  });
  it("the real CI file runs every listed file on macOS, on the public repo only", async () => {
    const { macLaneCovers, MAC_LANE_FILES } = await import("./skip-reporter");
    for (const file of MAC_LANE_FILES) expect(macLaneCovers(file, "linux", ci), file).toBe(true);
    // macOS minutes count 10x on private repos; public repos run them free.
    expect(ci).toMatch(/keychain-macos:\n(?:.*\n)*?\s+if: github\.repository == 'Vertias3u\/PassControl'/);
  });
});
