import { beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ factors: [] as { status: string }[], aal: "aal1", decide: vi.fn(), read: vi.fn(), audit: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ userClient: async () => ({ auth: {
  getUser: async () => ({ data: { user: { id: "owner", factors: h.factors } }, error: null }),
  getSession: async () => ({ data: { session: { access_token: `e30.${Buffer.from(JSON.stringify({ aal: h.aal })).toString("base64url")}.sig` } } }),
} }) }));
vi.mock("@/lib/audit", () => ({ recordAdminAction: h.audit }));
vi.mock("@/lib/alerts/approvals", () => ({ closeTelegramPrompt: vi.fn() }));
vi.mock("@/lib/state/approvals", () => ({ readApproval: h.read, decideApproval: h.decide }));
import { decideApprovalAction } from "@/app/dashboard/approvals/actions";
beforeEach(() => {
  vi.clearAllMocks(); h.factors = [{ status: "verified" }]; h.aal = "aal1";
  h.read.mockResolvedValue({ agentId: "agent", service: "github", method: "POST" });
  h.decide.mockImplementation(async ({ decision }) => ({ state: decision }));
});
describe("approval direction MFA", () => {
  it("refuses an enrolled aal1 approval before reading or deciding", async () => {
    expect(await decideApprovalAction("request", "approved")).toMatchObject({ error: expect.stringMatching(/two-factor/i) });
    expect(h.read).not.toHaveBeenCalled(); expect(h.decide).not.toHaveBeenCalled(); expect(h.audit).not.toHaveBeenCalled();
  });
  it("keeps denial available at aal1", async () => {
    expect(await decideApprovalAction("request", "denied")).toEqual({ state: "denied" });
  });
  it("allows approval without a verified factor", async () => {
    h.factors = [];
    expect(await decideApprovalAction("request", "approved")).toEqual({ state: "approved" });
  });
  it("allows approval at aal2", async () => {
    h.aal = "aal2";
    expect(await decideApprovalAction("request", "approved")).toEqual({ state: "approved" });
  });
});
