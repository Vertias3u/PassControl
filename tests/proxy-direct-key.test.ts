import { beforeEach, describe, expect, it, vi } from "vitest";
const establishBudgetStateMock = vi.fn();

const {
  verifyVisaMock,
  authenticateDirectAgentKeyMock,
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
  rateLimitFailClosedMock,
  captureSecurityEventMock,
  signReceiptMock,
  notifyWorkspaceMock,
  touchLastSeenMock,
  fetchMock,
} = vi.hoisted(() => ({
  verifyVisaMock: vi.fn(),
  authenticateDirectAgentKeyMock: vi.fn(),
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
  rateLimitFailClosedMock: vi.fn(),
  captureSecurityEventMock: vi.fn(),
  signReceiptMock: vi.fn(),
  notifyWorkspaceMock: vi.fn(async (..._args: unknown[]) => undefined),
  touchLastSeenMock: vi.fn(),
  fetchMock: vi.fn(),
}));

// The proxy now reaches lib/demo/identity.ts to tell the seeded PUBLIC demo
// passport apart from a tenant that holds a demo scope. That module is
// `server-only`, which Next enforces at build time and vitest cannot resolve
// at all — same stub tests/site-demo-routes.test.ts already uses.
// Idea 11: these tests are about other behaviour; the agent has no mission.
vi.mock("@/lib/mission/gate", () => ({ resolveCallMission: async () => ({ kind: "none" }) }));
vi.mock("server-only", () => ({}));
vi.mock("@vercel/functions", () => ({ waitUntil: (promise: unknown) => promise }));
vi.mock("@/lib/auth/visa", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/visa")>()),
  verifyVisa: (...args: unknown[]) => verifyVisaMock(...args),
}));
vi.mock("@/lib/auth/direct-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/direct-key")>()),
  authenticateDirectAgentKey: (...args: unknown[]) => authenticateDirectAgentKeyMock(...args),
}));
vi.mock("@/lib/state/killswitch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/state/killswitch")>()),
  readKillState: (...args: unknown[]) => readKillStateMock(...args),
}));
vi.mock("@/lib/state/redis", () => ({
  // Cloud review A1: the proxy reads the stored endpoint on every deployment now.
  // A warm "no stored address" answer keeps this file on the plain key path.
  getCachedEndpoint: async () => "cccccccc-cccc-4ccc-8ccc-cccccccccccc|",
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
  touchLastSeen: (...args: unknown[]) => touchLastSeenMock(...args),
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
// The soft pause (1.6.0, L4): its readers mocked, the line itself real.
const { readPauseViewMock, readPauseLiftMock } = vi.hoisted(() => ({
  readPauseViewMock: vi.fn(),
  readPauseLiftMock: vi.fn(async (..._a: unknown[]) => false),
}));
vi.mock("@/lib/budget-pause", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/budget-pause")>()),
  readPauseView: (...args: unknown[]) => readPauseViewMock(...args),
}));
vi.mock("@/lib/state/pause", () => ({
  readPauseLift: (...args: unknown[]) => readPauseLiftMock(...args),
  pausePromptOpen: async () => false,
}));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => serviceClientMock() }));
vi.mock("@/lib/crypto/aesgcm", () => ({ seal: async () => "sealed", open: async (v: string) => v }));
vi.mock("@/lib/log", () => ({
  writeLog: (...args: unknown[]) => writeLogMock(...args),
  mirrorSpend: (...args: unknown[]) => mirrorSpendMock(...args),
}));
vi.mock("@/lib/ratelimit", () => ({
  rateLimit: (...args: unknown[]) => rateLimitMock(...args),
  rateLimitFailClosed: (...args: unknown[]) => rateLimitFailClosedMock(...args),
}));
vi.mock("@/lib/observability", () => ({
  captureError: vi.fn(async () => undefined),
  captureSecurityEvent: (...args: unknown[]) => captureSecurityEventMock(...args),
  logFailOpen: vi.fn(),
}));
// Workspace alerts: the real status filter, a spy for the send.
vi.mock("@/lib/alerts/workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/alerts/workspace")>()),
  notifyWorkspace: (...args: unknown[]) => notifyWorkspaceMock(...args),
}));
vi.mock("@/lib/receipt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/receipt")>()),
  signReceipt: (...args: unknown[]) => signReceiptMock(...args),
}));

import { GET, POST } from "@/app/api/v1/[provider]/[...path]/route";

const DIRECT_KEY = `pc_agent_${"A".repeat(43)}`;
const directPrincipal = {
  kind: "direct_key" as const,
  keyId: "00000000-0000-4000-8000-000000000001",
  agentId: "00000000-0000-4000-8000-000000000002",
  userId: "00000000-0000-4000-8000-000000000003",
  scopes: [{ provider: "openai", models: ["gpt-4o-mini"] }],
  budgetTokens: null,
  budgetCents: null,
  spentTokens: 0,
  spentMicrocents: 0,
  suspended: false,
};

function request(headers: Record<string, string> = { "x-api-key": DIRECT_KEY }) {
  return new Request("https://gateway.test/api/v1/openai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9", ...headers },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
  });
}

function call(headers?: Record<string, string>) {
  return POST(request(headers), {
    params: Promise.resolve({ provider: "openai", path: ["v1", "chat", "completions"] }),
  });
}

beforeEach(() => {
  vi.stubEnv("PASSCONTROL_ISSUER", "https://control.test");
  vi.clearAllMocks();
  delete process.env.PASSCONTROL_TRUST_CF_CONNECTING_IP;
  serviceClientMock.mockReturnValue({
    rpc: vi.fn(async () => ({ data: "provider-key", error: null })),
    // Idea 12: an unknown pc_agent_ key, or one beside another credential, is looked up in
    // the tripwire registry. This fixture has no decoys registered.
    from: vi.fn(() => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) })),
  });
  authenticateDirectAgentKeyMock.mockResolvedValue(directPrincipal);
  verifyVisaMock.mockResolvedValue({
    sub: "passport-id",
    agid: "agent-id",
    uid: "user-id",
    jti: "visa-id",
    scope: [{ provider: "openai", models: ["gpt-4o-mini"] }],
    bt: null,
    bc: null,
    st: 0,
    sc: 0,
    ver: 1,
  });
  rateLimitFailClosedMock.mockResolvedValue({ success: true, remaining: 9 });
  rateLimitMock.mockResolvedValue({ success: true, remaining: 599 });
  captureSecurityEventMock.mockResolvedValue(undefined);
  readKillStateMock.mockResolvedValue({ platformKill: false, userKill: false, denylist: [] });
  isSuspendedMock.mockResolvedValue(false);
  openHoldMock.mockResolvedValue({ ok: true, reserved: 1 });
  settleHoldMock.mockResolvedValue(undefined);
  getCachedKeyMock.mockResolvedValue(null);
  setCachedKeyMock.mockResolvedValue(undefined);
  getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: {}, s: null }));
  setCachedAgentPolicyMock.mockResolvedValue(undefined);
  writeLogMock.mockResolvedValue(undefined);
  mirrorSpendMock.mockResolvedValue(undefined);
  signReceiptMock.mockReturnValue("header.payload.signature");
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
  vi.stubGlobal("fetch", fetchMock);
});

// GitHub's clients send `Authorization: token <x>`; the GitHub route reads that
// scheme (owner decision 2026-09-30). The model routes keep exactly the two
// pockets they always had, so a key sent there is still no credential at all.
describe("GitHub's `token` scheme is not read on model routes", () => {
  it("answers the openai route as no credential, without looking the key up", async () => {
    const res = await call({ authorization: `token ${DIRECT_KEY}` });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "missing_visa" });
    expect(authenticateDirectAgentKeyMock).not.toHaveBeenCalled();
  });

  it("answers the keyless demo route the same way", async () => {
    const previous = process.env.PASSCONTROL_DEMO;
    process.env.PASSCONTROL_DEMO = "1";
    try {
      const res = await POST(
        new Request("https://gateway.test/api/v1/demo/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `token ${DIRECT_KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "demo", messages: [{ role: "user", content: "hi" }] }),
        }),
        { params: Promise.resolve({ provider: "demo", path: ["v1", "chat", "completions"] }) }
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: "missing_visa" });
      expect(authenticateDirectAgentKeyMock).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.PASSCONTROL_DEMO;
      else process.env.PASSCONTROL_DEMO = previous;
    }
  });
});

describe("Direct Agent Key gateway authentication", () => {
  it("stays bearer even when its shared agent row requires passport sender proofs", async () => {
    getCachedAgentPolicyMock.mockResolvedValueOnce(
      JSON.stringify({ p: {}, s: null, r: true })
    );

    const res = await call();

    expect(res.status).toBe(200);
    expect(verifyVisaMock).not.toHaveBeenCalled();
  });

  // POLICY_FAIL_CLOSED decides only this path: a passport call with an
  // unreadable row is already refused by its sender-constraint read. Unset, an
  // unreadable policy lets the call proceed; a deployment can choose to refuse.
  describe("an unreadable policy row", () => {
    const unreadablePolicyRow = () => {
      const builder = {
        select: vi.fn(() => builder),
        eq: vi.fn(() => builder),
        maybeSingle: vi.fn(async () => ({ data: null, error: { message: "timeout" } })),
      };
      serviceClientMock.mockReturnValue({
        from: vi.fn(() => builder),
        rpc: vi.fn(async () => ({ data: "provider-key", error: null })),
      });
      getCachedAgentPolicyMock.mockResolvedValue(null);
    };


    it("still proceeds under the self-host default", async () => {
      vi.stubEnv("POLICY_FAIL_CLOSED", undefined as unknown as string);
      try {
        unreadablePolicyRow();
        const res = await call();
        expect(res.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("rate-limits the client IP before the database lookup", async () => {
    await call();
    expect(rateLimitFailClosedMock).toHaveBeenCalledWith(
      "direct-key-ip:203.0.113.9",
      expect.any(Number),
      expect.any(Number)
    );
    expect(rateLimitFailClosedMock.mock.invocationCallOrder[0]).toBeLessThan(
      authenticateDirectAgentKeyMock.mock.invocationCallOrder[0]!
    );
  });

  it("ignores a spoofed Cloudflare header outside the Workers deployment", async () => {
    await call({
      "x-api-key": DIRECT_KEY,
      "cf-connecting-ip": "198.51.100.42",
      "x-forwarded-for": "203.0.113.250",
    });
    expect(rateLimitFailClosedMock).toHaveBeenCalledWith(
      "direct-key-ip:203.0.113.250",
      expect.any(Number),
      expect.any(Number)
    );
  });

  it("trusts Cloudflare's edge-provided IP only when the deployment opts in", async () => {
    process.env.PASSCONTROL_TRUST_CF_CONNECTING_IP = "true";
    await call({
      "x-api-key": DIRECT_KEY,
      "cf-connecting-ip": "198.51.100.42",
      "x-forwarded-for": "203.0.113.250",
    });
    expect(rateLimitFailClosedMock).toHaveBeenCalledWith(
      "direct-key-ip:198.51.100.42",
      expect.any(Number),
      expect.any(Number)
    );
  });

  it("refuses killed, suspended, or rate-limited agents before later admission work", async () => {
    rateLimitMock.mockResolvedValueOnce({ success: false, remaining: 0 });
    expect((await call()).status).toBe(429);

    vi.clearAllMocks();
    rateLimitFailClosedMock.mockResolvedValue({ success: true, remaining: 9 });
    rateLimitMock.mockResolvedValue({ success: true, remaining: 599 });
    authenticateDirectAgentKeyMock.mockResolvedValue(directPrincipal);
    readKillStateMock.mockResolvedValue({ platformKill: true, userKill: false, denylist: [] });
    isSuspendedMock.mockResolvedValue(false);
    expect((await call()).status).toBe(403);

    vi.clearAllMocks();
    rateLimitFailClosedMock.mockResolvedValue({ success: true, remaining: 9 });
    rateLimitMock.mockResolvedValue({ success: true, remaining: 599 });
    authenticateDirectAgentKeyMock.mockResolvedValue(directPrincipal);
    readKillStateMock.mockResolvedValue({ platformKill: false, userKill: false, denylist: [] });
    isSuspendedMock.mockResolvedValue(true);
    expect((await call()).status).toBe(403);
  });

  /**
   * S3-05. The test above proves all three controls stop the call before later
   * work. It says nothing about the order AMONG them, and its title reads as
   * though it does — which is how this survived.
   *
   * `rateLimit` MUTATES a fixed-window counter: `RATE_LIMIT_LUA` increments
   * first and decides afterwards. Running it before the revocation gate meant
   * every refused call from a killed tenant or a suspended agent still spent the
   * legitimate agent's allowance. An attacker holding a stopped credential could
   * hold the counter above its threshold for the whole incident, so the moment
   * the operator disarmed the kill switch the honest traffic met 429s — and
   * continued attacker traffic kept it there. That turns a kill switch into
   * something you cannot cleanly come back from.
   */
  /**
   * Found live 2026-09-21: a suspended agent's Direct Agent Key answered 401
   * `invalid_credential` and wrote NO audit row, because the lookup RPC hid
   * suspended agents. The durable record of a suspension is `agents.status`;
   * the Redis flag is the hot-path copy. Either one alone must refuse.
   */
  it("refuses a suspended agent with 403 blocked_suspended and an audit row, even when Redis has no flag", async () => {
    authenticateDirectAgentKeyMock.mockResolvedValue({ ...directPrincipal, suspended: true });
    isSuspendedMock.mockResolvedValue(false);

    const res = await call();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked_suspended" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openHoldMock).not.toHaveBeenCalled();
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "blocked_suspended",
        agentId: directPrincipal.agentId,
        userId: directPrincipal.userId,
      })
    );
    const logged = writeLogMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(logged.inputTokens ?? 0).toBe(0);
    expect(logged.outputTokens ?? 0).toBe(0);
    expect(logged.costMicrocents ?? 0).toBe(0);
  });

  it("keeps enforcing scope for a principal that carries no suspended field", async () => {
    // To the gate, `suspended: undefined` means "not read yet" and skips every
    // later step. Folding the database flag in must never produce undefined.
    const { suspended: _omitted, ...withoutField } = directPrincipal;
    authenticateDirectAgentKeyMock.mockResolvedValue(withoutField);
    const res = await POST(
      new Request("https://gateway.test/api/v1/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": DIRECT_KEY },
        body: JSON.stringify({ model: "gpt-4o", messages: [] }),
      }),
      { params: Promise.resolve({ provider: "openai", path: ["v1", "chat", "completions"] }) }
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked_scope" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("tells the workspace about a scope refusal, after answering, with the model it asked for", async () => {
    notifyWorkspaceMock.mockClear();
    const res = await POST(
      new Request("https://gateway.test/api/v1/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": DIRECT_KEY },
        body: JSON.stringify({ model: "gpt-4o", messages: [] }),
      }),
      { params: Promise.resolve({ provider: "openai", path: ["v1", "chat", "completions"] }) }
    );
    expect(res.status).toBe(403);
    expect(notifyWorkspaceMock).toHaveBeenCalledOnce();
    expect(notifyWorkspaceMock).toHaveBeenCalledWith({
      userId: directPrincipal.userId,
      agentId: directPrincipal.agentId,
      type: "refused",
      status: "blocked_scope",
      model: "gpt-4o",
      origin: process.env.PASSCONTROL_ISSUER,
    });
  });

  it("does not alert when the owner's own suspension refuses the call", async () => {
    notifyWorkspaceMock.mockClear();
    authenticateDirectAgentKeyMock.mockResolvedValue({ ...directPrincipal, suspended: true });
    const res = await POST(
      new Request("https://gateway.test/api/v1/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": DIRECT_KEY },
        body: JSON.stringify({ model: "gpt-5-mini", messages: [] }),
      }),
      { params: Promise.resolve({ provider: "openai", path: ["v1", "chat", "completions"] }) }
    );
    expect(res.status).toBe(403);
    expect(notifyWorkspaceMock).not.toHaveBeenCalled();
  });

  it("still refuses on the Redis flag alone for a principal the database reports active", async () => {
    authenticateDirectAgentKeyMock.mockResolvedValue({ ...directPrincipal, suspended: false });
    isSuspendedMock.mockResolvedValue(true);
    const res = await call();
    expect(res.status).toBe(403);
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ status: "blocked_suspended" }));
  });

  it("does not spend the rate-limit allowance on a call revocation has already refused", async () => {
    for (const state of [
      { platformKill: true, userKill: false, denylist: [] as string[], suspended: false },
      { platformKill: false, userKill: true, denylist: [] as string[], suspended: false },
      { platformKill: false, userKill: false, denylist: [] as string[], suspended: true },
    ]) {
      vi.clearAllMocks();
      rateLimitFailClosedMock.mockResolvedValue({ success: true, remaining: 9 });
      rateLimitMock.mockResolvedValue({ success: true, remaining: 599 });
      authenticateDirectAgentKeyMock.mockResolvedValue(directPrincipal);
      readKillStateMock.mockResolvedValue({
        platformKill: state.platformKill,
        userKill: state.userKill,
        denylist: state.denylist,
      });
      isSuspendedMock.mockResolvedValue(state.suspended);

      expect((await call()).status).toBe(403);
      // Never touched. Not "called and ignored" — the counter must not move.
      expect(rateLimitMock).not.toHaveBeenCalled();
    }
  });

  it("still takes the rate limit for a call revocation permits", async () => {
    // The counter has to keep working. A reorder that quietly stopped taking it
    // would pass the assertion above and delete the DoS guard.
    vi.clearAllMocks();
    rateLimitFailClosedMock.mockResolvedValue({ success: true, remaining: 9 });
    rateLimitMock.mockResolvedValue({ success: false, remaining: 0 });
    authenticateDirectAgentKeyMock.mockResolvedValue(directPrincipal);
    readKillStateMock.mockResolvedValue({ platformKill: false, userKill: false, denylist: [] });
    isSuspendedMock.mockResolvedValue(false);

    expect((await call()).status).toBe(429);
    expect(rateLimitMock).toHaveBeenCalledWith(
      expect.stringContaining("proxy:"),
      expect.any(Number),
      expect.any(Number)
    );
  });


  it("accepts x-api-key, bypasses visa verification, and records direct identity", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(verifyVisaMock).not.toHaveBeenCalled();
    expect(authenticateDirectAgentKeyMock).toHaveBeenCalledWith(expect.anything(), DIRECT_KEY);
    expect(signReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        authMethod: "direct_key",
        agentAccessKeyId: directPrincipal.keyId,
        credentialUseId: expect.any(String),
      })
    );
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        authMethod: "direct_key",
        agentAccessKeyId: directPrincipal.keyId,
        credentialUseId: expect.any(String),
      })
    );
  });

  it("blocks garbage-key floods before Supabase and fails closed when Redis is unreadable", async () => {
    rateLimitFailClosedMock.mockResolvedValue({ success: false, remaining: 0, unreadable: true });
    const res = await call();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "authentication_rate_limit_unavailable" });
    expect(authenticateDirectAgentKeyMock).not.toHaveBeenCalled();
  });

  it("answers a limited source with 429 without touching Supabase", async () => {
    rateLimitFailClosedMock.mockResolvedValue({ success: false, remaining: 0 });
    const res = await call();
    expect(res.status).toBe(429);
    expect(authenticateDirectAgentKeyMock).not.toHaveBeenCalled();
  });

  it("fails closed when direct-key storage is unavailable", async () => {
    authenticateDirectAgentKeyMock.mockRejectedValue(new Error("direct_key_lookup_failed"));
    const res = await call();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "authentication_unavailable" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps Authorization Bearer precedence when both headers are present", async () => {
    const res = await call({ authorization: "Bearer passport.visa.value", "x-api-key": DIRECT_KEY });
    expect(res.status).toBe(200);
    expect(verifyVisaMock).toHaveBeenCalledWith("passport.visa.value");
    expect(rateLimitFailClosedMock).not.toHaveBeenCalled();
    expect(authenticateDirectAgentKeyMock).not.toHaveBeenCalled();
  });

  // ── last-seen ──────────────────────────────────────────────────────────────
  //
  // `touchLastSeen` had exactly two callers — the challenge and the visa mint —
  // both of which a direct key skips entirely. So `lastseen:<agid>` was never
  // written for a direct-key agent, the reconcile cron had nothing to flush,
  // and `agents.last_seen_at` stayed NULL however many calls the agent made.
  // Observed on production 2026-08-17: the fleet table read "never" for an
  // agent whose most recent call was twelve minutes old.
  describe("last-seen", () => {
    it("stamps it once the key is accepted", async () => {
      const res = await call();
      expect(res.status).toBe(200);
      expect(touchLastSeenMock).toHaveBeenCalledWith(directPrincipal.agentId);
    });

    it("stamps on authentication, not on a cleared call", async () => {
      // Same meaning the passport path already gives it: the challenge stamps
      // before any gate runs. A suspended agent that presents a valid key WAS
      // seen — that is exactly when an operator most wants to know it is live.
      isSuspendedMock.mockResolvedValue(true);
      const res = await call();
      expect(res.status).toBe(403);
      expect(touchLastSeenMock).toHaveBeenCalledWith(directPrincipal.agentId);
    });

    it("never stamps for a credential that was not authenticated", async () => {
      authenticateDirectAgentKeyMock.mockResolvedValue(null);
      const res = await call();
      expect(res.status).toBe(401);
      expect(touchLastSeenMock).not.toHaveBeenCalled();
    });

    it("cannot fail the call when Redis is unwritable", async () => {
      // It is a presentation stamp on the money path. It must never be able to
      // refuse, delay, or 500 a call that the gate already cleared.
      touchLastSeenMock.mockRejectedValue(new Error("redis down"));
      const res = await call();
      expect(res.status).toBe(200);
    });
  });
});

// Sprint Q5 (D1): the Direct Agent Key door records declared lineage exactly as
// the passport door does. The headers arrive straight from the client (no
// sidecar), and remain declared, never identity: the row is still a direct_key row.
describe("declared lineage on the Direct Agent Key door", () => {
  it("rides to the log with the direct-key identity unchanged", async () => {
    const res = await call({
      "x-api-key": DIRECT_KEY,
      "session-id": "01a00000-0000-7000-8000-000000000001",
      "thread-id": "01a00000-0000-7000-8000-000000000004",
      "x-codex-parent-thread-id": "01a00000-0000-7000-8000-000000000001",
      "x-openai-subagent": "collab_spawn",
      originator: "codex_exec",
    });
    expect(res.status).toBe(200);
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        authMethod: "direct_key",
        lineage: { kind: "codex", session: "01a00000-0000-7000-8000-000000000001", agent: "01a00000-0000-7000-8000-000000000004", parent: null },
      })
    );
  });

  it("is null without lineage headers", async () => {
    await call();
    expect(writeLogMock.mock.calls[0]?.[0]?.lineage ?? null).toBeNull();
  });
});

// The soft pause sits after the passport and Direct Agent Key paths join, so a
// direct key meets the same line (1.6.0, L4).
describe("the soft pause on a Direct Agent Key", () => {
  it("pauses a direct key's agent at its line, before any hold", async () => {
    getCachedAgentPolicyMock.mockResolvedValueOnce(
      JSON.stringify({ p: {}, s: null, r: "off", be: "epoch-1", bs: true, bk: true, bt: null, bc: 1000, pdk: true, pdp: null, pdc: null, ppk: true, ppc: 50 })
    );
    readPauseViewMock.mockResolvedValueOnce({
      tokens: null,
      cost: { limit_microcents: 10 * 100_000_000, used_microcents: 6 * 100_000_000, remaining_microcents: 4 * 100_000_000 },
      period: null,
    });
    const res = await call();
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe("blocked_budget_pause");
    expect(body.message).toMatch(/its total spend is 60% of its budget \(\$6\.00 of \$10\.00\), past the 50% pause line/);
    expect(JSON.stringify(body)).not.toContain("provider-key");
    // A lifetime cap's pause clears only when the owner says so: no retry-after.
    expect(res.headers.get("retry-after")).toBeNull();
    expect(readPauseViewMock).toHaveBeenCalledWith(directPrincipal.agentId, expect.objectContaining({ capMicrocents: 10 * 100_000_000 }), expect.any(Number));
    expect(openHoldMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
