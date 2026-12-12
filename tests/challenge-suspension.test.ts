import { passQuery, pqPass, testPass } from "./support/pq-pass";
import { deriveKeyPair, sign } from "@/lib/crypto/pq";
import { beforeEach, expect, it, vi } from "vitest";
import {
  agentWireFixture,
  agentWireSpellings,
  malformedMlDsaWireSignatures,
  malformedAgentWireSpellings,
  spellAgentWire,
  withNonzeroTrailingBits,
} from "./helpers/ed25519-encoding";
import { bytesToBase64url, utf8ToBytes } from "@/lib/encoding";

const h = vi.hoisted(() => ({
  status: "suspended", unknown: false, expired: false, retired: false, retiredExpired: false, nonce: vi.fn(), insert: vi.fn(), mint: vi.fn(), set: vi.fn(),
}));
vi.mock("@vercel/functions", () => ({ waitUntil: (p: Promise<unknown>) => { void p; } }));
vi.mock("@/lib/observability", () => ({ captureError: vi.fn(), captureSecurityEvent: vi.fn(), logFailOpen: vi.fn() }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: async () => ({ success: true }) }));
vi.mock("@/lib/state/redis", () => ({ claimNonce: (...a: unknown[]) => h.nonce(...a), touchLastSeen: vi.fn(), redis: () => ({ set: (...a: unknown[]) => h.set(...a) }) }));
vi.mock("@/lib/break-glass", () => ({ readLiveGrant: async () => null, unionScopes: (s: unknown) => s }));
vi.mock("@/lib/mission/store", () => ({ readActiveMissionForAgent: async () => ({ kind: "none" }), missionInForce: vi.fn() }));
vi.mock("@/lib/auth/visa", () => ({ mintVisa: (...a: unknown[]) => h.mint(...a), scopeIsMintable: () => true }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ from: (table: string) => {
  if (table === "agent_passes") return passQuery(testPass);
  if (table === "admin_audit") return { insert: h.insert };
  let column = "";
  const b = { select: () => b, eq: (c: string) => { column = c; return b; }, maybeSingle: async () => ({
    data: h.unknown || column !== (h.retired ? "previous_passport_pubkey" : "passport_pubkey") ? null : {
      id: "agent-1", user_id: "owner-1", status: h.status, allowed_scopes: [],
      expires_at: h.expired ? "2000-01-01T00:00:00Z" : null,
      previous_valid_until: h.retiredExpired ? "2000-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
    }, error: null,
  }) };
  return b;
} }) }));
import { POST } from "@/app/api/auth/challenge/route";

const otherPass = pqPass(43);
const passport = testPass.passportId;
// Same foreign-fetch shape as control-decision-trace.test.ts: Next's Node
// request need not be an instance of the global Request constructor.
function request(badSignature = false, encodePayload?: (value: string) => string): Request {
  const payload = { passport_id: passport, pass_id: testPass.pid, ts: Date.now(), nonce: crypto.randomUUID(), purpose: "challenge" };
  const json = JSON.stringify(payload);
  // A harmless JSON space guarantees spare bits for the encoding test.
  const bytes = utf8ToBytes(encodePayload && json.length % 3 === 0 ? json + " " : json);
  const encoded = bytesToBase64url(bytes);
  return challengeRequest({
    payload: encodePayload?.(encoded) ?? encoded,
    signature: (badSignature ? otherPass : testPass).signBytes(bytes),
  });
}

function challengeRequest(body: { payload: string; signature: string }): Request {
  const real = new Request("https://gateway.test/api/auth/challenge", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { url: real.url, method: real.method, headers: real.headers, body: real.body, bodyUsed: false, signal: real.signal,
    text: () => real.text(), json: () => real.json(), arrayBuffer: () => real.arrayBuffer(), [Symbol.toStringTag]: "Request" } as unknown as Request;
}
beforeEach(() => {
  vi.clearAllMocks(); h.status = "suspended"; h.unknown = false; h.expired = false; h.retired = false; h.retiredExpired = false;
  h.nonce.mockResolvedValue(true); h.insert.mockResolvedValue({ error: null }); h.set.mockResolvedValue("OK");
  h.mint.mockResolvedValue({ token: "visa", expSeconds: 300 });
});
it("reveals suspension after signature and nonce, writes one owner-scoped authentication refusal, never fetches a provider", async () => {
  const provider = vi.fn(); vi.stubGlobal("fetch", provider);
  try {
    const r = await POST(request());
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "blocked_suspended", recovery_path: "/dashboard/agents/agent-1" });
    expect(h.nonce).toHaveBeenCalledTimes(1);
    expect(h.insert).toHaveBeenCalledExactlyOnceWith({ user_id: "owner-1", action: "agent.authentication_refused", target_type: "agent", target_id: "agent-1",
      metadata: { stage: "authentication", code: "blocked_suspended", route: "/api/auth/challenge", pid: testPass.pid } });
    expect(h.nonce.mock.invocationCallOrder[0]).toBeLessThan(h.insert.mock.invocationCallOrder[0]!);
    expect(h.mint).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});
it("keeps a suspended bad signature's existing generic error byte for byte", async () => {
  const r = await POST(request(true)); expect(r.status).toBe(403);
  expect(await r.text()).toBe('{"error":"agent_not_active"}');
  expect(h.nonce).not.toHaveBeenCalled(); expect(h.insert).not.toHaveBeenCalled();
});
it("does not reveal suspension or write an audit row if the nonce is not claimed", async () => {
  h.nonce.mockResolvedValue(false);
  const r = await POST(request()); expect(r.status).toBe(401);
  expect(await r.text()).toBe('{"error":"replay_detected"}'); expect(h.insert).not.toHaveBeenCalled();
});
it.each([["revoked", 403, "agent_not_active"], ["active", 200, null]] as const)("keeps %s behavior", async (status, code, error) => {
  h.status = status; const r = await POST(request()); expect(r.status).toBe(code);
  expect(await r.json()).toEqual(error ? { error } : { visa: "visa", token_type: "Bearer", expires_in: 300, jti: expect.any(String) });
  if (status === "active") {
    expect(h.insert).toHaveBeenCalledWith(expect.objectContaining({ action: "agent.pass_login" }));
  } else {
    expect(h.insert).not.toHaveBeenCalled();
  }
});
it("keeps unknown passport behavior", async () => {
  h.unknown = true; const r = await POST(request()); expect(r.status).toBe(401);
  expect(await r.text()).toBe('{"error":"unknown_passport"}'); expect(h.insert).not.toHaveBeenCalled();
});

it.each(["expired passport", "retired key past its deadline"])("keeps %s opaque even with its real signature", async (kind) => {
  h.expired = kind === "expired passport";
  h.retired = kind !== "expired passport"; h.retiredExpired = h.retired;
  const r = await POST(request()); expect(r.status).toBe(403);
  expect(await r.text()).toBe('{"error":"agent_not_active"}');
  expect(h.nonce).not.toHaveBeenCalled(); expect(h.insert).not.toHaveBeenCalled();
});
it("keeps an active bad signature unchanged", async () => {
  h.status = "active"; const r = await POST(request(true)); expect(r.status).toBe(401);
  expect(await r.text()).toBe('{"error":"bad_signature"}');
  expect(h.nonce).not.toHaveBeenCalled(); expect(h.insert).not.toHaveBeenCalled();
});

// A suspended agent that keeps retrying (a runaway loop is the case this product exists for) must not flood
// its owner's audit log: at most one refusal row per agent per window, and the 403 answer every time.
it("records at most one authentication refusal per agent per window, but answers every retry", async () => {
  const first = await POST(request());
  h.set.mockResolvedValue(null);
  const second = await POST(request());
  expect(first.status).toBe(403);
  expect(second.status).toBe(403);
  expect(await second.json()).toMatchObject({ error: "blocked_suspended" });
  expect(h.insert).toHaveBeenCalledTimes(1);
  expect(h.set).toHaveBeenCalledWith("authrefused:agent-1", "1", { nx: true, ex: 300 });
});
it("still records the refusal when the de-duplication store is unreadable", async () => {
  h.set.mockRejectedValue(new Error("redis down"));
  const r = await POST(request());
  expect(r.status).toBe(403);
  expect(h.insert).toHaveBeenCalledTimes(1);
});

it("rejects a challenge payload with nonzero trailing bits before looking up suspension", async () => {
  const res = await POST(request(false, withNonzeroTrailingBits));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "invalid_payload" });
  expect(h.nonce).not.toHaveBeenCalled();
  expect(h.insert).not.toHaveBeenCalled();
});

function challengeWireFixture() {
  return agentWireFixture(
    { passport_id: passport, pass_id: testPass.pid, ts: Date.now(), nonce: crypto.randomUUID(), purpose: "challenge" },
    (bytes) => sign(testPass.key.alg, testPass.key, bytes),
  );
}

it("accepts all four agent wire spellings for the same challenge proof", async () => {
  h.status = "active";
  const body = challengeWireFixture();
  for (const [label, encode] of agentWireSpellings) {
    const res = await POST(challengeRequest(spellAgentWire(body, encode)));
    expect.soft(res.status, label).toBe(200);
  }
});

it.each(malformedAgentWireSpellings)("rejects a challenge wire payload with %s", async (label, encode) => {
  h.status = "active";
  const body = challengeWireFixture();
  const res = await POST(challengeRequest({ ...body, payload: encode(body.payload) }));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: label === "empty input" ? "missing_fields" : "invalid_payload" });
  expect(h.nonce).not.toHaveBeenCalled();
});

it.each(malformedMlDsaWireSignatures)("rejects a challenge wire signature with %s", async (label, encode) => {
  h.status = "active";
  const body = challengeWireFixture();
  const res = await POST(challengeRequest({ ...body, signature: encode(body.signature) }));
  expect(res.status).toBe(label === "empty input" ? 400 : 401);
  expect(await res.json()).toEqual({ error: label === "empty input" ? "missing_fields" : "bad_signature" });
  expect(h.nonce).not.toHaveBeenCalled();
});

it("refuses a retired Ed25519 passport with an upgrade message", async () => {
  const bytes = utf8ToBytes(JSON.stringify({
    passport_id: pqPass(21).passportId.slice(5), ts: Date.now(), nonce: crypto.randomUUID(),
  }));
  const r = await POST(challengeRequest({ payload: bytesToBase64url(bytes), signature: "A" }));
  expect(r.status).toBe(426);
  expect(await r.json()).toMatchObject({ error: "passport_algorithm_retired", message: expect.stringMatching(/upgrade/i) });
  expect(h.nonce).not.toHaveBeenCalled();
});

it("accepts only emergency root proofs, marks the audit, and honors rotation grace", async () => {
  h.status = "active";
  const root = deriveKeyPair("SLH-DSA-SHA2-128s", testPass.rootSeed);
  const bytes = utf8ToBytes(JSON.stringify({ passport_id: passport, ts: Date.now(), nonce: "root-test" }));
  const body = { payload: bytesToBase64url(bytes), signature: bytesToBase64url(sign(root.alg, root, bytes)) };
  expect(await (await POST(challengeRequest(body))).json()).toEqual({ error: "payload_too_large" });
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  try {
    expect(await (await POST(request())).json()).toEqual({ error: "lattice_signatures_refused" });
    h.retired = true;
    expect((await POST(challengeRequest(body))).status).toBe(200);
    expect(h.mint).toHaveBeenCalledWith(expect.objectContaining({ pid: null, expiresAt: Date.parse("2099-01-01T00:00:00Z") / 1000 }));
    expect(h.insert).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ root: true, pid: null }) }));
    h.retiredExpired = true;
    expect(await (await POST(challengeRequest(body))).json()).toMatchObject({ error: "passport_expired" });
    expect(h.nonce).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllEnvs(); }
});

it.each([[undefined, 8192], ["refuse", 16384]] as const)("bounds the challenge body in %s mode", async (mode, cap) => {
  vi.stubEnv("LATTICE_SIGNATURES", mode);
  try {
    const post = (size: number) => POST(new Request("https://gateway.test/api/auth/challenge", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}".padEnd(size),
    }));
    expect((await post(cap)).status).toBe(400);
    expect((await post(cap + 1)).status).toBe(413);
  } finally { vi.unstubAllEnvs(); }
});

it("fails closed at the login route's first read of an invalid emergency value", async () => {
  vi.stubEnv("LATTICE_SIGNATURES", "refues");
  try {
    expect((await POST(request())).status).toBe(500);
    expect(h.nonce).not.toHaveBeenCalled();
    expect(h.mint).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});
