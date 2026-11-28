import { beforeEach, describe, expect, it, vi } from "vitest";

// Whole-repo review 2026-11-25 (Gemini b3, CRITICAL): an output-limit alias of 1e308
// made the estimate Infinity, and openHold's integer guard turned a non-finite number
// into 0. The hold then reserved nothing and passed every cap. A non-finite estimate
// must reserve the most it can, so any cap refuses it.
const evalMock = vi.fn(async (..._a: unknown[]) => [0, 0, 0]);
vi.mock("@/lib/state/redis", async (orig) => ({
  ...(await orig<typeof import("@/lib/state/redis")>()),
  redis: () => ({ eval: evalMock }),
}));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({}) }));
import { openHold } from "@/lib/state/holds";

beforeEach(() => evalMock.mockClear());

const argsOf = () => (evalMock.mock.calls[0] as unknown[])[2] as string[];

describe("a non-finite estimate", () => {
  it.each([Infinity, NaN, 1e308 * 10])("reserves the most it can, never zero (%s)", async (bad) => {
    await openHold({ agentId: "a", attemptId: "t", estimate: bad, estimateMicrocents: bad, capTokens: 2000, capMicrocents: 2_000_000 }).catch(() => {});
    const args = argsOf();
    expect(args).toBeTruthy();
    const joined = args.join(" ");
    expect(joined).toContain(String(Number.MAX_SAFE_INTEGER));
  });
});
