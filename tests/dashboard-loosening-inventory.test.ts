// Exercise the existing restriction-removal gates with the REAL strict helper.
// Downstream storage is deliberately unavailable: these tests establish authorization,
// while each action's own suite tests its successful persistence workflow.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ factors: [{ status: "verified" }] as { status: string }[],
  aal: "aal1", decisions: [] as { ok: boolean }[], storage: vi.fn(), audit: vi.fn() }));
function db() {
  const q: Record<string, unknown> = {};
  for (const method of ["from", "select", "eq", "is", "order", "limit"]) q[method] = () => q;
  q.maybeSingle = async () => { h.storage(); return { data: null, error: { code: "unavailable" } }; };
  return { ...q, auth: {
    getUser: async () => ({ data: { user: { id: "owner", factors: h.factors } }, error: null }),
    getSession: async () => ({ data: { session: { access_token: `e30.${Buffer.from(JSON.stringify({ aal: h.aal })).toString("base64url")}.sig` } } }),
  } };
}
vi.mock("@/lib/supabase/server", () => ({ userClient: async () => db() }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => { h.storage(); throw new Error("storage unavailable"); } }));
vi.mock("@/lib/mfa", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/mfa")>();
  return { ...original, mfaAuthorizedUser: async (...args: Parameters<typeof original.mfaAuthorizedUser>) => {
    const result = await original.mfaAuthorizedUser(...args); h.decisions.push(result); return result;
  } };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/audit", () => ({ recordAdminAction: h.audit }));

import * as service from "@/app/dashboard/service-actions";
import * as tool from "@/app/dashboard/tool-rules-actions";
import * as passport from "@/app/dashboard/agents/[id]/passport-actions";
import * as shadow from "@/app/dashboard/agents/[id]/shadow-actions";
import { clearInjectionTaint } from "@/app/dashboard/agents/[id]/injection-actions";
import { takeBreakGlass } from "@/app/dashboard/agents/[id]/break-glass-actions";
import { setAgentPauseLift } from "@/app/dashboard/agents/[id]/pause-actions";
import { setKeyCustodyExpectation } from "@/app/dashboard/settings/key-custody-actions";
import * as actions from "@/app/dashboard/actions";
const id = "11111111-1111-4111-8111-111111111111";
const paths: [string, () => unknown][] = [
  ["tenant unstop", () => actions.setMasterKill(false)],
  ["agent resume", () => actions.setAgentSuspended(id, false)],
  ["service unstop", () => service.setServiceKill("github", false)],
  ["service widening", () => service.setAgentServiceRules(id, "github", { allow: [], maxRequestsPerHour: null })],
  ["remove tool restrictions", () => tool.setAgentToolRules(id, { rules: [], approvalWaitS: null })],
  ["remove passport expiry", () => passport.setAgentPassportExpiry(id, null)],
  ["remove sender constraint", () => passport.setAgentSenderConstraint(id, "off")],
  ["promote policy including session caps/guards/windows/denies", () => shadow.promoteAgentPolicyShadow(id, "revision")],
  ["clear injection hold", () => clearInjectionTaint(id)],
  ["break glass elevation", () => takeBreakGlass(id, { scopes: [], reason: "recovery", ttlSeconds: 60 })],
  ["lift budget pause", () => setAgentPauseLift(id, true)],
  ["key custody expectation", () => setKeyCustodyExpectation("off")],
  ["change endpoint", () => actions.setProviderEndpoint({ credentialId: id, endpoint: "" })],
];
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Network forbidden in authorization tests"); })); vi.clearAllMocks(); h.decisions = []; h.factors = [{ status: "verified" }]; h.aal = "aal1"; });
describe("Core dashboard loosening gates", () => {
  for (const [name, run] of paths) {
    it(`${name}: enrolled aal1 is refused before storage`, async () => {
      await Promise.resolve().then(run).catch(() => undefined);
      expect(h.decisions, name).toEqual([{ ok: false, reason: "step_up_required" }]);
      expect(h.storage).not.toHaveBeenCalled(); expect(h.audit).not.toHaveBeenCalled();
    });
    it.each(["no-factor", "aal2"])(`${name}: %s clears authorization`, async (kind) => {
      if (kind === "no-factor") h.factors = []; else h.aal = "aal2";
      await Promise.resolve().then(run).catch(() => undefined);
      expect(h.decisions, name).toEqual([expect.objectContaining({ ok: true })]);
    });
  }
});
