import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "@/middleware";
import { loadInstanceSigner } from "@/lib/crypto/instanceKey";
import { verifyCompactJws } from "@/lib/crypto/jws";

const { rpc, limit, from } = vi.hoisted(() => ({ rpc: vi.fn(), limit: vi.fn(), from: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ rpc, from }) }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: limit }));

const issuer = "https://gw.example";
const id = "slh1." + "A".repeat(43);
const other = "slh1." + "B".repeat(42) + "A";
const pid = "pass1." + "A".repeat(43);
const now = Date.parse("2026-12-09T01:00:00Z");
const revokedAt = "2026-12-09T00:00:00.000Z";
const exp = "2026-12-10T00:00:00.000Z";
const request = async (id: string) => {
  const { GET } = await import("@/app/agents/[id]/revocations/route");
  return GET(new Request(`${issuer}/agents/${id}/revocations`), { params: Promise.resolve({ id }) });
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("PASSCONTROL_ISSUER", issuer);
  vi.stubEnv("INSTANCE_SIGNING_KEY", Buffer.alloc(32, 7).toString("base64url"));
  vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", undefined);
  vi.stubEnv("INSTANCE_ROOT_THUMBPRINT", undefined);
  vi.spyOn(Date, "now").mockReturnValue(now);
  limit.mockResolvedValue({ success: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("opens the passport document in middleware", () => {
  expect(unstable_doesMiddlewareMatch({ config, url: `/agents/${id}/revocations` })).toBe(false);
  expect(unstable_doesMiddlewareMatch({ config, url: `/agents/${id}/revocations/extra` })).toBe(true);
});

it("signs exactly the public document, deterministically, and detects tampering", async () => {
  rpc.mockResolvedValue({ data: [{ pid, revoked_at: revokedAt, exp, user_id: "private" }], error: null });
  const result = await request(id);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("public, max-age=60");
  expect(result.headers.get("content-type")).toBe("application/jose");
  expect(rpc).toHaveBeenCalledExactlyOnceWith("public_pass_revocations", {
    p_passport: id, p_cutoff: "2026-11-09T01:00:00.000Z",
  });
  const wire = await result.text();
  const verify = (jws: string) => verifyCompactJws(jws, loadInstanceSigner()!.publicKey, { typ: "passcontrol-pass-revocations+jws" });
  expect(verify(wire)?.claims).toEqual({
    fmt: "passcontrol.pass-revocations", v: 1, iss: issuer, sub: id, iat: now / 1000,
    passes: [{ pid, revokedAt, notValidAfter: exp }],
  });
  const [header, payload, signature] = wire.split(".");
  const altered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), passes: [] })).toString("base64url");
  expect(verify(`${header}.${altered}.${signature}`)).toBeNull();
  expect(await (await request(id)).text()).toBe(wire);
});

it("caps only the affected passport and fails closed on a data or limiter outage", async () => {
  const rows = Array.from({ length: 7000 }, (_, i) => {
    const key = Buffer.alloc(32);
    key.writeUInt32BE(i);
    return { pid: "pass1." + key.toString("base64url"), revoked_at: revokedAt, exp };
  });
  rpc.mockImplementation(async (_name, args) => ({ data: args.p_passport === id ? rows : [], error: null }));
  expect((await request(id)).status).toBe(503);
  expect((await request(other)).status).toBe(200);
  rpc.mockResolvedValueOnce({ data: null, error: { code: "unavailable" } });
  expect((await request(id)).status).toBe(503);
  rpc.mockClear();
  limit.mockResolvedValueOnce({ success: false, unreadable: true });
  expect((await request(id)).status).toBe(503);
  limit.mockResolvedValueOnce({ success: false });
  const throttled = await request(id);
  expect(throttled.status).toBe(429);
  expect(throttled.headers.get("retry-after")).toBe("60");
  expect(limit).toHaveBeenLastCalledWith(expect.stringMatching(/^agent-pass-revocations:/), 30, 60, { failClosed: true });
  expect(rpc).not.toHaveBeenCalled();
});

it("404s for malformed, Ed25519 and unknown passports", async () => {
  rpc.mockResolvedValue({ data: null, error: null });
  for (const invalid of ["slh1.invalid", "A".repeat(43)]) expect((await request(invalid)).status).toBe(404);
  expect(rpc).not.toHaveBeenCalled();
  expect((await request(id)).status).toBe(404);
});

it("keeps identical PQ documents byte-for-byte equal even with fresh signing calls", async () => {
  const { instancePqFixture } = await import("./support/pq-instance-fixture");
  const { loadInstanceArtifactSigner, signInstanceArtifact } = await import("@/lib/crypto/instance-artifact-signer");
  const { opSeed, root, rows } = instancePqFixture(issuer, now / 1000 - 60);
  vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", opSeed);
  vi.stubEnv("INSTANCE_ROOT_THUMBPRINT", root.thumbprint);
  from.mockReturnValue({ select: () => ({ order: () => ({ abortSignal: async () => ({ data: rows, error: null }) }) }) });
  rpc.mockResolvedValue({ data: [{ pid, revoked_at: revokedAt, exp }], error: null });
  const a = await request(id);
  const b = await request(id);
  expect([a.status, b.status]).toEqual([200, 200]);
  const first = await a.text();
  expect((await b.text()) === first).toBe(true);
  const signer = (await loadInstanceArtifactSigner())!;
  // The issuer's other artifact types continue to use fresh hedging entropy.
  const claims = { iss: issuer, iat: now / 1000 };
  expect(signInstanceArtifact(signer, "other+jws", claims)).not.toBe(signInstanceArtifact(signer, "other+jws", claims));
});
