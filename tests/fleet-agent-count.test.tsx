// The home page's "Active agents" figure. Owner report 2026-12-01: it counted
// an agent as active from the stored status alone, so an expired passport the
// gateway refuses (lib/auth/passport.ts) still read "active", while the same page
// flagged it "Passport expired"; and revoked agents, which can never come back,
// padded the "of N" total.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { countFleetAgents, homeStatusLine } from "@/lib/dashboard-headline";
import { FleetOverviewCards } from "@/components/FleetOverviewCards";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const past = "2026-11-30T12:00:00Z";
const future = "2026-12-30T12:00:00Z";
const pk = "A".repeat(43);

describe("countFleetAgents", () => {
  it("does not count an expired passport as active, as the gateway refuses it", () => {
    expect(countFleetAgents([
      { status: "active", passport_pubkey: pk, expires_at: past },
      { status: "active", passport_pubkey: pk, expires_at: future },
      { status: "active", passport_pubkey: pk, expires_at: null },
    ], NOW)).toEqual({ active: 2, total: 3, revoked: 0 });
  });

  it("leaves revoked agents out of the total and reports them apart", () => {
    expect(countFleetAgents([
      { status: "active", passport_pubkey: pk, expires_at: null },
      { status: "suspended", passport_pubkey: pk, expires_at: null },
      { status: "revoked", passport_pubkey: pk, expires_at: null },
      { status: "revoked", passport_pubkey: null, expires_at: null },
    ], NOW)).toEqual({ active: 1, total: 2, revoked: 2 });
  });

  it("applies the passport deadline to passport agents only, like the gateway", () => {
    // agents.expires_at is the passport's deadline; a Direct Agent Key carries
    // its own expiry on the key and the direct path never reads this column.
    expect(countFleetAgents([{ status: "active", passport_pubkey: null, expires_at: past }], NOW))
      .toEqual({ active: 1, total: 1, revoked: 0 });
  });

  it("never counts an unknown status as active", () => {
    expect(countFleetAgents([{ status: "weird", passport_pubkey: pk, expires_at: null }], NOW))
      .toEqual({ active: 0, total: 1, revoked: 0 });
  });
});

const calm = {
  stop: { platform: false, tenant: false },
  pendingApprovals: 0,
  urgentAgents: 0,
  agentsAvailable: true,
  logsAvailable: true,
};

describe("homeStatusLine agent count", () => {
  it("reads active of live agents", () => {
    expect(homeStatusLine({ ...calm, activeAgents: 1, totalAgents: 2, revokedAgents: 3 }))
      .toBe("1 of 2 agents active · kill switch disarmed · no approvals waiting.");
  });
  it("does not say no agents are connected when only revoked ones remain", () => {
    expect(homeStatusLine({ ...calm, activeAgents: 0, totalAgents: 0, revokedAgents: 2 }))
      .toBe("No live agents (2 revoked) · kill switch disarmed · no approvals waiting.");
    expect(homeStatusLine({ ...calm, activeAgents: 0, totalAgents: 0, revokedAgents: 0 }))
      .toBe("No agents connected yet · kill switch disarmed · no approvals waiting.");
  });
});

describe("Active agents card", () => {
  const props = {
    spentMicrocents: 0,
    blockedCalls: 0,
    recentCalls: 0,
    attention: { count: 0, tone: "neutral", note: "Nothing needs you" } as never,
    logsAvailable: true,
    agentsAvailable: true,
  };
  it("names revoked agents in the note instead of counting them in the total", () => {
    const text = renderToStaticMarkup(<FleetOverviewCards {...props} activeAgents={1} totalAgents={2} revokedAgents={3} />);
    expect(text).toContain("of 2");
    expect(text).toContain("3 revoked");
  });
  it("says so when every agent is revoked", () => {
    const text = renderToStaticMarkup(<FleetOverviewCards {...props} activeAgents={0} totalAgents={0} revokedAgents={1} />);
    expect(text).toContain("1 revoked");
    expect(text).not.toContain("No agents yet");
  });
});
