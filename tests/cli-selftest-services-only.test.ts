import { fakeGateway, pqPassport } from "./support/pq-fake-gateway.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Found in the 2026-10-02 Cloud E2E: `doctor --deep` with a passport made for
// GitHub only told its owner to "Add a provider key in the Control Tower". The
// demo model call was refused because the passport has no model scope, which is
// that agent working as designed, not a missing key.
const lines: string[] = [];
vi.mock("../cli/config.mjs", async (original) => ({
  ...await original<object>(),
  ok: (text: string) => lines.push(`ok ${text}`),
  step: (text: string) => lines.push(`step ${text}`),
  warn: (text: string) => lines.push(`warn ${text}`),
}));

const { proveItWorks } = (await import(/* @vite-ignore */ new URL("../cli/selftest.mjs", import.meta.url).href)) as {
  proveItWorks: (input: Record<string, unknown>) => Promise<{ visa: boolean; call: boolean; reason?: string }>;
};

const passport = pqPassport();
let configHome: string;

beforeEach(async () => {
  // Each fake gateway starts without registered passes, so its client must too.
  configHome = await mkdtemp(join(tmpdir(), "pc-selftest-"));
  vi.stubEnv("XDG_CONFIG_HOME", configHome);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(configHome, { recursive: true, force: true });
});

const run = (response: Response) =>
  proveItWorks({
    origin: "https://gateway.test",
    ...passport,
    fetchImpl: fakeGateway({ passportId: passport.passportId, upstream: () => response }).transport,
    wait: async () => {},
  });

describe("the self-test on a passport with no model access", () => {
  it("says the refusal is expected, and does not send its owner for a provider key", async () => {
    lines.length = 0;
    const proof = await run(Response.json({ error: "blocked_scope" }, { status: 403 }));
    const text = lines.join("\n");
    expect(proof).toMatchObject({ visa: true, call: false, reason: "no_model_scope" });
    expect(text).toMatch(/no model access/);
    expect(text).not.toMatch(/Add a provider key/);
  });

  it("does not claim the passport was just created on this machine", async () => {
    lines.length = 0;
    await run(Response.json({ error: "blocked_scope" }, { status: 403 }));
    expect(lines.join("\n")).toMatch(/ok minted a visa with this passport/);
    expect(lines.join("\n")).not.toMatch(/just created/);
  });

  it("keeps the provider-key advice for any other refusal", async () => {
    lines.length = 0;
    await run(Response.json({ error: "budget_exceeded" }, { status: 402 }));
    expect(lines.join("\n")).toMatch(/Add a provider key/);
  });
});
