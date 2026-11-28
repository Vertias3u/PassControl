import { beforeEach, describe, expect, it, vi } from "vitest";
const establishBudgetStateMock = vi.fn();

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
  signReceiptMock,
  readCurrentOwnerMock,
  fetchMock,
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
  signReceiptMock: vi.fn(),
  readCurrentOwnerMock: vi.fn(),
  fetchMock: vi.fn(),
}));

// The proxy now reaches lib/demo/identity.ts to tell the seeded PUBLIC demo
// passport apart from a tenant that holds a demo scope. That module is
// `server-only`, which Next enforces at build time and vitest cannot resolve
// at all — same stub tests/site-demo-routes.test.ts already uses.
// The Cloud allowance resolver sits on the enforcement path and fails CLOSED, so
// an unmocked one refuses every request here with a 503 instead of exercising
// what this file is about.
vi.mock("server-only", () => ({}));
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));
vi.mock("@/lib/auth/visa", () => ({
  extractVisaToken: (headers: Headers) =>
    headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
  verifyVisa: (...args: unknown[]) => verifyVisaMock(...args),
}));
vi.mock("@/lib/state/killswitch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/state/killswitch")>();
  return { ...actual, readKillState: (...args: unknown[]) => readKillStateMock(...args) };
});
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
vi.mock("@/lib/crypto/aesgcm", () => ({ seal: async () => "sealed", open: async (v: string) => v }));
vi.mock("@/lib/log", () => ({
  writeLog: (...args: unknown[]) => writeLogMock(...args),
  mirrorSpend: (...args: unknown[]) => mirrorSpendMock(...args),
}));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: (...args: unknown[]) => rateLimitMock(...args) }));
vi.mock("@/lib/owner/current", () => ({
  readCurrentOwner: (...args: unknown[]) => readCurrentOwnerMock(...args),
}));
vi.mock("@/lib/receipt", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/receipt")>();
  return { ...actual, signReceipt: (...args: unknown[]) => signReceiptMock(...args) };
});

import { POST } from "@/app/api/v1/[provider]/[...path]/route";

const RECEIPT_HEADER = "x-passcontrol-receipt-id";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const baseClaims = {
  sub: "passport-id",
  agid: "agent-id",
  uid: "user-id",
  jti: "visa-jti-1",
  bt: null,
  bc: null,
  st: 0,
  sc: 0,
  ver: 1,
};

function call(body: Record<string, unknown>, scopeModel = "gpt-4o-mini") {
  verifyVisaMock.mockResolvedValue({
    ...baseClaims,
    scope: [{ provider: "openai", models: [scopeModel] }],
  });
  return POST(
    new Request("https://gateway.test/api/v1/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer visa", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider: "openai", path: ["v1", "chat", "completions"] }) }
  );
}

const CHAT = { model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] };

function sseResponse() {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"usage":{"prompt_tokens":3,"completion_tokens":5}}\n\ndata: [DONE]\n\n'
        )
      );
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

beforeEach(() => {
  vi.clearAllMocks();
  serviceClientMock.mockReturnValue({
    rpc: vi.fn(async () => ({ data: "provider-key", error: null })),
  });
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
  signReceiptMock.mockReturnValue("header.payload.signature");
  readCurrentOwnerMock.mockResolvedValue(null);
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
  vi.stubGlobal("fetch", fetchMock);
});

describe("the receipt id travels with every governed response", () => {
  it("names the receipt on the non-streaming path", async () => {
    const res = await call(CHAT);
    expect(res.status).toBe(200);
    expect(res.headers.get(RECEIPT_HEADER)).toMatch(UUID_RE);
  });

  it("names the receipt on the streaming path", async () => {
    fetchMock.mockResolvedValue(sseResponse());
    const res = await call({ ...CHAT, stream: true });
    expect(res.status).toBe(200);
    expect(res.headers.get(RECEIPT_HEADER)).toMatch(UUID_RE);
  });

  // The header is only useful if it names the row the receipt was stored on.
  it("uses the same id for the header and the persisted log row", async () => {
    const res = await call(CHAT);
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: res.headers.get(RECEIPT_HEADER) })
    );
  });

  it("issues a distinct receipt id per call", async () => {
    const first = await call(CHAT);
    const second = await call(CHAT);
    expect(first.headers.get(RECEIPT_HEADER)).not.toBe(second.headers.get(RECEIPT_HEADER));
  });

  it("stores the signed receipt alongside the row, in the same insert", async () => {
    await call(CHAT);
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ receipt: "header.payload.signature", status: "ok" })
    );
  });

  // The header's contract is "this id names a decision the gateway recorded".
  // Paths that reject before the gate runs write no row, so an id there would
  // be a reference that 404s — worse than no header at all.
  it("does not name a receipt when the request is rejected before any gate runs", async () => {
    rateLimitMock.mockResolvedValue({ success: false, remaining: 0 });
    const res = await call(CHAT);

    expect(res.status).toBe(429);
    expect(res.headers.get(RECEIPT_HEADER)).toBeNull();
    expect(writeLogMock).not.toHaveBeenCalled();
  });

  it("does not name a receipt for a malformed body", async () => {
    const res = await POST(
      new Request("https://gateway.test/api/v1/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer visa", "content-type": "application/json" },
        body: "{not json",
      }),
      { params: Promise.resolve({ provider: "openai", path: ["v1", "chat", "completions"] }) }
    );

    expect(res.status).toBe(400);
    expect(res.headers.get(RECEIPT_HEADER)).toBeNull();
    expect(writeLogMock).not.toHaveBeenCalled();
  });

  it("names a receipt on an upstream error too", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    );
    const res = await call(CHAT);
    expect(res.status).toBe(500);
    expect(res.headers.get(RECEIPT_HEADER)).toMatch(UUID_RE);
  });
});

describe("refusals are receipted too", () => {
  // "The gateway refused this call at the scope gate" is frequently the more
  // valuable artifact than a receipt for a call that succeeded.
  it("signs a denial receipt when scope blocks the call", async () => {
    const res = await call(CHAT, "claude-*");

    expect(res.status).toBe(403);
    expect(res.headers.get(RECEIPT_HEADER)).toMatch(UUID_RE);
    expect(signReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "blocked_scope", httpStatus: 403, inputTokens: 0, outputTokens: 0 })
    );
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "blocked_scope", receipt: "header.payload.signature" })
    );
  });

  // The revocation gate runs before the body is read, so there is genuinely no
  // request to digest. It must be reported as absent, not as a digest of "".
  it("omits the request body from a receipt written before the body was read", async () => {
    readKillStateMock.mockResolvedValue({ platformKill: true, userKill: false, denylist: [] });
    const res = await call(CHAT);

    expect(res.status).toBe(403);
    expect(signReceiptMock).toHaveBeenCalledWith(expect.objectContaining({ rawBody: null }));
  });

  it("binds the bytes the client sent once the body has been read", async () => {
    await call(CHAT, "claude-*");
    expect(signReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({ rawBody: JSON.stringify(CHAT) })
    );
  });
});

describe("receipt signing can never cost the caller their budget", () => {
  // THE test. signReceipt is called while building reconcile()'s writeLog
  // argument. If it throws and nothing catches, the tasks array is destroyed
  // before Promise.all forms: the budget reservation is never released and the
  // agent's effective budget silently shrinks until the marker expires 960s
  // later, while the audit row for the call is lost outright.
  it("still reconciles the budget and writes the log when signing throws", async () => {
    signReceiptMock.mockImplementation(() => {
      throw new Error("signing backend unavailable");
    });

    const res = await call(CHAT);

    expect(res.status).toBe(200);
    expect(settleHoldMock).toHaveBeenCalledTimes(1);
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ status: "ok" }));
  });

  it("still reconciles the budget when signing throws on a denial path", async () => {
    signReceiptMock.mockImplementation(() => {
      throw new Error("signing backend unavailable");
    });

    const res = await call(CHAT, "claude-*");

    expect(res.status).toBe(403);
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ status: "blocked_scope" }));
  });

  // An unconfigured deployment is the common case, not an error case.
  it("records the call with a null receipt when no signing key is configured", async () => {
    signReceiptMock.mockReturnValue(null);

    const res = await call(CHAT);

    expect(res.status).toBe(200);
    expect(res.headers.get(RECEIPT_HEADER)).toMatch(UUID_RE);
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ receipt: null, status: "ok" })
    );
  });
});

describe("the response itself is untouched", () => {
  it("leaves the non-streaming body byte-identical", async () => {
    const res = await call(CHAT);
    expect(await res.json()).toEqual({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });

  it("leaves the streamed body byte-identical", async () => {
    fetchMock.mockResolvedValue(sseResponse());
    const res = await call({ ...CHAT, stream: true });

    expect(await res.text()).toBe(
      'data: {"usage":{"prompt_tokens":3,"completion_tokens":5}}\n\ndata: [DONE]\n\n'
    );
  });

  it("keeps streaming content-type and cache headers intact", async () => {
    fetchMock.mockResolvedValue(sseResponse());
    const res = await call({ ...CHAT, stream: true });

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-cache");
  });
});

describe("the owner claim rides on the receipt", () => {
  const OWNER = { kind: "domain", sub: "acme.com", tier: "domain", vat: "2026-08-01T00:00:00.000Z" };

  it("passes a published owner into the signed receipt", async () => {
    readCurrentOwnerMock.mockResolvedValue(OWNER);
    await call(CHAT);

    expect(signReceiptMock).toHaveBeenCalledWith(expect.objectContaining({ owner: OWNER }));
  });

  it("names the owner on a denial receipt too", async () => {
    readCurrentOwnerMock.mockResolvedValue(OWNER);
    await call(CHAT, "claude-*");

    expect(signReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({ owner: OWNER, status: "blocked_scope" })
    );
  });

  // Cached for 300s, but a single request must not pay for it twice even on a
  // cold cache — one decision, one owner read.
  it("reads the owner at most once per request", async () => {
    readCurrentOwnerMock.mockResolvedValue(OWNER);
    await call(CHAT);

    expect(readCurrentOwnerMock).toHaveBeenCalledTimes(1);
  });

  it("does not read the owner at all when nothing is recorded", async () => {
    rateLimitMock.mockResolvedValue({ success: false, remaining: 0 });
    await call(CHAT);

    expect(readCurrentOwnerMock).not.toHaveBeenCalled();
  });

  // A receipt with no owner claim is honest and still verifiable. A receipt that
  // failed to write because the owner lookup blipped is a lost audit record.
  it("still writes the call when the owner lookup fails", async () => {
    readCurrentOwnerMock.mockRejectedValue(new Error("redis down"));
    const res = await call(CHAT);

    expect(res.status).toBe(200);
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ status: "ok" }));
    expect(signReceiptMock).toHaveBeenCalledWith(expect.objectContaining({ owner: null }));
  });
});

// Sprint Q5 (D1): the lineage a call DECLARES rides on every receipt and log row
// the gateway writes for it, success and refusal alike. Read from the headers
// only, so a call refused before its body is read carries the same lineage as
// one that completed.
describe("declared lineage reaches the receipt and the log", () => {
  const LINEAGE_HEADERS = {
    "x-claude-code-session-id": "00000000-0000-4000-8000-000000000001",
    "x-claude-code-agent-id": "a0000000000000002",
    "x-claude-code-parent-agent-id": "a0000000000000001",
  };
  const LINEAGE = {
    kind: "claude-code",
    session: "00000000-0000-4000-8000-000000000001",
    agent: "a0000000000000002",
    parent: "a0000000000000001",
  };

  function callWith(headers: Record<string, string>, scopeModel = "gpt-4o-mini") {
    verifyVisaMock.mockResolvedValue({ ...baseClaims, scope: [{ provider: "openai", models: [scopeModel] }] });
    return POST(
      new Request("https://gateway.test/api/v1/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer visa", "content-type": "application/json", ...headers },
        body: JSON.stringify(CHAT),
      }),
      { params: Promise.resolve({ provider: "openai", path: ["v1", "chat", "completions"] }) }
    );
  }

  it("on a completed call", async () => {
    expect((await callWith(LINEAGE_HEADERS)).status).toBe(200);
    expect(signReceiptMock).toHaveBeenCalledWith(expect.objectContaining({ lineage: LINEAGE, status: "ok" }));
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ lineage: LINEAGE, status: "ok" }));
  });

  it("on a refusal", async () => {
    expect((await callWith(LINEAGE_HEADERS, "claude-*")).status).toBe(403);
    expect(signReceiptMock).toHaveBeenCalledWith(expect.objectContaining({ lineage: LINEAGE, status: "blocked_scope" }));
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ lineage: LINEAGE, status: "blocked_scope" }));
  });

  it("is null when the call declares nothing", async () => {
    await callWith({});
    expect(signReceiptMock.mock.calls[0]?.[0]?.lineage ?? null).toBeNull();
    expect(writeLogMock.mock.calls[0]?.[0]?.lineage ?? null).toBeNull();
  });

  it("drops a malformed value instead of refusing the call", async () => {
    const res = await callWith({ "x-claude-code-session-id": "s-1", "x-claude-code-agent-id": "x".repeat(200) });
    expect(res.status).toBe(200);
    expect(writeLogMock).toHaveBeenCalledWith(
      expect.objectContaining({ lineage: { kind: "claude-code", session: "s-1", agent: null, parent: null } })
    );
  });

  it("never lets a declared value change the identity the call authenticated as", async () => {
    await callWith(LINEAGE_HEADERS);
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ passportId: "passport-id", jti: "visa-jti-1" }));
  });
});

// Sprint Q8 (C(a), D5(a)): the live policy's sub-agent model allowlist refuses a
// DECLARED sub-agent at the scope step, readably, and leaves the main agent alone.
describe("the sub-agent model allowlist", () => {
  const SUB = {
    "x-claude-code-session-id": "00000000-0000-4000-8000-000000000001",
    "x-claude-code-agent-id": "a0000000000000002",
  };
  const MAIN = { "x-claude-code-session-id": "00000000-0000-4000-8000-000000000001" };
  const ONLY_41 = [{ provider: "openai", models: ["gpt-4.1-mini"] }];

  function callWith(headers: Record<string, string>) {
    verifyVisaMock.mockResolvedValue({ ...baseClaims, scope: [{ provider: "openai", models: ["gpt-4o-mini"] }] });
    return POST(
      new Request("https://gateway.test/api/v1/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer visa", "content-type": "application/json", ...headers },
        body: JSON.stringify(CHAT),
      }),
      { params: Promise.resolve({ provider: "openai", path: ["v1", "chat", "completions"] }) }
    );
  }

  it("refuses a sub-agent asking for an unlisted model, with a sentence a coding tool can show", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: { subagent_models: ONLY_41 }, s: null }));
    const res = await callWith(SUB);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; message?: string };
    expect(body.error).toBe("blocked_scope");
    expect(body.message).toContain("Sub-agent a0000000000000002");
    expect(body.message).toContain("openai/gpt-4o-mini");
    expect(res.headers.get(RECEIPT_HEADER)).toMatch(UUID_RE);
    expect(writeLogMock).toHaveBeenCalledWith(expect.objectContaining({ status: "blocked_scope" }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves the main agent's call with the same model alone", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: { subagent_models: ONLY_41 }, s: null }));
    expect((await callWith(MAIN)).status).toBe(200);
  });

  it("admits the sub-agent when the list holds the model", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: { subagent_models: [{ provider: "openai", models: ["gpt-4o-*"] }] }, s: null }));
    expect((await callWith(SUB)).status).toBe(200);
  });

  it("previews a DRAFT allowlist in shadow mode: admitted live, recorded as a would-deny", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: {}, s: { subagent_models: ONLY_41 } }));
    expect((await callWith(SUB)).status).toBe(200);
    const row = writeLogMock.mock.calls.find((c) => c[0]?.status === "ok")?.[0];
    expect(String(row?.policyShadowWould ?? "")).toMatch(/^deny:policy/);
  });

  it("a draft allowlist does not touch the main agent's shadow verdict", async () => {
    getCachedAgentPolicyMock.mockResolvedValue(JSON.stringify({ p: {}, s: { subagent_models: ONLY_41 } }));
    await callWith(MAIN);
    const row = writeLogMock.mock.calls.find((c) => c[0]?.status === "ok")?.[0];
    expect(String(row?.policyShadowWould ?? "")).toMatch(/^allow/);
  });
});
