import { beforeEach, expect, it, vi } from "vitest";
import { GET as alias } from "@/app/api/verify/[passportId]/route";
import { GET as jwks } from "@/app/.well-known/jwks.json/route";
import { GET as revocations } from "@/app/.well-known/passport-revocations/route";
import { verifyCompactJws } from "@/lib/crypto/jws";
import { loadInstanceSigner } from "@/lib/crypto/instanceKey";
const h = vi.hoisted(() => ({ limit: vi.fn(), rpc: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: h.limit }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ rpc: h.rpc }) }));
vi.mock("@/lib/revocation-list", async (original) => ({
  ...await original<typeof import("@/lib/revocation-list")>(), loadRevocationEntries: h.list,
}));
const id = "a".repeat(43);
const note = "A valid passport is not permission; the receiving service decides.";
const meta = { apiVersion: "v1", notPermission: note };
const request = () => new Request("https://example.test", { headers: { "x-real-ip": "203.0.113.9" } });
async function call(value = id) {
  const { GET } = await import("@/app/api/public/v1/passports/[id]/route");
  return GET(request(), { params: Promise.resolve({ id: value }) });
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("INSTANCE_SIGNING_KEY", Buffer.alloc(32, 7).toString("base64url"));
  vi.stubEnv("PASSCONTROL_ISSUER", "https://example.test");
  h.limit.mockResolvedValue({ success: true });
  h.rpc.mockResolvedValue({ data: [{ agent_id: "11111111-1111-4111-8111-111111111111", user_id: "22222222-2222-4222-8222-222222222222", passport_pubkey: id, status: "active", created_at: "2026-01-01T00:00:00Z" }], error: null });
  h.list.mockResolvedValue({ ok: true, entries: [{ id, notValidAfter: "2026-01-01T00:00:00Z" }],
    delegations: [{ id, jti: "delegation", notValidAfter: "2026-01-01T00:00:00Z" }],
    delegationWatermarks: [{ id, issuedAtOrBefore: "2026-01-01T00:00:00Z", notValidAfter: "2026-01-01T00:00:00Z" }] });
});
it("A1: both paths share the frozen additive passport contract", async () => {
  const body = await (await call()).json();
  expect(body).toMatchObject({ ...meta, data: { passportId: id, displayId: expect.any(String), status: "active",
    issuedAt: expect.any(String), expiresAt: null, retired: null, owner: null } });
  expect(await (await alias(request(), { params: Promise.resolve({ passportId: id }) })).json()).toEqual(body);
  expect(h.rpc).toHaveBeenCalledWith("verify_passport", { p_passport_id: id });
});
it("A2: published owner, company, retired key and nullable fields keep names and types", async () => {
  h.rpc.mockResolvedValue({ data: [{ agent_id: "11111111-1111-4111-8111-111111111111", user_id: "22222222-2222-4222-8222-222222222222", passport_pubkey: id, status: "active", created_at: null,
    expires_at: "2030-01-01T00:00:00Z", matched_current: false, previous_valid_until: "2030-01-01T00:00:00Z",
    owner_subject: "example.test", owner_kind: "domain", owner_tier: "domain", owner_verified_at: "2026-01-01T00:00:00Z",
    owner_company_id: "company", owner_company_source: "lei", owner_company_name: "Example", owner_company_active: true,
    owner_company_at: "2026-01-01T00:00:00Z" }], error: null });
  const body = await (await call()).json();
  expect(body.data).toMatchObject({ issuedAt: null, expiresAt: expect.any(String), retired: { notValidAfter: expect.any(String) },
    owner: { kind: "domain", subject: expect.any(String), tier: "domain", verifiedAt: expect.any(String),
      company: { id: expect.any(String), source: "lei", name: expect.any(String), active: true, checkedAt: expect.any(String) } } });
});
it.each([id, "malformed!"])("A3: limited %s costs no database read on either path", async (value) => {
  h.limit.mockResolvedValue({ success: false });
  for (const response of [await call(value), await alias(request(), { params: Promise.resolve({ passportId: value }) })]) {
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ ...meta, error: { code: "rate_limited" } });
    expect(response.headers.get("retry-after")).toBe("60");
  }
  expect(h.limit.mock.calls).toEqual([["verify:203.0.113.9", 30, 60, { failClosed: true }], ["verify:203.0.113.9", 30, 60, { failClosed: true }]]);
  expect(h.rpc).not.toHaveBeenCalled();
});
it("A4: unknown and malformed IDs have the same public miss; malformed never reads", async () => {
  h.rpc.mockResolvedValue({ data: [], error: null });
  const missing = await call();
  expect(missing.status).toBe(404);
  h.rpc.mockClear();
  const malformed = await call("bad!");
  expect(malformed.status).toBe(404);
  expect(await malformed.json()).toEqual(await missing.json());
  expect(h.rpc).not.toHaveBeenCalled();
});
it("A5: unpublished owner and forbidden fields never escape even a wide row", async () => {
  const forbidden = { provider_key: "secret", visa: "secret", direct_agent_key: "secret", budget: 12, spend: 9,
    policy: {}, stop: true, kill: true, logs: [], account_id: "secret", agent_id: "11111111-1111-4111-8111-111111111111", user_id: "22222222-2222-4222-8222-222222222222", email: "secret", ip: "secret", owner_published: false };
  h.rpc.mockResolvedValue({ data: [{ passport_pubkey: id, status: "active", ...forbidden }], error: null });
  const body = await (await call()).json();
  expect(body.data.owner).toBeNull();
  for (const key of Object.keys(forbidden)) expect(body.data).not.toHaveProperty(key);
  expect(JSON.stringify(body)).not.toContain("secret");
});
it("A6: JWKS public names and types are additive and explicitly not permission", async () => {
  expect(await (await jwks()).json()).toMatchObject({ ...meta, keys: [{
    kty: "OKP", crv: "Ed25519", x: expect.any(String), alg: "EdDSA", use: "sig", kid: expect.any(String),
  }] });
});
it("A7: signed revocation claims pin all names and types", async () => {
  const res = await revocations(request());
  const verified = verifyCompactJws(await res.text(), loadInstanceSigner()!.publicKey)!;
  expect(verified.header).toMatchObject({ alg: "EdDSA", typ: "passcontrol-crl+jws", kid: expect.any(String) });
  expect(verified.claims).toMatchObject({ ...meta, iss: "https://example.test", iat: expect.any(Number), fmt: "passcontrol.revocations", v: 1,
    covers: { includes: expect.arrayContaining(["revoked", "rotated", "delegation_revoked", "delegation_watermark"]), excludes: expect.arrayContaining(["expired", "suspended", "kill_switch"]) },
    entries: [{ id: expect.any(String), notValidAfter: expect.any(String) }],
    delegations: [{ id: expect.any(String), jti: expect.any(String), notValidAfter: expect.any(String) }],
    delegationWatermarks: [{ id: expect.any(String), issuedAtOrBefore: expect.any(String), notValidAfter: expect.any(String) }] });
});
it("A8: revocation JSON errors also carry the contract metadata", async () => {
  h.list.mockResolvedValue({ ok: false, reason: "throttled" });
  expect(await (await revocations(request())).json()).toMatchObject({ ...meta, error: { code: "rate_limited" } });
});
it("B28: key and signed list documents support ETag revalidation", async () => {
  for (const handler of [jwks, revocations]) {
    const first = await handler(request());
    const tag = first.headers.get("etag");
    expect(tag).toBeTruthy();
    const second = await handler(new Request("https://example.test", { headers: { "if-none-match": tag! } }));
    expect(second.status).toBe(304);
    expect(await second.text()).toBe("");
  }
});

it('subscription passport: live lookup and signed revocation list work without a provider-key row', async () => {
  // This fixture has identity fields only; the public RPC needs no model account.
  h.rpc.mockResolvedValue({ data: [{ agent_id: "11111111-1111-4111-8111-111111111111", user_id: "22222222-2222-4222-8222-222222222222", passport_pubkey: id, status: 'active', created_at: null }], error: null });
  expect(await (await call()).json()).toMatchObject({ data: { passportId: id, status: 'active' } });
  h.rpc.mockResolvedValue({ data: [{ agent_id: "11111111-1111-4111-8111-111111111111", user_id: "22222222-2222-4222-8222-222222222222", passport_pubkey: id, status: 'revoked', created_at: null }], error: null });
  expect(await (await call()).json()).toMatchObject({ data: { passportId: id, status: 'revoked' } });
  const list = verifyCompactJws(await (await revocations(request())).text(), loadInstanceSigner()!.publicKey)!;
  expect(list.claims.entries).toContainEqual({ id, notValidAfter: '2026-01-01T00:00:00Z' });
});

// These fixtures have no live stops; stopped/error cases exercise the real
// readers in public-passport-stopped.test.ts.
vi.mock('@upstash/redis', () => ({ Redis: { fromEnv: () => ({
  mget: async () => [null, null, 'loaded'], smembers: async () => [], exists: async () => 0,
}) } }));
