// The home page's one-line answer to "does anything need me". It is a safety
// claim: "All clear." must never print over a waiting approval or an
// engaged stop, and housekeeping must not be counted as something needing you.
import { describe, expect, it } from "vitest";
import { homeHeadline } from "@/lib/dashboard-headline";
import type { FleetAttentionItem } from "@/lib/dashboard-attention";

const item = (tone: "danger" | "warning" | "neutral"): FleetAttentionItem => ({
  agentId: tone, agentName: tone, score: 1, lastSeenAt: null, recentRefusals: 0, budgetRatio: 0, projectedExhaustionAt: null,
  reasons: [{ kind: tone === "neutral" ? "inactive" : "suspended", label: "x", detail: "x", tone }],
});
const calm = { stop: { platform: false, tenant: false }, pendingApprovals: 0, attention: [], agentsAvailable: true, logsAvailable: true };

describe("homeHeadline", () => {
  it("says nothing needs you only when every source was read and is quiet", () => {
    expect(homeHeadline(calm)).toBe("All clear. Your agents are within their limits.");
  });
  it("counts waiting approvals", () => {
    expect(homeHeadline({ ...calm, pendingApprovals: 2 })).toBe("2 things need your attention.");
  });
  it("counts an engaged stop", () => {
    expect(homeHeadline({ ...calm, stop: { platform: false, tenant: true } })).toBe("1 thing needs your attention.");
    expect(homeHeadline({ ...calm, stop: { platform: true, tenant: true } })).toBe("2 things need your attention.");
  });
  it("does not count housekeeping, only warnings and dangers", () => {
    expect(homeHeadline({ ...calm, attention: [item("neutral"), item("neutral")] })).toBe("All clear. Your agents are within their limits.");
    expect(homeHeadline({ ...calm, attention: [item("neutral"), item("warning"), item("danger")] })).toBe("2 things need your attention.");
  });
  it("never claims quiet when a source could not be read", () => {
    for (const unread of [
      { pendingApprovals: null },
      { stop: { platform: null, tenant: false } },
      { stop: { platform: false, tenant: null } },
      { agentsAvailable: false },
      { logsAvailable: false },
    ]) {
      expect(homeHeadline({ ...calm, ...unread })).toBe("Could not check whether anything needs your attention.");
    }
    expect(homeHeadline({ ...calm, pendingApprovals: null, attention: [item("danger")] }))
      .toBe("1 thing needs your attention, and the rest could not be checked.");
  });
});
