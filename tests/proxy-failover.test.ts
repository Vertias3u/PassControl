import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const establishBudgetStateMock = vi.fn();
import { bytesToBase64url } from "@/lib/encoding";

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
  readProvidersWithKeysMock,
  readFallbacksMock,
  order,
} = vi.hoisted(() => ({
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
  readProvidersWithKeysMock: vi.fn(),
  readFallbacksMock: vi.fn(),
  order: [] as string[],
}));

// The proxy now reaches lib/demo/identity.ts to tell the seeded PUBLIC demo
// passport apart from a tenant that holds a demo scope. That module is
// `server-only`, which Next enforces at build time and vitest cannot resolve
// at all — same stub tests/site-demo-routes.test.ts already uses.
// Idea 11: these tests are about other behaviour; the agent has no mission.
vi.mock("@/lib/mission/gate", () => ({ resolveCallMission: async () => ({ kind: "none" }) }));
vi.mock("server-only", () => ({}));
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));
vi.mock("@/lib/auth/visa", () => ({
  extractVisaToken: (headers: Headers) => headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
  verifyVisa: (...args: unknown[]) => verifyVisaMock(...args),
}));
vi.mock("@/lib/state/killswitch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/state/killswitch")>()),
  readKillState: (...args: unknown[]) => readKillStateMock(...args),
}));
// Per test: which provider's credential has a stored address. Default: none.
let endpointFor: (agentId: string, provider: string) => Promise<string | null> = async () => "cccccccc-cccc-4ccc-8ccc-cccccccccccc|";

vi.mock("@/lib/state/redis", () => ({
  // Cloud review A1: the proxy reads the stored endpoint on every deployment now.
  // A warm "no stored address" answer keeps this file on the plain key path.
  getCachedEndpoint: (agentId: string, provider: string) => endpointFor(agentId, provider),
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
    // The ORDER tags stay on this boundary, because the invariant they pin —
    // the held attempt is settled BEFORE the next attempt opens — is a property
    // of these calls and not of Redis. Moving them here with the functions is
    // what keeps the mutation-tested ordering assertion below alive across the
    // rename; asserting invocation order alone still passes with the bug live,
    // which is why that test checks completion rather than invocation.
    openHold: (...args: unknown[]) => {
      order.push("reserve");
      return openHoldMock(...args);
    },
    settleKnown: (p: Record<string, unknown>) => {
      order.push("release");
      return settle("complete", p);
    },
    settleUnknown: (p: Record<string, unknown>) => {
      order.push("release");
      return settle("usage_unknown", p);
    },
    releaseUndispatched: (p: Record<string, unknown>) => {
      order.push("release");
      return settle("not_dispatched", p);
    },
    // Always granted here: this suite asserts what the proxy does AROUND the
    // dispatch boundary, not the boundary itself
    // (tests/proxy-dispatch-permission.test.ts). Deliberately NOT pushed onto
    // `order`: the ordering assertions here are about reserve-vs-release across
    // two attempts, and a third token would only make them harder to read.
    consumeDispatchPermission: async () => ({ granted: true }),
    establishBudgetState: (...args: unknown[]) => establishBudgetStateMock(...args),
  };
});
vi.mock("@/lib/supabase", () => ({ serviceClient: () => serviceClientMock() }));
vi.mock("@/lib/crypto/aesgcm", () => ({ seal: async () => "sealed", open: async (v: string) => v }));
vi.mock("@/lib/log", () => ({
  writeLog: (...args: unknown[]) => writeLogMock(...args),
  mirrorSpend: (...args: unknown[]) => mirrorSpendMock(...args),
}));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: (...args: unknown[]) => rateLimitMock(...args) }));
vi.mock("@/lib/providers/available", () => ({
  readProvidersWithKeys: (...args: unknown[]) => readProvidersWithKeysMock(...args),
}));
// Bet D: a worker's revocation read. Clear unless a test says otherwise.
vi.mock("@/lib/state/delegation", () => ({ readDelegationRevocation: async () => false }));
vi.mock("@/lib/state/fallbacks", () => ({
  readCurrentAgentFallbacks: (...args: unknown[]) => readFallbacksMock(...args),
}));

import { GET, POST } from "@/app/api/v1/[provider]/[...path]/route";

const GROQ = { provider: "groq", model: "llama-3.3-70b" };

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
  scope: [
    { provider: "openai", models: ["gpt-4o-mini"] },
    { provider: "groq", models: ["llama-3.3-70b"] },
  ],
};

function upstream(body: string, status: number, contentType = "application/json") {
  return new Response(body, {
    status,
    headers: { "content-type": contentType, "content-length": String(body.length) },
  });
}

const QUOTA = JSON.stringify({
  error: { message: "quota", type: "insufficient_quota", code: "insufficient_quota" },
});

async function callProxy() {
  const req = new Request("https://gateway.test/api/v1/openai/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer visa", "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
  });
  return POST(req, { params: Promise.resolve({ provider: "openai", path: ["chat", "completions"] }) });
}

/** The provider each upstream call actually went to, in order. */
function forwardedTo() {
  return fetchMock.mock.calls.map(([url]) => new URL(String(url)).host);
}

function loggedStatuses() {
  return writeLogMock.mock.calls.map(([entry]) => entry.status);
}

beforeEach(() => {
  order.length = 0;
  for (const m of [
    verifyVisaMock, serviceClientMock, openHoldMock, settleHoldMock,
    getCachedKeyMock, setCachedKeyMock, getCachedAgentPolicyMock, setCachedAgentPolicyMock,
    readKillStateMock, isSuspendedMock, writeLogMock, mirrorSpendMock, rateLimitMock,
    fetchMock, readProvidersWithKeysMock, readFallbacksMock,
  ]) m.mockReset();

  verifyVisaMock.mockResolvedValue(baseClaims);
  serviceClientMock.mockReturnValue({ rpc: vi.fn(async () => ({ data: "provider-key", error: null })) });
  openHoldMock.mockResolvedValue({ ok: true, reserved: 1 });
  settleHoldMock.mockResolvedValue(undefined);
  getCachedKeyMock.mockResolvedValue(null);
  setCachedKeyMock.mockResolvedValue(undefined);
  getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: {}, s: null }));
  setCachedAgentPolicyMock.mockResolvedValue(undefined);
  readKillStateMock.mockResolvedValue({ platformKill: false, userKill: false, denylist: [] });
  isSuspendedMock.mockResolvedValue(false);
  writeLogMock.mockResolvedValue(undefined);
  mirrorSpendMock.mockResolvedValue(undefined);
  rateLimitMock.mockResolvedValue({ success: true, remaining: 1 });
  readProvidersWithKeysMock.mockResolvedValue(["openai", "groq"]);
  readFallbacksMock.mockResolvedValue([GROQ]);
  vi.stubGlobal("fetch", fetchMock);
});

describe("the retry allowlist", () => {
  it.each([
    ["credit exhaustion", QUOTA, 429],
    ["a rate limit", JSON.stringify({ error: { code: "rate_limit_exceeded" } }), 429],
    ["a 500", "{}", 500],
    ["a 503", "{}", 503],
  ])("fails over on %s", async (_label, body, status) => {
    fetchMock.mockResolvedValueOnce(upstream(body, status));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    const res = await callProxy();

    expect(res.status).toBe(200);
    expect(forwardedTo()).toEqual(["api.openai.com", "api.groq.com"]);
  });

  it("fails over when the connection drops", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    expect((await callProxy()).status).toBe(200);
    expect(forwardedTo()).toEqual(["api.openai.com", "api.groq.com"]);
  });

  // The allowlist's whole point: a 400 says something about the request, so a
  // second provider gets the same broken call and a second key is spent on it.
  it.each([400, 401, 403, 404])("never fails over on a %s", async (status) => {
    fetchMock.mockResolvedValue(upstream(JSON.stringify({ error: { message: "bad" } }), status));

    const res = await callProxy();

    expect(res.status).toBe(status);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never fails over once the provider has started answering", async () => {
    // A 200 is terminal even if the body later fails — there is nothing to fail
    // over from once bytes are on their way to the client.
    fetchMock.mockResolvedValue(
      new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    );

    expect((await callProxy()).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("a fallback is re-checked, never trusted", () => {
  it("skips a fallback outside the visa's scope", async () => {
    verifyVisaMock.mockResolvedValue({ ...baseClaims, scope: [{ provider: "openai", models: ["gpt-4o-mini"] }] });
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    const res = await callProxy();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Falls back to phase 1's answer: the structured 402.
    expect(res.status).toBe(402);
  });

  // Under a dollar limit a fallback's model must be priceable, as the primary's
  // is (lib/gate.ts `endpoint:unpriced_model`); otherwise failover would be a way
  // round the limit. The fixture's groq model has no price row.
  it("skips a fallback whose model has no price, under a dollar limit", async () => {
    verifyVisaMock.mockResolvedValue({ ...baseClaims, bc: 500 });
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    await callProxy();

    expect(forwardedTo()).toEqual(["api.openai.com"]);
  });

  it("still fails over to a priced fallback under the same dollar limit", async () => {
    verifyVisaMock.mockResolvedValue({
      ...baseClaims,
      bc: 500,
      scope: [...baseClaims.scope, { provider: "groq", models: ["openai/gpt-oss-20b"] }],
    });
    readFallbacksMock.mockResolvedValue([{ provider: "groq", model: "openai/gpt-oss-20b" }]);
    fetchMock
      .mockResolvedValueOnce(upstream(QUOTA, 429))
      .mockResolvedValueOnce(upstream(JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }), 200));

    const res = await callProxy();

    expect(forwardedTo()).toEqual(["api.openai.com", "api.groq.com"]);
    expect(res.status).toBe(200);
  });

  // A request option is judged for the provider it goes to. Groq ignores OpenAI's
  // `prompt_cache_options`, so the primary passes the check; failing over to OpenAI
  // would carry a 12-hour cache write (2.5x input) the table counts at 1.25x.
  it("skips a fallback whose provider would bill a request option above its row, under a dollar limit", async () => {
    verifyVisaMock.mockResolvedValue({
      ...baseClaims,
      bc: 500,
      scope: [...baseClaims.scope, { provider: "groq", models: ["openai/gpt-oss-20b"] }],
    });
    readFallbacksMock.mockResolvedValue([{ provider: "openai", model: "gpt-4o-mini" }]);
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    const req = new Request("https://gateway.test/api/v1/groq/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer visa", "content-type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "user", content: "hi" }],
        prompt_cache_options: { ttl: "12h" },
      }),
    });
    await POST(req, { params: Promise.resolve({ provider: "groq", path: ["chat", "completions"] }) });

    expect(forwardedTo()).toEqual(["api.groq.com"]);
  });

  // The security-grade case. A deny rule names a provider AND models, so a
  // fallback that bypassed it would silently defeat a rule the operator wrote.
  it("skips a fallback a policy deny rule forbids", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(
      JSON.stringify({ p: { deny: [{ provider: "groq", models: ["*"] }] }, s: null })
    );
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    await callProxy();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(forwardedTo()).toEqual(["api.openai.com"]);
  });

  // Trust boundary #3: revocation is instant. Failover puts an extra round-trip
  // between the first kill read and the second call going out.
  // Trust boundary #3 again, and written so the kill switch is provably the
  // cause. "one fetch happened" alone would also be true if the fallback were
  // skipped for scope, for a missing key, or by a `qualifies` bug that refused
  // everything — so the identical setup with the switch CLEAR has to fail over.
  it("stops failing over if the kill switch is armed between attempts", async () => {
    fetchMock.mockImplementation(async () => {
      readKillStateMock.mockResolvedValue({ platformKill: true, userKill: false, denylist: [] });
      return upstream(QUOTA, 429);
    });
    await callProxy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Control: everything else identical, switch never armed → it does fail over.
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));
    readKillStateMock.mockReset().mockResolvedValue({
      platformKill: false,
      userKill: false,
      denylist: [],
    });
    await callProxy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops failing over if the agent is suspended between attempts", async () => {
    fetchMock.mockImplementation(async () => {
      isSuspendedMock.mockResolvedValue(true);
      return upstream(QUOTA, 429);
    });
    await callProxy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));
    isSuspendedMock.mockReset().mockResolvedValue(false);
    await callProxy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("skips a fallback with no stored provider key", async () => {
    serviceClientMock.mockReturnValue({
      rpc: vi
        .fn()
        .mockResolvedValueOnce({ data: "provider-key", error: null })
        .mockResolvedValue({ data: null, error: null }),
    });
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    const res = await callProxy();

    // Only the primary reached a provider; the client gets the primary's answer,
    // not the fallback's missing-key problem.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(402);
  });
});

// Cloud review 2026-11-03, A3: the decrypt RPC's `error` was ignored, so a database
// that failed to answer read as "no key stored". The fallback was then skipped under a
// row that told the operator to go and add a key they already had.
// Cloud review 2026-11-03, A1: a fallback whose key was saved with an address this
// deployment does not admit is skipped, never sent to its provider's own host, and
// its key is never read.
describe("a fallback with a stored address the gate refuses (A1)", () => {
  afterEach(() => {
    endpointFor = async () => "cccccccc-cccc-4ccc-8ccc-cccccccccccc|";
  });

  it("is skipped, and the client gets the primary's answer", async () => {
    endpointFor = async (_agent, provider) =>
      provider === "groq" ? "cccccccc-cccc-4ccc-8ccc-cccccccccccc|http://10.1.2.3:8000/v1" : "dddddddd-dddd-4ddd-8ddd-dddddddddddd|";
    const rpc = vi.fn(async () => ({ data: "provider-key", error: null }));
    serviceClientMock.mockReturnValue({ rpc });
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    const res = await callProxy();

    expect(res.status).toBe(402);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("groq");
    // Only the primary's key was fetched.
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe("a decrypt read that fails is not a missing key (A3)", () => {
  it("still skips the fallback, but records the read failure, not no_provider_key", async () => {
    serviceClientMock.mockReturnValue({
      rpc: vi
        .fn()
        .mockResolvedValueOnce({ data: "provider-key", error: null })
        .mockResolvedValue({ data: null, error: { message: "connection reset" } }),
    });
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    const res = await callProxy();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(402);
    await vi.waitFor(() => expect(loggedStatuses()).toContain("credential_unavailable"));
    expect(loggedStatuses()).not.toContain("no_provider_key");
  });
});

describe("budget across attempts", () => {
  // The ordering bug this is written to catch: reconcileBudget DECRBYs `reserved`
  // while the reserve script INCRBYs it and compares the total against the cap.
  // Deferring the release lets the next attempt see a doubled reservation.
  // Asserting both merely "happened" would pass while that bug is live.
  it("releases the failed attempt BEFORE reserving for the next", async () => {
    // Invocation order is not the property under test and would pass even with
    // the bug: reconcileBudget is *called* before the loop continues either way.
    // What matters is that the Redis round-trip has COMPLETED, so the next
    // reserve cannot see the previous attempt's tokens still counted. So the
    // release is made genuinely slow and its completion recorded separately.
    settleHoldMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("release-done");
    });
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();

    const firstReleaseDone = order.indexOf("release-done");
    const secondReserve = order.lastIndexOf("reserve");
    expect(firstReleaseDone).toBeGreaterThan(-1);
    expect(secondReserve).toBeGreaterThan(order.indexOf("reserve"));
    expect(firstReleaseDone).toBeLessThan(secondReserve);
  });

  it("takes one reservation per attempt, each with its own id", async () => {
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();

    // One HOLD per attempt, each with its own id — the reason the id is per
    // attempt and not per request. A shared id would make the second attempt's
    // settle read as a replay of the first and silently skip a real charge.
    const ids = openHoldMock.mock.calls.map(([a]) => a.attemptId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(settleHoldMock.mock.calls.map(([a]) => a.attemptId)).toEqual(ids);
  });

  it("records the failed attempt with zero spend and the successful one with usage", async () => {
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(
      upstream(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } }), 200)
    );

    await callProxy();

    expect(loggedStatuses()).toEqual(["provider_exhausted", "ok"]);
    // A 429 that the classifier read as credit_exhausted is the provider
    // DECLINING before it did any work — `mayHaveBeenBilled` says so — so the
    // failed attempt settles complete at zero and its hold is fully released.
    // Contrast the upstream_5xx case below, which may have been billed.
    expect(settleHoldMock.mock.calls[0]?.[0]).toMatchObject({
      outcome: "complete",
      tokens: 0,
      microcents: 0,
    });
  });
});

describe("policy rate limiting is charged per client request, not per attempt", () => {
  it("does not take a second hourly reading when it fails over", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(
      JSON.stringify({ p: { max_requests_per_hour: 10 }, s: null })
    );
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(
      upstream(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } }), 200)
    );

    await callProxy();

    // Pinned first: a world where no failover happened would make the reading
    // count trivially correct and prove nothing.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // rateLimit MUTATES, so a second reading is a second charge against an
    // allowance the operator wrote about the agent, not about our retries.
    const hourly = rateLimitMock.mock.calls.filter(([key]) => String(key).startsWith("policy-hour:"));
    expect(hourly).toHaveLength(1);
  });
});


describe("the receipt chain", () => {
  it("gives each attempt its own receipt and returns the last one's id", async () => {
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    const res = await callProxy();

    const ids = writeLogMock.mock.calls.map(([entry]) => entry.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(res.headers.get("x-passcontrol-receipt-id")).toBe(ids[1]);
  });

  it("records each attempt against the provider that actually served it", async () => {
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();

    expect(writeLogMock.mock.calls.map(([e]) => [e.provider, e.model])).toEqual([
      ["openai", "gpt-4o-mini"],
      ["groq", "llama-3.3-70b"],
    ]);
  });
});

// The headline artifact of failover, verified on the real signed receipts the
// proxy produced rather than on the inputs it was handed.
describe("the signed receipt chain", () => {
  // base64url of 32 raw bytes, the same shape tests/receipt.test.ts uses.
  const SEED = bytesToBase64url(new Uint8Array(32).fill(7));

  function claimsOf(jws: string): Record<string, unknown> {
    const payload = jws.split(".")[1] ?? "";
    const padded = payload.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)));
  }

  function receipts() {
    return writeLogMock.mock.calls.map(([entry]) => {
      expect(entry.receipt, "the proxy signed no receipt").toBeTruthy();
      return { id: entry.id as string, claims: claimsOf(entry.receipt as string) };
    });
  }

  beforeEach(() => {
    process.env.INSTANCE_SIGNING_KEY = SEED;
    process.env.PASSCONTROL_ISSUER = "https://gw.example.com";
  });

  it("links the successful attempt back to the one it replaced", async () => {
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();
    const [failed, succeeded] = receipts();

    // The failed attempt started the chain: it followed nothing.
    expect(failed?.claims).not.toHaveProperty("prev");
    expect(failed?.claims).not.toHaveProperty("why");

    // The successful one names what it replaced and why it moved.
    expect(succeeded?.claims.prev).toBe(failed?.id);
    expect(succeeded?.claims.why).toBe("credit_exhausted");
  });

  it("carries the reason the attempt actually failed, not a generic one", async () => {
    fetchMock.mockResolvedValueOnce(upstream("{}", 503));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();

    // upstream_5xx is one of the two reasons where the first provider may
    // already have billed the call — the distinction a reader needs.
    expect(receipts()[1]?.claims.why).toBe("upstream_5xx");
  });

  // Both attempts digest the CLIENT's bytes, which do not change. That is
  // exactly why a shared digest is not a link and `prev` has to be explicit —
  // matching two receipts by digest coincidence is a guess.
  it("gives both attempts the same request digest, and links them anyway", async () => {
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();
    const [failed, succeeded] = receipts();

    expect(succeeded?.claims.req).toEqual(failed?.claims.req);
    expect(succeeded?.claims.prev).toBe(failed?.id);
  });

  it("records each attempt against the provider that served it, and keeps ver at 1", async () => {
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();
    const [failed, succeeded] = receipts();

    expect(failed?.claims.prov).toBe("openai");
    expect(succeeded?.claims.prov).toBe("groq");
    expect(succeeded?.claims.mdl).toBe("llama-3.3-70b");
    // Additive claims must not invalidate a verifier already in the field.
    expect(failed?.claims.ver).toBe(1);
    expect(succeeded?.claims.ver).toBe(1);
  });

  it("writes no chain claims at all on a call that never failed over", async () => {
    readFallbacksMock.mockResolvedValue([]);
    fetchMock.mockResolvedValue(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();
    const [only] = receipts();

    expect(only?.claims).not.toHaveProperty("prev");
    expect(only?.claims).not.toHaveProperty("why");
  });
});

describe("the attempt cap", () => {
  it("never exceeds one primary plus the configured fallbacks", async () => {
    readFallbacksMock.mockResolvedValue([
      { provider: "groq", model: "llama-3.3-70b" },
      { provider: "mistral", model: "mistral-large" },
      { provider: "together", model: "llama-3" },
    ]);
    verifyVisaMock.mockResolvedValue({
      ...baseClaims,
      scope: [
        { provider: "openai", models: ["*"] },
        { provider: "groq", models: ["*"] },
        { provider: "mistral", models: ["*"] },
        { provider: "together", models: ["*"] },
      ],
    });
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    await callProxy();

    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("does nothing different when no fallbacks are configured", async () => {
    readFallbacksMock.mockResolvedValue([]);
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));

    const res = await callProxy();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(402);
    expect(loggedStatuses()).toEqual(["provider_exhausted"]);
  });
});

// ── The shadow verdict is per ATTEMPT, not per call ──────────────────────────
//
// The live policy is re-evaluated for every fallback — that is what stops a
// fallback bypassing a deny rule the operator wrote. The shadow verdict has to
// be re-evaluated on exactly the same terms, or the panel counts an Anthropic
// attempt as one the draft would allow when the draft denies Anthropic
// specifically. The numbers are what an operator promotes on.
describe("the shadow verdict follows the attempt, not the primary", () => {
  /** The verdict recorded against each attempt, with any revision stamp removed. */
  function loggedShadow() {
    return writeLogMock.mock.calls.map(([entry]) =>
      typeof entry.policyShadowWould === "string"
        ? entry.policyShadowWould.split("@")[0]
        : entry.policyShadowWould
    );
  }

  it("records the fallback's own verdict when the draft denies only the fallback", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(
      JSON.stringify({ p: {}, s: { deny: [{ provider: "groq", models: ["*"] }] } })
    );
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(
      upstream(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } }), 200)
    );

    await callProxy();

    expect(loggedStatuses()).toEqual(["provider_exhausted", "ok"]);
    // The primary is OpenAI and the draft says nothing about OpenAI; the
    // fallback is the provider the draft denies. Inheriting the primary's
    // "allow" reports a Groq attempt the draft would have suppressed.
    expect(loggedShadow()).toEqual(["allow", "deny:policy"]);
  });

  it("records the fallback's own verdict when the draft denies only the primary", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(
      JSON.stringify({ p: {}, s: { deny: [{ provider: "openai", models: ["*"] }] } })
    );
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();

    // The inverse: inheriting would overcount would-block attempts.
    expect(loggedShadow()).toEqual(["deny:policy", "allow"]);
  });

  // The constraint that must survive the fix. rateLimit() MUTATES: re-evaluating
  // the shadow policy per attempt must not take a reading of its own, or an
  // operator's hourly allowance is consumed by the gateway's internal retries.
  it("takes no extra hourly reading to judge the fallback", async () => {
    const policyKeys: string[] = [];
    rateLimitMock.mockImplementation(async (key: string) => {
      if (String(key).startsWith("policy-hour:")) policyKeys.push(String(key));
      return { success: true, remaining: 5 };
    });
    getCachedAgentPolicyMock.mockResolvedValue(
      JSON.stringify({ p: { max_requests_per_hour: 10 }, s: { max_requests_per_hour: 10 } })
    );
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429));
    fetchMock.mockResolvedValueOnce(upstream(JSON.stringify({ ok: true }), 200));

    await callProxy();

    expect(policyKeys).toEqual(["policy-hour:user-id:agent-id"]);
    expect(loggedShadow()).toEqual(["allow", "allow"]);
  });
});

// Sprint Q8 (C(a)): failover builds its own gate input, so the sub-agent model
// allowlist has to ride on it too. Otherwise a sub-agent whose primary failed
// could be carried to a model its owner never allowed sub-agents to use.
describe("the sub-agent allowlist holds across failover", () => {
  const ALLOW_PRIMARY_ONLY = JSON.stringify({
    p: { subagent_models: [{ provider: "openai", models: ["gpt-4o-mini"] }] },
    s: null,
  });
  function callAs(headers: Record<string, string>) {
    return POST(
      new Request("https://gateway.test/api/v1/openai/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer visa", "content-type": "application/json", ...headers },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
      }),
      { params: Promise.resolve({ provider: "openai", path: ["chat", "completions"] }) }
    );
  }

  it("does not fail a sub-agent over to a model outside its list", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(ALLOW_PRIMARY_ONLY);
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));
    await callAs({ "x-claude-code-session-id": "s-1", "x-claude-code-agent-id": "a-1" });
    expect(forwardedTo()).toEqual(["api.openai.com"]);
  });

  it("still fails the main agent over, under the same policy", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(ALLOW_PRIMARY_ONLY);
    fetchMock.mockResolvedValueOnce(upstream(QUOTA, 429)).mockResolvedValue(upstream(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } }), 200));
    await callAs({ "x-claude-code-session-id": "s-1" });
    expect(forwardedTo()).toEqual(["api.openai.com", "api.groq.com"]);
  });
});

// P1.6 (owner, 2026-10-08): each attempt's hold is sized for ITS model's tokenizer,
// so the proxy must hand the hold the estimate for the model it is about to call.
describe("the hold is sized for the attempt's own tokenizer", () => {
  const prompt = "x".repeat(24_000);
  const messages = [{ role: "user", content: prompt }];
  const bytes = Buffer.byteLength(JSON.stringify(messages));

  it("a new-tokenizer Claude call holds bytes ÷ 2.4, not characters ÷ 4", async () => {
    verifyVisaMock.mockResolvedValue({ ...baseClaims, scope: [{ provider: "anthropic", models: ["claude-*"] }] });
    readFallbacksMock.mockResolvedValue([]);
    fetchMock.mockResolvedValue(upstream(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }), 200));
    await POST(
      new Request("https://gateway.test/api/v1/anthropic/v1/messages", {
        method: "POST",
        headers: { authorization: "Bearer visa", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 10, messages }),
      }),
      { params: Promise.resolve({ provider: "anthropic", path: ["v1", "messages"] }) }
    );
    const [hold] = openHoldMock.mock.calls[0] as [{ estimate: number }];
    expect(hold.estimate).toBe(Math.ceil(bytes / 2.4) + 10);
  });

  it("the same prompt to an OpenAI model keeps ÷ 4", async () => {
    readFallbacksMock.mockResolvedValue([]);
    fetchMock.mockResolvedValue(upstream(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } }), 200));
    await POST(
      new Request("https://gateway.test/api/v1/openai/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer visa", "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 10, messages }),
      }),
      { params: Promise.resolve({ provider: "openai", path: ["chat", "completions"] }) }
    );
    const [hold] = openHoldMock.mock.calls[0] as [{ estimate: number }];
    expect(hold.estimate).toBe(Math.ceil(bytes / 4) + 10);
  });
});

// P5.1 (owner, 2026-10-08): a request that asks Anthropic to cache its prompt is held
// at the cache-write rate, as its first call is billed.
describe("a caching request is held at the cache-write rate", () => {
  it("holds a Claude Code-shaped request's input at 1.25x", async () => {
    verifyVisaMock.mockResolvedValue({ ...baseClaims, scope: [{ provider: "anthropic", models: ["claude-*"] }] });
    readFallbacksMock.mockResolvedValue([]);
    fetchMock.mockResolvedValue(upstream(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }), 200));
    const system = [{ type: "text", text: "x".repeat(12_000), cache_control: { type: "ephemeral" } }];
    const messages = [{ role: "user", content: "hi" }];
    await POST(
      new Request("https://gateway.test/api/v1/anthropic/v1/messages", {
        method: "POST",
        headers: { authorization: "Bearer visa", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 10, system, messages }),
      }),
      { params: Promise.resolve({ provider: "anthropic", path: ["v1", "messages"] }) }
    );
    const input = Math.ceil((Buffer.byteLength(JSON.stringify(messages)) + Buffer.byteLength(JSON.stringify(system))) / 2.4);
    const [hold] = openHoldMock.mock.calls[0] as [{ estimateMicrocents: number }];
    // Sonnet 5: $2 in (200 µ¢; the 5-minute write rate is 250), $10 out (1,000 µ¢).
    expect(hold.estimateMicrocents).toBe(input * 250 + 10 * 1_000);
  });
});

// Bet D: a worker's visa carries the DELEGATION's scope, not the agent's. Fallback
// routes are configured on the agent, so failover must still be judged against the
// worker's own scope, and the chain's caps must ride every attempt.
describe("failover for a worker under a delegation", () => {
  const NOW_S = Math.floor(Date.now() / 1000);
  const delegated = (scope: { provider: string; models: string[] }[]) => ({
    ...baseClaims,
    ver: 3,
    scope,
    act: { sub: "W".repeat(43), dlg: "jti-0000000000000001", dep: 1, ch: "c".repeat(43) },
    dc: [{ dlg: "jti-0000000000000001", cap: 50_000_000, iat: NOW_S - 5, exp: NOW_S + 600 }],
  });

  it("never fails over to a provider the agent may use but the worker may not", async () => {
    verifyVisaMock.mockResolvedValue(delegated([{ provider: "openai", models: ["gpt-4o-mini"] }]));
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));
    await callProxy();
    expect(forwardedTo()).toEqual(["api.openai.com"]);
  });

  it("carries the delegation's caps on every attempt it does make", async () => {
    verifyVisaMock.mockResolvedValue(
      delegated([...baseClaims.scope, { provider: "groq", models: ["openai/gpt-oss-20b"] }])
    );
    // A PRICED fallback: a worker's call is dollar-limited, so an unpriced one is skipped.
    readFallbacksMock.mockResolvedValue([{ provider: "groq", model: "openai/gpt-oss-20b" }]);
    fetchMock.mockResolvedValue(upstream(QUOTA, 429));
    await callProxy();
    expect(forwardedTo()).toEqual(["api.openai.com", "api.groq.com"]);
    expect(openHoldMock.mock.calls.length).toBe(2);
    for (const [args] of openHoldMock.mock.calls) {
      expect(args.delegation).toEqual({ links: [{ jti: "jti-0000000000000001", capMicrocents: 50_000_000 }] });
    }
  });
});
