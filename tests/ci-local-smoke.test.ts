import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { expect, it } from "vitest";

const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
const smoke = workflow.jobs["local-smoke"].steps.find(
  (step: { name?: string }) => step.name === "Fresh local setup smoke test",
);

it.each([0, 37, 124])("keeps the setup seed private and returns status %i", (status) => {
  const dir = mkdtempSync(join(tmpdir(), "local-smoke-"));
  try {
    // Simulate util-linux script on macOS too. Exercise the workflow's actual
    // redirections, error handling and cleanup without starting local services.
    const result = spawnSync("bash", ["-e", "-c", `
      timeout() {
        [[ "$1" == --kill-after=10s && "$2" == 12m && "$3" == script ]] || return 91
        [[ -n "$DEV_USER_PASSWORD" ]] || return 92
        if read -r input; then return 93; fi
        shift 2
        "$@" || return $?
        return ${status}
      }
      script() {
        [[ "$1" == -qec && "$2" == "npm run cli -- setup --no-open </dev/null" && "$3" == /dev/null ]] || return 90
        echo "setup diagnostic"
        printf 'PASSCONTROL_PQ_ROOT_SEED=fixture-only-value\\r\\n' >&2
      }
      npm() { echo "$*"; }
      ${smoke.run}
    `], { encoding: "utf8", input: "unexpected stdin\n", env: { ...process.env, RUNNER_TEMP: dir } });
    const log = result.stdout + result.stderr;
    expect(result.status).toBe(status);
    expect(log.includes("Local setup timed out")).toBe(status === 124);
    expect(log).not.toContain("fixture-only-value");
    expect(log.includes("PASSCONTROL_PQ_ROOT_SEED=[redacted]")).toBe(status !== 0);
    expect(log.includes("setup diagnostic")).toBe(status !== 0);
    expect(log.includes("run cli -- doctor --fix")).toBe(status === 0);
    expect(log.includes("run cli -- stop")).toBe(status === 0);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
