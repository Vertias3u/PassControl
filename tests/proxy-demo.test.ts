import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const establishBudgetStateMock = vi.fn();

// The keyless `demo` provider must run the FULL governance pipeline (visa, kill,
// scope, budget) and only replace the Vault-key resolution + upstream forward
// with a locally synthesized response. These tests lock that contract:
//   - a governed demo call returns 200 WITHOUT calling get_provider_key or fetch
//   - the kill switch blocks it
//   - scope is enforced
//   - it is 404 (prod-safe) unless PASSCONTROL_DEMO=1
const {
  verifyVisaMock,
  serviceClientMock,
  openHoldMock,
  settleHoldMock,
  getCachedKeyMock,
  setCachedKeyMock,
  getCachedAgentPolicyMock,
  setCachedAgentPolicyMock,
  readKillStateMock,
  isSuspendedMock,
  writeLogMock,
  mirrorSpendMock,
  rateLimitMock,
  fetchMock,
} = vi.hoisted(() => {
  return {
    verifyVisaMock: vi.fn(),
    serviceClientMock: vi.fn(),
    openHoldMock: vi.fn(),
    settleHoldMock: vi.fn(),
    getCachedKeyMock: vi.fn(),
    setCachedKeyMock: vi.fn(),
    getCachedAgentPolicyMock: vi.fn(),
    setCachedAgentPolicyMock: vi.fn(),
    readKillStateMock: vi.fn(),
    isSuspendedMock: vi.fn(),
    writeLogMock: vi.fn(),
    mirrorSpendMock: vi.fn(),
    rateLimitMock: vi.fn(),
    fetchMock: vi.fn(),
  };
});

// The proxy now reaches lib/demo/identity.ts to tell the seeded PUBLIC demo
// passport apart from a tenant that holds a demo scope. That module is
// `server-only`, which Next enforces at build time and vitest cannot resolve
// at all — same stub tests/site-demo-routes.test.ts already uses.
// Idea 11: these tests are about other behaviour; the agent has no mission.
vi.mock("@/lib/mission/gate", () => ({ resolveCallMission: async () => ({ kind: "none" }) }));
vi.mock("server-only", () => ({}));
vi.mock("@vercel/functions", () => ({ waitUntil: (p: unknown) => p }));
vi.mock("@/lib/auth/visa", () => ({
  extractVisaToken: (headers: Headers) => headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
  verifyVisa: (...args: unknown[]) => verifyVisaMock(...args),
}));
vi.mock("@/lib/state/killswitch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/state/killswitch")>();
  return {
    ...actual,
    readKillState: (...args: unknown[]) => readKillStateMock(...args),
  };
});
vi.mock("@/lib/state/redis", () => ({
  purgeAgentPolicy: vi.fn(),
  // The proxy reads this before the endpoint row and again before dispatch.
  // Omitted, it is undefined, the call throws, and the route 500s.
  readCredentialFence: vi.fn(async () => null),
  isSuspended: (...args: unknown[]) => isSuspendedMock(...args),
  getCachedKey: (...args: unknown[]) => getCachedKeyMock(...args),
  setCachedKey: (...args: unknown[]) => setCachedKeyMock(...args),
  getCachedAgentPolicy: (...args: unknown[]) => getCachedAgentPolicyMock(...args),
  setCachedAgentPolicy: (...args: unknown[]) => setCachedAgentPolicyMock(...args),
  // Mocked explicitly. Left out it is undefined, the call throws, policy.ts
  // catches it, and the fence silently becomes null in every assertion below.
  readPolicyFence: async () => null,
}));
/**
 * The attempt-lifecycle boundary, mocked as a MODULE rather than re-implemented.
 *
 * tests/reserve-id.test.ts used to hand-copy the reserve Lua into TypeScript and
 * the copy drifted — it collapsed the -1/-2 return codes, so one whole branch of
 * the money boundary was covered by a test that could not fail on it. Mocking
 * the boundary removes that hazard: what the real scripts DO is Tier A's job
 * (tests/holds.redis.test.ts, real Lua on real Redis); what this file asserts is
 * WHICH transition the route chooses and with WHAT arguments.
 *
 * The three settle entry points funnel into one spy carrying an `outcome` tag,
 * because the choice between them IS the behaviour under test.
 */
vi.mock("@/lib/state/holds", () => {
  const settle = async (outcome: string, p: Record<string, unknown>) => {
    const r = await settleHoldMock({ ...p, outcome });
    // A test that does not care about the applied figures gets a realistic
    // settlement rather than `undefined`, which the route would then read
    // fields off. Tests that DO care override the return.
    return (
      r ?? {
        applied: true,
        appliedTokens: Number(p.tokens ?? 0),
        appliedMicrocents: Number(p.microcents ?? 0),
      }
    );
  };
  return {
    openHold: (...args: unknown[]) => openHoldMock(...args),
    // Always granted here: these suites assert what the proxy does AROUND the
    // dispatch boundary, not the boundary itself (tests/proxy-dispatch-permission.test.ts).
    consumeDispatchPermission: async () => ({ granted: true }),
    settleKnown: (p: Record<string, unknown>) => settle("complete", p),
    settleUnknown: (p: Record<string, unknown>) => settle("usage_unknown", p),
    releaseUndispatched: (p: Record<string, unknown>) => settle("not_dispatched", p),
    establishBudgetState: (...args: unknown[]) => establishBudgetStateMock(...args),
  };
});
vi.mock("@/lib/supabase", () => ({ serviceClient: () => serviceClientMock() }));
// Review 2026-11-21, finding 8: the demo keeps the billed path's rules. The final gate as a
// backstop (stop-checks-route.test.ts has the billed twin) and the period-snapshot question.
const demoGate = vi.hoisted(() => ({ deniedBy: null as null | string }));
vi.mock("@/lib/gate", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/gate")>();
  return {
    ...real,
    evaluateGate: (input: Parameters<typeof real.evaluateGate>[0]) => {
      const out = real.evaluateGate(input);
      if (demoGate.deniedBy && input.budget?.ok === true && !out.deniedBy) {
        return { ...out, verdict: "deny" as const, deniedBy: demoGate.deniedBy as NonNullable<typeof out.deniedBy> };
      }
      return out;
    },
  };
});
const hasPeriodSnapshotMock = vi.hoisted(() => vi.fn(async (_agentId: unknown) => false));
vi.mock("@/lib/state/period-snapshot", () => ({ hasPeriodSnapshot: (agentId: unknown) => hasPeriodSnapshotMock(agentId) }));
const loopCheckMock = vi.hoisted(() => vi.fn());
const sessionCheckMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/state/runaway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/state/runaway")>()),
  checkLoop: (...a: unknown[]) => loopCheckMock(...a),
  checkSessionCaps: (...a: unknown[]) => sessionCheckMock(...a),
}));
vi.mock("@/lib/crypto/aesgcm", () => ({ seal: async () => "sealed", open: async (v: string) => v }));
vi.mock("@/lib/log", () => ({
  writeLog: (...args: unknown[]) => writeLogMock(...args),
  mirrorSpend: (...args: unknown[]) => mirrorSpendMock(...args),
}));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: (...args: unknown[]) => rateLimitMock(...args) }));

import { POST } from "@/app/api/v1/[provider]/[...path]/route";

const baseClaims = {
  sub: "passport-id",
  agid: "agent-id",
  uid: "user-id",
  jti: "jti-1",
  bt: null,
  bc: null,
  st: 0,
  sc: 0,
  ver: 1,
  scope: [{ provider: "demo", models: ["*"] }],
};

function demoRequest(body?: unknown, extraHeaders: Record<string, string> = {}) {
  return new Request("https://gateway.test/api/v1/demo/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer visa", "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(
      body ?? { model: "demo-1", max_tokens: 16, messages: [{ role: "user", content: "hi there" }] }
    ),
  });
}

async function callDemo(body?: unknown) {
  return POST(demoRequest(body), {
    params: Promise.resolve({ provider: "demo", path: ["chat", "completions"] }),
  });
}

beforeEach(() => {
  verifyVisaMock.mockReset();
  serviceClientMock.mockReset();
  openHoldMock.mockReset();
  settleHoldMock.mockReset();
  establishBudgetStateMock.mockReset();
  getCachedKeyMock.mockReset();
  setCachedKeyMock.mockReset();
  getCachedAgentPolicyMock.mockReset();
  setCachedAgentPolicyMock.mockReset();
  readKillStateMock.mockReset();
  isSuspendedMock.mockReset();
  writeLogMock.mockReset();
  mirrorSpendMock.mockReset();
  rateLimitMock.mockReset();
  fetchMock.mockReset();

  verifyVisaMock.mockResolvedValue(baseClaims);
  serviceClientMock.mockReturnValue({
    rpc: vi.fn(async () => ({ data: "SHOULD-NOT-RESOLVE-A-KEY", error: null })),
  });
  openHoldMock.mockResolvedValue({ ok: true, reserved: 1 });
  settleHoldMock.mockResolvedValue(undefined);
  establishBudgetStateMock.mockResolvedValue(undefined);
  getCachedKeyMock.mockResolvedValue(null);
  setCachedKeyMock.mockResolvedValue(undefined);
  getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: {}, s: null }));
  setCachedAgentPolicyMock.mockResolvedValue(undefined);
  readKillStateMock.mockResolvedValue({ platformKill: false, userKill: false, denylist: [] });
  isSuspendedMock.mockResolvedValue(false);
  writeLogMock.mockResolvedValue(undefined);
  mirrorSpendMock.mockResolvedValue(undefined);
  rateLimitMock.mockResolvedValue({ success: true, remaining: 1 });
  vi.stubGlobal("fetch", fetchMock);
  process.env.PASSCONTROL_DEMO = "1";
});

afterEach(() => {
  delete process.env.PASSCONTROL_DEMO;
});

describe("keyless demo provider", () => {
  it("governs a demo call and returns 200 without touching the Vault or upstream", async () => {
    const rpc = vi.fn(async () => ({ data: "SHOULD-NOT-RESOLVE-A-KEY", error: null }));
    serviceClientMock.mockReturnValue({ rpc });

    const res = await callDemo();

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(JSON.stringify(json)).toMatch(/demo/i);
    // The whole point: the credential path is never reached.
    expect(rpc).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    // But governance IS real: budget reserved + reconciled, logged as ok.
    expect(openHoldMock).toHaveBeenCalled();
    expect(settleHoldMock).toHaveBeenCalled();
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "demo", status: "ok" })
    );
  });

  // The demo opens and settles a REAL hold against the SAME counters as a billed
  // call — that is deliberate, and it is what makes the budget and kill demos
  // honest rather than theatre. It follows that the demo cannot be laxer than
  // the proxy about the durable generation those counters are fenced by. If the
  // generation write fails and the call is answered anyway, a later Redis loss
  // reads the agent as never-established and hands its whole cap back.
  //
  // That was survivable only while a demo-scoped agent could not also hold a
  // real provider scope. `passcontrol login` asks for exactly that pair, and the
  // control plane now accepts it, so the same `budget_epoch` fences demo calls
  // and billed calls alike. The two-sided contract has to hold on both paths.
  it("does not answer a demo call when the budget generation cannot be persisted", async () => {
    openHoldMock.mockResolvedValue({ ok: true, reserved: 1, epochToPersist: "epoch-1" });
    establishBudgetStateMock.mockRejectedValue(new Error("statement timeout"));

    const res = await callDemo();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "blocked_budget_state" });
    // Nothing was synthesized, so the reservation must go back. This returns
    // above the response, so a full release is the honest ending.
    expect(settleHoldMock).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "not_dispatched" })
    );
  });

  it("answers normally once the generation is durable", async () => {
    openHoldMock.mockResolvedValue({ ok: true, reserved: 1, epochToPersist: "epoch-1" });

    const res = await callDemo();

    expect(res.status).toBe(200);
    expect(establishBudgetStateMock).toHaveBeenCalledWith(expect.any(String), "epoch-1");
  });

  it("blocks a demo call when the kill switch is armed", async () => {
    readKillStateMock.mockResolvedValue({ platformKill: false, userKill: true, denylist: [] });

    const res = await callDemo();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked_suspended" });
    expect(openHoldMock).not.toHaveBeenCalled();
  });

  // F4: a stopped session refuses its demo calls exactly as it refuses billed
  // ones (sprint T8), and says so; the agent's other sessions run on. The demo
  // handler used to read only the agent's suspension, so a session stop never
  // reached a demo call at all.
  it("refuses a stopped session's demo calls, by name, and only that session's", async () => {
    isSuspendedMock.mockImplementation(async (_agent: string, session?: string | null) =>
      session === "run-stopped" ? "session" : false
    );

    const stopped = await POST(demoRequest(undefined, { "x-passcontrol-run": "run-stopped" }), {
      params: Promise.resolve({ provider: "demo", path: ["chat", "completions"] }),
    });
    expect(stopped.status).toBe(403);
    const body = await stopped.json();
    expect(body.error).toBe("blocked_suspended");
    expect(body.message).toContain("run-stopped");
    expect(isSuspendedMock).toHaveBeenCalledWith(baseClaims.agid, "run-stopped");
    expect(openHoldMock).not.toHaveBeenCalled();

    const other = await POST(demoRequest(undefined, { "x-passcontrol-run": "run-other" }), {
      params: Promise.resolve({ provider: "demo", path: ["chat", "completions"] }),
    });
    expect(other.status).toBe(200);
  });

  it("keeps an agent-level suspension opaque on a call that names a session", async () => {
    isSuspendedMock.mockResolvedValue(true);

    const res = await POST(demoRequest(undefined, { "x-passcontrol-run": "run-1" }), {
      params: Promise.resolve({ provider: "demo", path: ["chat", "completions"] }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked_suspended" });
  });

  it("enforces scope on demo calls", async () => {
    verifyVisaMock.mockResolvedValue({
      ...baseClaims,
      scope: [{ provider: "openai", models: ["*"] }],
    });

    const res = await callDemo();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked_scope" });
  });

  it("is 404 (prod-safe) unless PASSCONTROL_DEMO is enabled", async () => {
    delete process.env.PASSCONTROL_DEMO;

    const res = await callDemo();

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_provider" });
  });

  it("requires a visa", async () => {
    const req = new Request("https://gateway.test/api/v1/demo/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const res = await POST(req, {
      params: Promise.resolve({ provider: "demo", path: ["chat", "completions"] }),
    });
    expect(res.status).toBe(401);
  });
});

describe("the demo keeps the billed path's rules (review 2026-11-21, finding 8)", () => {
  it("re-reads the stops before it answers: a kill armed during the request refuses it", async () => {
    readKillStateMock
      .mockResolvedValueOnce({ platformKill: false, userKill: false, denylist: [] })
      .mockResolvedValue({ platformKill: false, userKill: true, denylist: [] });
    const res = await callDemo();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked_suspended" });
    expect(settleHoldMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: "not_dispatched" }));
    expect(settleHoldMock).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "complete" }));
  });

  it("a suspension armed during the request refuses it too", async () => {
    isSuspendedMock.mockResolvedValueOnce(false).mockResolvedValue(true);
    const res = await callDemo();
    expect(res.status).toBe(403);
    expect(settleHoldMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: "not_dispatched" }));
  });

  it.each(["kill", "suspend", "scope", "endpoint", "policy"])(
    "refuses and releases the hold when only the final gate says %s", async (step) => {
      demoGate.deniedBy = step;
      try {
        const res = await callDemo();
        expect(res.status).toBe(403);
        expect(settleHoldMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: "not_dispatched" }));
      } finally {
        demoGate.deniedBy = null;
      }
    }
  );

  it("an unknown limit consults the last enforced one when Redis holds it, as the billed path does", async () => {
    hasPeriodSnapshotMock.mockResolvedValueOnce(true);
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: {}, s: null, r: "off", be: null, bs: false, bk: true, bt: null, bc: null }));
    await callDemo();
    expect(openHoldMock.mock.calls.at(-1)?.[0]).toMatchObject({ periodLimit: { mode: "unknown" } });
  });

  it("and forwards unbudgeted when there is none", async () => {
    hasPeriodSnapshotMock.mockResolvedValueOnce(false);
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: {}, s: null, r: "off", be: null, bs: false, bk: true, bt: null, bc: null }));
    const res = await callDemo();
    expect(res.status).toBe(200);
    const args = openHoldMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(args.periodLimit).toBeUndefined();
    expect(args.budgetState).toBeUndefined();
  });
});

// 1.9.0: the demo shows the real rules, so an owner's loop breaker pauses a demo agent too,
// before any hold is opened, and costs nothing for an agent that does not set it.
describe("the demo and the loop breaker (1.9.0)", () => {
  it("never asks Redis when the policy does not set it", async () => {
    loopCheckMock.mockReset();
    const res = await callDemo();
    expect(res.status).toBe(200);
    expect(loopCheckMock).not.toHaveBeenCalled();
  });

  it("refuses a paused demo agent with 429 blocked_loop before any hold", async () => {
    loopCheckMock.mockReset();
    loopCheckMock.mockResolvedValue({ state: "paused", retryAfterS: 600 });
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: { loop_breaker: { repeats: 4 } }, s: null }));
    const res = await callDemo();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("600");
    expect((await res.json()).error).toBe("blocked_loop");
    expect(loopCheckMock).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/^[0-9a-f]{64}$/), 4);
    expect(openHoldMock).not.toHaveBeenCalled();
  });
});

// 1.9.0: per-session caps on the demo too, for a run the demo's adapter declares.
describe("the demo and per-session caps (1.9.0)", () => {
  const callRun = () =>
    POST(demoRequest(undefined, { "x-passcontrol-run": "run-1" }), {
      params: Promise.resolve({ provider: "demo", path: ["chat", "completions"] }),
    });

  it("refuses a run past its call cap with 403 blocked_session_cap, before any hold", async () => {
    sessionCheckMock.mockReset();
    sessionCheckMock.mockResolvedValue({ ok: false, reason: "calls" });
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: { session_caps: { calls: 2 } }, s: null }));
    const res = await callRun();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("blocked_session_cap");
    expect(sessionCheckMock).toHaveBeenCalledWith(expect.any(String), "run-1", expect.objectContaining({ calls: 2 }));
    expect(openHoldMock).not.toHaveBeenCalled();
  });

  it("joins a money cap to the demo's hold and answers its refusal as the session's", async () => {
    sessionCheckMock.mockReset();
    sessionCheckMock.mockResolvedValue({ ok: true, calls: 1 });
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: { session_caps: { cents: 5 } }, s: null }));
    openHoldMock.mockResolvedValue({ ok: false, reason: "delegation", link: 1, reserved: 0, reservedMicrocents: 0 });
    const res = await callRun();
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe("blocked_session_cap");
    const hold = openHoldMock.mock.calls[0]![0] as { delegation: { links: { jti: string; capMicrocents: number }[] } };
    expect(hold.delegation.links).toEqual([{ jti: expect.stringMatching(/^ses_[0-9a-f]{40}$/), capMicrocents: 5_000_000 }]);
  });
});


describe("demo admission kill and pass revocation before policy and sender proof", () => {
  it.each([
    ["revoked pass", { platformKill: false, userKill: false, denylist: [], passRevoked: true }],
    ["tenant kill", { platformKill: false, userKill: true, denylist: [], passRevoked: false }],
  ])("routes %s through blocked_killed with receipt header before policy read", async (_label, kill) => {
    readKillStateMock.mockResolvedValueOnce(kill);
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: {}, s: null, sc: "required" }));
    const res = await callDemo();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked_suspended" });
    const receiptId = res.headers.get("x-passcontrol-receipt-id");
    expect(receiptId).toEqual(expect.any(String));
    expect(getCachedAgentPolicyMock).not.toHaveBeenCalled();
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ id: receiptId, status: "blocked_killed" }));
  });
});
