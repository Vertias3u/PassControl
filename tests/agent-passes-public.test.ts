import { beforeEach, expect, it, vi } from "vitest";
import { testPassport } from "./support/passport-proof";
import { jwkThumbprint } from "@/lib/crypto/ed25519";
import { config, signedOutAnswer } from "@/middleware";

const { rpc, from, limit } = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), limit: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ rpc, from }) }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: limit }));

const id = "slh1." + "A".repeat(43);
const pid = "pass1." + "A".repeat(43);
const metadata = { pid, nbf: "2026-12-01T00:00:00Z", exp: "2026-12-02T00:00:00Z", revoked_at: null };
const request = new Request("https://gateway.example/agents/" + id + "/keys");

beforeEach(() => {
  vi.clearAllMocks();
  limit.mockResolvedValue({ success: true });
});

async function keys(passport = id, req = request) {
  const { GET } = await import("@/app/agents/[id]/keys/route");
  return GET(req, { params: Promise.resolve({ id: passport }) });
}
async function pass(passport = id, passId = pid) {
  const { GET } = await import("@/app/agents/[id]/passes/[pid]/route");
  return GET(request, { params: Promise.resolve({ id: passport, pid: passId }) });
}

it("publishes only the public root and pass metadata and supports conditional GET", async () => {
  rpc.mockResolvedValue({ data: [{ ...metadata, certificate: "overshared", user_id: "secret", agent_id: "secret" }] });
  const result = await keys();
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({
    root: { kty: "AKP", alg: "SLH-DSA-SHA2-128s", pub: id.slice(5) },
    passes: [metadata],
  });
  const cached = new Request(request, { headers: { "if-none-match": result.headers.get("etag")! } });
  expect((await keys(id, cached)).status).toBe(304);
  rpc.mockResolvedValue({ data: [{ ...metadata, revoked_at: metadata.nbf }] });
  expect((await keys(id, cached)).status).toBe(200);
});

it.each([null, metadata.nbf])("publishes a permanent pass with revoked_at=%s", async revoked_at => {
  rpc.mockResolvedValue({ data: { certificate: "signed pass", revoked_at, user_id: "secret", agent_id: "secret" } });
  const result = await pass();
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ certificate: "signed pass", revoked_at });
  expect(rpc).toHaveBeenCalledWith("public_pass_certificate", { p_passport: id, p_pid: pid });
});

it("returns the legacy Ed25519 signature directory", async () => {
  const ed = testPassport("owner").passportPubkey;
  from.mockImplementation((table: string) => {
    const query = {
      select: () => query,
      eq: (field: string) => ({
        maybeSingle: async () => ({ data: field === "passport_pubkey" ? {
          id: "private", status: "active", passport_pubkey: ed, passport_owned_at: metadata.nbf,
        } : null }),
        lte: () => ({ limit: async () => ({ data: [] }) }),
      }),
    };
    expect(["agents", "passport_tombstones"]).toContain(table);
    return query;
  });
  const response = await keys(ed);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/http-message-signatures-directory+json");
  expect(await response.json()).toEqual({ keys: [
    { kty: "OKP", crv: "Ed25519", x: ed, kid: jwkThumbprint(ed), use: "sig", alg: "EdDSA" },
  ] });
  expect(rpc).not.toHaveBeenCalled();
});

it("refuses malformed lookups before reading the DB", async () => {
  expect((await keys("bad")).status).toBe(404);
  expect((await pass(id, "bad")).status).toBe(404);
  expect((await pass("bad")).status).toBe(404);
  expect(rpc).not.toHaveBeenCalled();
});

it("distinguishes an unknown pass from an unreadable lookup", async () => {
  rpc.mockResolvedValueOnce({ data: null, error: null }).mockResolvedValueOnce({ data: null, error: { code: "internal" } });
  expect((await pass()).status).toBe(404);
  expect((await pass()).status).toBe(503);
});

it("fails closed on IP limiting before DB access", async () => {
  limit.mockResolvedValue({ unreadable: true, success: false });
  expect((await keys()).status).toBe(503);
  expect((await pass()).status).toBe(503);
  expect(rpc).not.toHaveBeenCalled();
});

it("exempts only the public pass URL from cookie middleware", () => {
  const path = `/agents/${id}/passes/${pid}`;
  expect(signedOutAnswer(path)).toBe("public");
  expect(config.matcher.some(pattern => new RegExp(`^${pattern}$`).test(path))).toBe(false);
  expect(signedOutAnswer("/agents/private")).not.toBe("public");
});
