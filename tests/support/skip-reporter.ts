import { readFileSync } from "node:fs";
import { resolve, relative } from "node:path";
import type { Reporter } from "vitest/reporters";
import type { TestModule } from "vitest/node";
import type { SkipRegister } from "../../scripts/check-test-skips.mjs";

/**
 * Security tests that can only run on macOS (they drive the real Keychain).
 * Off a Mac they skip; that skip is accepted ONLY while .github/workflows/ci.yml
 * has a macOS job that runs the file, so the test still runs on every push.
 */
export const MAC_LANE_FILES: readonly string[] = ["tests/passport-key-store-os.test.ts"];

export function macLaneCovers(file: string, platform: string, ciText: string): boolean {
  if (platform === "darwin" || !MAC_LANE_FILES.includes(file)) return false;
  // Each job: a two-space-indented key under `jobs:` and its deeper-indented body.
  const jobs = ciText.split(/\n(?=  [A-Za-z0-9_-]+:\n)/).slice(1);
  return jobs.some((job) => /\n\s+runs-on:\s*macos-/.test(job) && job.includes(file));
}

/** Runtime backstop: syntax inventory alone cannot see dynamically built tests. */
export default class SkipReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>) {
    if (!(process.env.CI && process.env.CI !== "false") && process.env.PASSCONTROL_RELEASE_GATE !== "1") return;
    const root = resolve(__dirname, "../..");
    const register: SkipRegister = JSON.parse(readFileSync(resolve(root, "tests/support/skip-register.json"), "utf8"));
    const errors: string[] = [];
    let ciText = "";
    try { ciText = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8"); } catch { /* no CI file: no exception */ }
    for (const module of modules) {
      const file = relative(root, module.moduleId).split("\\").join("/");
      for (const test of module.children.allTests()) {
        const accepted = register.expectedFailures.find((a) => a.file === file && a.title === test.name);
        if (test.options.fails && (!accepted?.owner.trim() || !accepted.disposition.trim() || !test.name.startsWith(`${accepted.id} `)))
          errors.push(`Expected failure needs named owner acceptance: ${file}: ${test.fullName}`);
        if (test.result().state !== "skipped") continue;
        if (macLaneCovers(file, process.platform, ciText)) {
          console.info(`macOS-only security test skipped here, run by the macOS CI job: ${file}: ${test.fullName}`);
          continue;
        }
        errors.push(`Skipped security test: ${file}: ${test.fullName}`);
      }
    }
    if (errors.length) {
      console.error(errors.join("\n"));
      // Vitest checks exitCode after reporters; do not terminate before its cleanup.
      process.exitCode = 1;
    }
  }
}
