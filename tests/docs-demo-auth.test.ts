import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const exec = promisify(execFile);

it.each(["kill", "budget", "scope", "portability"])("%s demo authenticates every sidecar request", async (demo) => {
  const dir = await mkdtemp(join(tmpdir(), "pc-demo-auth-"));
  const capture = join(dir, "requests");
  const hooks = join(dir, "hooks.sh");
  try {
    // No live CLI, provider calls, stop changes or delays. Exercise the actual
    // scripts and capture curl's arguments, including each expanded key value.
    await writeFile(hooks, `
curl() { printf '%s\\n' REQUEST "$@" >> "$CAPTURE"; printf '\\n403'; }
passcontrol() { printf '[]\\n'; }
sleep() { :; }
clear() { :; }
`);
    await exec("bash", [resolve(`docs/demo/${demo}-demo.sh`)], {
      cwd: dir,
      env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, BASH_ENV: hooks, CAPTURE: capture, PASSCONTROL_SIDECAR_KEY: "pcs_demo-test-key" },
    });
    const requests = (await readFile(capture, "utf8")).split("REQUEST\n").slice(1);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect(request).toContain("x-api-key: pcs_demo-test-key\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
