import { readFileSync } from "node:fs";
import { resolve, relative } from "node:path";
import type { Reporter } from "vitest/reporters";
import type { TestModule } from "vitest/node";
import type { SkipRegister } from "../../scripts/check-test-skips.mjs";

/** Runtime backstop: syntax inventory alone cannot see dynamically built tests. */
export default class SkipReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>) {
    if (!(process.env.CI && process.env.CI !== "false") && process.env.PASSCONTROL_RELEASE_GATE !== "1") return;
    const root = resolve(__dirname, "../..");
    const register: SkipRegister = JSON.parse(readFileSync(resolve(root, "tests/support/skip-register.json"), "utf8"));
    const errors: string[] = [];
    for (const module of modules) {
      const file = relative(root, module.moduleId).split("\\").join("/");
      for (const test of module.children.allTests()) {
        const accepted = register.expectedFailures.find((a) => a.file === file && a.title === test.name);
        if (test.options.fails && (!accepted?.owner.trim() || !accepted.disposition.trim() || !test.name.startsWith(`${accepted.id} `)))
          errors.push(`Expected failure needs named owner acceptance: ${file}: ${test.fullName}`);
        if (test.result().state !== "skipped") continue;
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
