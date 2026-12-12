import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createPassCertificate, deriveKeyPair, passPop, publicKeyToJwk, verifyPassCertificate } from "@/lib/crypto/pq";

const { from, rpc, limit, verifyPop } = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn(), limit: vi.fn(), verifyPop: vi.fn() }));
vi.mock("@/lib/crypto/pq", async importOriginal => {
  const pq = await importOriginal<typeof import("@/lib/crypto/pq")>();
  return { ...pq, verifyPassPop: verifyPop.mockImplementation(pq.verifyPassPop) };
});
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ from, rpc }) }));
vi.mock("@/lib/ratelimit", () => ({ rateLimitFailClosed: limit }));

const issuer = "https://gateway.example";
const now = Math.floor(Date.now() / 1000);
const agent = { id: "agent-a", user_id: "tenant-a", status: "active", passport_owned_at: new Date().toISOString() };
let current: typeof agent | null;
let previous: (typeof agent & { previous_valid_until: string; previous_owned: boolean }) | null;
let row: Record<string, unknown> | null;
let tombstone: Record<string, unknown> | null;
let certificate: string;
let pop: string;
let pid: string;
let rootId: string;

beforeAll(() => {
  const key = deriveKeyPair("ML-DSA-44", new Uint8Array(32).fill(3));
  certificate = createPassCertificate({ rootSeed: new Uint8Array(48).fill(7), iss: issuer, key: publicKeyToJwk(key), nbf: now - 1 });
  pop = passPop(certificate, key);
  const verified = verifyPassCertificate(certificate, { iss: issuer, now });
  if (!verified.ok) throw new Error(verified.reason);
  ({ pid, sub: rootId } = verified.claims);
}, 30_000);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PASSCONTROL_ISSUER = issuer;
  process.env.VISA_SECRET = "test-pass-registration-rate-limit-secret";
  limit.mockResolvedValue({ success: true });
  rpc.mockResolvedValue({ data: "created", error: null });
  current = { ...agent };
  previous = null;
  row = null;
  tombstone = null;
  from.mockImplementation((table: string) => {
    const query = {
      select: () => query,
      eq: (field: string, value: string) => {
        if (table === "agents") {
          expect(value).toBe(rootId);
          query.maybeSingle = async () => ({ data: field === "passport_pubkey" ? current : previous, error: null });
        } else {
          expect([pid, agent.id, agent.user_id, rootId]).toContain(value);
        }
        return query;
      },
      limit: () => query,
      maybeSingle: async (): Promise<{ data: unknown; error: null }> => ({ data: table === "agent_passes" ? row : tombstone, error: null }),
    };
    return query;
  });
});

async function post(body = JSON.stringify({ certificate, pop }), headers: Record<string, string> = {}) {
  const { POST } = await import("@/app/api/auth/passes/route");
  return POST(new Request(issuer + "/api/auth/passes", {
    method: "POST", body, headers: { "content-type": "application/json", ...headers },
  }));
}

async function refused(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error });
}

it.each([
  ["IP limiter unavailable", 503, "authentication_rate_limit_unavailable", () => limit.mockResolvedValueOnce({ unreadable: true })],
  ["IP limit reached", 429, "rate_limited", () => limit.mockResolvedValueOnce({ success: false })],
  ["issuer unconfigured", 503, "issuer_not_configured", () => { delete process.env.PASSCONTROL_ISSUER; }],
] as const)("refuses %s before the database", async (_, status, code, setup) => {
  setup();
  await refused(await post(), status, code);
  expect(from).not.toHaveBeenCalled();
});

it.each([
  [415, "unsupported_media_type", "{}", { "content-type": "text/plain" }],
  [413, "payload_too_large", "{}", { "content-length": "32769" }],
  [413, "payload_too_large", "é".repeat(16_385), { "content-length": "2" }],
  [400, "invalid_json", "{", {}],
  [400, "missing_fields", "null", {}],
  [400, "missing_fields", '{"certificate":"cert"}', {}],
  [401, "invalid_pass_proof", '{"certificate":"cert","pop":"proof"}', {}],
] as const)("refuses malformed request (%s %s)", async (status, code, body, headers) => {
  await refused(await post(body, headers), status, code);
  expect(from).not.toHaveBeenCalled();
});

it("refuses an oversize certificate before verification", async () => {
  await refused(await post(JSON.stringify({ certificate: "A".repeat(16_385), pop })), 413, "payload_too_large");
  expect(verifyPop).not.toHaveBeenCalled();
  expect(from).not.toHaveBeenCalled();
});

it("refuses an oversize certificate even when the proof is missing", async () => {
  await refused(await post(JSON.stringify({ certificate: "A".repeat(16_385) })), 413, "payload_too_large");
  expect(verifyPop).not.toHaveBeenCalled();
});

it("caps the certificate in the standalone verifier before parsing it", () => {
  expect(verifyPassCertificate("A".repeat(16_385), { iss: issuer, now })).toMatchObject({
    ok: false, reason: expect.stringContaining("16384"),
  });
});

it("requires the issuing origin and possession of the pass private key", async () => {
  await refused(await post(JSON.stringify({ certificate, pop: pop.slice(1) })), 401, "invalid_pass_proof");
  process.env.PASSCONTROL_ISSUER = "https://other.example";
  await refused(await post(), 401, "invalid_pass_proof");
  expect(from).not.toHaveBeenCalled();
});

it.each([
  [401, "unknown_passport", () => { current = null; }],
  [403, "agent_not_active", () => { current = { ...agent, status: "suspended" }; }],
  [403, "agent_not_active", () => { current = { ...agent, status: "revoked" }; }],
  [403, "passport_ambiguous", () => { previous = { ...agent, id: "agent-b", previous_owned: true, previous_valid_until: new Date(Date.now() + 60_000).toISOString() }; }],
  [403, "passport_expired", () => { current = { ...agent, expires_at: new Date(0).toISOString() } as typeof agent; }],
  [403, "passport_not_owned", () => { current = { ...agent, passport_owned_at: "" }; }],
  [403, "passport_retiring", () => { current = null; previous = { ...agent, previous_owned: true, previous_valid_until: new Date(Date.now() + 60_000).toISOString() }; }],
] as const)("refuses ineligible passport (%s %s)", async (status, code, setup) => {
  setup();
  await refused(await post(), status, code);
  expect(limit).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalled();
});

it("inserts only for the owner and never issues a visa", async () => {
  const result = await post();
  expect(result.status).toBe(201);
  expect(await result.json()).toEqual({ pid, nbf: now - 1, exp: now - 1 + 86_400 });
  expect(rpc).toHaveBeenCalledWith("register_agent_pass", expect.objectContaining({
    p_agent_id: agent.id, p_user_id: agent.user_id, p_passport: rootId, p_pid: pid, p_certificate: certificate,
  }));
  expect(limit).toHaveBeenCalledTimes(1);
});

it.each([
  ["matching replay", 200, () => ({ agent_id: agent.id, user_id: agent.user_id, passport_pubkey: rootId, certificate })],
  ["another tenant", 409, () => ({ agent_id: "agent-b", user_id: "tenant-b", passport_pubkey: rootId, certificate })],
  ["different certificate", 409, () => ({ agent_id: agent.id, user_id: agent.user_id, passport_pubkey: rootId, certificate: "different" })],
] as const)("%s does not spend the agent quota", async (_, status, fixture) => {
  row = fixture();
  expect((await post()).status).toBe(status);
  expect(limit).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalled();
});

it("reserves the PID of a permanently published pass", async () => {
  tombstone = { pid };
  await refused(await post(), 409, "pass_conflict");
  expect(limit).toHaveBeenCalledTimes(1);
});

it.each([["rate_hour", "3600"], ["rate_day", "86400"]])("maps the per-agent limit %s", async (data, retry) => {
  rpc.mockResolvedValueOnce({ data, error: null });
  const result = await post();
  await refused(result, 429, "rate_limited");
  expect(result.headers.get("retry-after")).toBe(retry);
});

it.each([
  ["agent_pass_limit_reached", 409, "pass_limit_reached"],
  ["pass_registration_ineligible", 403, "passport_not_eligible"],
  ["agent_pass_root_not_current", 403, "passport_not_eligible"],
  ['new row violates check constraint "agent_passes_certificate_check"', 400, "invalid_pass_certificate"],
] as const)("maps the atomic write refusal %s", async (message, status, code) => {
  rpc.mockResolvedValueOnce({ data: null, error: { code: "23514", message } });
  await refused(await post(), status, code);
});

it.each([["exists", 200], ["conflict", 409]] as const)("resolves a concurrent registration (%s)", async (data, status) => {
  rpc.mockResolvedValueOnce({ data, error: null });
  expect((await post()).status).toBe(status);
});

it("fails closed when the owner, PID, or registration write cannot be read", async () => {
  from.mockImplementationOnce(() => { throw new Error("unavailable"); });
  await refused(await post(), 503, "authentication_unavailable");
  const table = from.getMockImplementation()!;
  from.mockImplementationOnce(table).mockImplementationOnce(table)
    .mockImplementationOnce(() => { throw new Error("PID read unavailable"); });
  await refused(await post(), 503, "authentication_unavailable");
  rpc.mockResolvedValueOnce({ data: null, error: { code: "XX000", message: "private diagnostic" } });
  await refused(await post(), 503, "authentication_unavailable");
});

it("requires a root registration signature only in the emergency, with the same 32 KiB cap", async () => {
  const root = deriveKeyPair("SLH-DSA-SHA2-128s", new Uint8Array(48).fill(7));
  const body = JSON.stringify({ certificate, pop: passPop(certificate, root) });
  await refused(await post(body), 403, "root_login_disabled");
  const regular = JSON.stringify({ certificate, pop });
  expect((await post(regular.padEnd(32768))).status).toBe(201);
  await refused(await post(regular.padEnd(32769)), 413, "payload_too_large");
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  try {
    await refused(await post(), 403, "lattice_signatures_refused");
    expect((await post(body + " ".repeat(32768 - body.length))).status).toBe(201);
    await refused(await post(body + " ".repeat(32769 - body.length)), 413, "payload_too_large");
  } finally { vi.unstubAllEnvs(); }
});
