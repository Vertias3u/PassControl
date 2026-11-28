import { describe, it, expect, vi, beforeEach } from "vitest";

// Owner decision 2026-11-24 (round-3 review): a workspace import restores every agent
// WITHOUT its passport (0107). This route is how its owner puts the key back: the same
// signed proof every registration needs (passcontrol:passport-proof:v2 over the gateway, user id and
// key), checked by fleet.attachAgentPassport. Write scope; the proof, not the control key,
// is what shows the caller holds the passport.
const { authMock, auditMock, attachAgentPassport } = vi.hoisted(() => ({
  authMock: vi.fn(), auditMock: vi.fn(), attachAgentPassport: vi.fn(),
}));
vi.mock("@/lib/control/auth", () => ({ authenticateApiKey: (...a: any[]) => authMock(...a) }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: async () => ({ success: true, remaining: 1 }) }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ tag: "db" }) }));
vi.mock("@/lib/audit", () => ({ recordAdminAction: (...a: any[]) => auditMock(...a) }));
vi.mock("@/lib/fleet", () => ({ attachAgentPassport }));

import { POST } from "@/app/api/control/v1/agents/[id]/passport/route";

const UUID = "11111111-1111-1111-1111-111111111111";
const call = (id: string, body: unknown) => POST(new Request(`https://x/api/control/v1/agents/${id}/passport`, {
  method: "POST",
  headers: { authorization: "Bearer pc_" + "a".repeat(40), "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
}), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  authMock.mockResolvedValue({ ok: true, userId: "u1", scope: "write", keyId: "k1" });
});

describe("POST /agents/{id}/passport (re-attach a key with a signed proof)", () => {
  it("attaches through fleet with the caller's own user id, and audits it", async () => {
    attachAgentPassport.mockResolvedValue({ ok: true, value: { id: UUID, passportPubkey: "K" } });
    const res = await call(UUID, { passportPubkey: "K", passportProof: "P" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { id: UUID, passport_pubkey: "K" } });
    expect(attachAgentPassport).toHaveBeenCalledWith({ tag: "db" }, "u1", UUID, "K", "P");
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", action: "agent.update", targetId: UUID }));
  });
  it("answers 503 when the gateway has no address to check against, even without a proof", async () => {
    vi.stubEnv("PASSCONTROL_ISSUER", "");
    const r = await call(UUID, { passportPubkey: "k".repeat(43) });
    vi.unstubAllEnvs();
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: { code: "passport_audience_unset" } });
  });

  it("requires write scope", async () => {
    authMock.mockResolvedValue({ ok: true, userId: "u1", scope: "read", keyId: "k1" });
    expect((await call(UUID, { passportPubkey: "K", passportProof: "P" })).status).toBe(403);
    expect(attachAgentPassport).not.toHaveBeenCalled();
  });
  it.each([
    ["a bad id", "not-a-uuid", { passportPubkey: "K", passportProof: "P" }, 400],
    ["no proof", UUID, { passportPubkey: "K" }, 422],
    ["a non-string key", UUID, { passportPubkey: { toString: null }, passportProof: "P" }, 422],
    ["a non-object body", UUID, "[1]", 400],
  ])("refuses %s before touching the fleet", async (_label, id, body, status) => {
    expect((await call(id as string, body)).status).toBe(status);
    expect(attachAgentPassport).not.toHaveBeenCalled();
  });
  it("passes fleet refusals through (bad proof, key in use, not found)", async () => {
    for (const [status, code] of [[422, "passport_proof_invalid"], [409, "passport_key_in_use"], [404, "not_found"]] as const) {
      attachAgentPassport.mockResolvedValueOnce({ ok: false, status, code });
      const res = await call(UUID, { passportPubkey: "K", passportProof: "P" });
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ error: { code } });
    }
    expect(auditMock).not.toHaveBeenCalled();
  });
});
