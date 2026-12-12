import { fakeGateway, pqPassport } from "./support/pq-fake-gateway.mjs";
import { expect, it, vi } from "vitest";
const passport = pqPassport();
const lines = vi.hoisted(() => [] as string[]);
vi.mock("../cli/config.mjs", async (original) => ({
  ...await original<object>(), ok: (s: string) => lines.push(s), step: (s: string) => lines.push(s), warn: (s: string) => lines.push(s),
}));
// @ts-expect-error plain ESM CLI module
const { proveItWorks } = await import("../cli/selftest.mjs");
// @ts-expect-error plain ESM CLI module
const { formatChallengeError } = await import("../cli/config.mjs");
it("the doctor's shared proof reports suspension and the agent's Control Tower page without making a call", async () => {
  lines.length = 0;
  const fake = fakeGateway({
    onChallenge: () => Response.json({ error: "blocked_suspended", recovery_path: "/dashboard/agents/agent-1" }, { status: 403 }),
  });
  const fetchImpl = vi.fn(fake.transport);
  const proof = await proveItWorks({ origin: "https://gateway.test", ...passport, apiKey: "key", fetchImpl });
  expect(proof).toMatchObject({ visa: false, call: false, reason: "blocked_suspended" });
  expect(lines.join("\n")).toContain("Agent suspended");
  expect(lines.join("\n")).toContain("https://gateway.test/dashboard/agents/agent-1");
  expect(lines.join("\n")).not.toContain("config is written and valid");
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
it("keeps other challenge messages byte for byte", () => {
  expect(formatChallengeError(403, '{"error":"agent_not_active"}')).toBe("Challenge failed: this agent is suspended or revoked. Re-enable it in the dashboard, or run `passcontrol agent resume <id>`.");
  expect(formatChallengeError(401, '{"error":"bad_signature"}')).toBe('Challenge failed: 401 {"error":"bad_signature"}. Check PASSPORT_ID/PASSPORT_SECRET, then retry.');
  expect(formatChallengeError(503, '{"error":"unavailable"}')).toBe('Challenge failed: 503 {"error":"unavailable"}');
});

it("runs the actual doctor --deep command with fetch stubbed and preserves other failure output", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pc-doctor-suspension-"));
  const stub = join(dir, "fetch-stub.mjs");
  writeFileSync(stub, `import { fakeGateway, isPqAuthRequest } from ${JSON.stringify(new URL("./support/pq-fake-gateway.mjs", import.meta.url).href)};
  const fake = fakeGateway({ onChallenge: () => Response.json(
    { error: process.env.TEST_REFUSAL, ...(process.env.TEST_REFUSAL === 'blocked_suspended' ? { recovery_path: '/dashboard/agents/agent-1' } : {}) },
    { status: process.env.TEST_REFUSAL === 'blocked_suspended' ? 403 : 401 }) });
  globalThis.fetch = async (url, init) => {
    if (isPqAuthRequest(url)) return fake.transport(url, init);
    throw new Error('Offline test: fetch blocked');
  };`);
  try {
    const run = (error: string) => { const result = spawnSync(process.execPath, ["--import", stub, new URL("../bin/passcontrol.mjs", import.meta.url).pathname, "doctor", "--deep"], {
      cwd: dir, encoding: "utf8", timeout: 10_000,
      env: { NODE_ENV: "test", PATH: process.env.PATH, XDG_CONFIG_HOME: dir, NO_COLOR: "1", PASSCONTROL_FORCE_INSTALLED: "1",
        PASSCONTROL_GATEWAY: "https://gateway.test", PASSPORT_ID: passport.passportId, PASSPORT_SECRET: passport.passportSecret, TEST_REFUSAL: error },
    });
      expect(result.error).toBeUndefined();
      // A doctor that prints a failure must not exit 0: scripts and CI read the code, not the text.
      expect(result.status).toBe(1);
      return result.stdout + result.stderr;
    };
    const suspended = run("blocked_suspended");
    expect(suspended).toContain("Agent suspended");
    expect(suspended).toContain("https://gateway.test/dashboard/agents/agent-1");
    expect(suspended).not.toContain("Passport could not authenticate");
    expect(run("bad_signature")).toContain("Passport could not authenticate — see the reason above");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("also names suspension for callers of the shared challenge formatter", () => {
  expect(formatChallengeError(403, '{"error":"blocked_suspended","recovery_path":"/dashboard/agents/agent-1"}'))
    .toBe("Agent suspended. See or resume it on the agent's page in Control Tower: /dashboard/agents/agent-1");
});
