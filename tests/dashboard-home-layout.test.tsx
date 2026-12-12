import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/lib/supabase/client", () => ({
  browserClient: () => ({
    channel: () => ({
      on() {
        return this;
      },
      subscribe() {
        return this;
      },
    }),
    removeChannel() {},
  }),
}));
vi.mock("@/app/dashboard/actions-client", () => ({
  setAgentSuspended: vi.fn(),
  updateAgentBudgets: vi.fn(),
  updateAgentScopes: vi.fn(),
}));
vi.mock("@/components/ProviderKeyOnramp", () => ({ ProviderKeyOnramp: () => null }));
vi.mock("@/components/PassportIssuanceModal", () => ({ PassportIssuanceModal: () => null }));
vi.mock("@/components/DirectAgentConnect", () => ({ DirectAgentConnect: () => null }));

const { FleetOverviewCards } = await import("@/components/FleetOverviewCards");
const { AgentFleetTable } = await import("@/components/AgentFleetTable");
const { DeparturesBoard } = await import("@/components/DeparturesBoard");
const { AuditLogTable } = await import("@/components/AuditLogTable");
const { AdminAuditTable } = await import("@/components/AdminAuditTable");
const { FirstCallActivation } = await import("@/components/dashboard/FirstCallActivation");
const { WeeklyRecapContent } = await import("@/components/dashboard/WeeklyRecapCard");
const { summariseFleetAttention } = await import("@/lib/dashboard-attention");
const { homeStatusLine } = await import("@/lib/dashboard-headline");

const dashboardSource = readFileSync(resolve(process.cwd(), "app/dashboard/page.tsx"), "utf8");
const cssSource = readFileSync(resolve(process.cwd(), "app/globals.css"), "utf8");

describe("dashboard home 2.0 layout", () => {
  it("renders sentence-case stat labels with no uppercase or letter-spacing rules", () => {
    const html = renderToStaticMarkup(
      <FleetOverviewCards
        activeAgents={2}
        totalAgents={3}
        spentMicrocents={125_000_000}
        blockedCalls={1}
        recentCalls={10}
        attention={summariseFleetAttention([])}
        logsAvailable
        agentsAvailable
      />,
    );

    for (const label of [
      "Active agents",
      "Settled budget charges",
      "Refused calls",
      "Needs attention",
    ]) {
      expect(html).toContain(`<div class="pc-metric-card__label">${label}</div>`);
    }

    const labelRule = cssSource.match(/\.pc-metric-card__label\s*\{([^}]*)\}/);
    expect(labelRule).not.toBeNull();
    expect(labelRule![1]).toContain("text-transform: none;");
    expect(labelRule![1]).toContain("letter-spacing: normal;");
    expect(labelRule![1]).not.toContain("text-transform: uppercase");

    // Global table header uppercase rule stays untouched; home overrides it locally.
    expect(cssSource).toContain("th { color: var(--muted-foreground); font-weight: 600; font-size: 12px; text-transform: uppercase; }");
    expect(cssSource).toMatch(/\.pc-home-content th[\s\S]*?text-transform: none;/);
  });

  it("leads with a one-line operational state answering whether anything is wrong with agents", () => {
    expect(dashboardSource).toContain('contentClassName="pc-home-content"');
    expect(dashboardSource).toContain('data-home-lead');
    expect(dashboardSource).toContain("homeStatusLine(");

    const calm = {
      stop: { platform: false, tenant: false },
      pendingApprovals: 0,
      urgentAgents: 0,
      activeAgents: 2,
      totalAgents: 3,
      agentsAvailable: true,
      logsAvailable: true,
    };
    expect(homeStatusLine(calm)).toBe(
      "2 of 3 agents active · kill switch disarmed · no approvals waiting.",
    );
    expect(homeStatusLine({ ...calm, activeAgents: 0, totalAgents: 0 })).toBe(
      "No agents connected yet · kill switch disarmed · no approvals waiting.",
    );
    expect(
      homeStatusLine({
        ...calm,
        stop: { platform: false, tenant: true },
        pendingApprovals: 2,
        urgentAgents: 1,
      }),
    ).toBe("Fleet kill switch is armed · 2 approvals waiting · 1 agent needs attention.");
    expect(homeStatusLine({ ...calm, logsAvailable: false })).toMatch(/could not be read/i);
    expect(
      homeStatusLine({ ...calm, stop: { platform: false, tenant: true }, logsAvailable: false }),
    ).toBe("Fleet kill switch is armed · some live checks could not be read.");
  });

  it("wraps every home page table inside a pc-table-scroll box", () => {
    const fleetHtml = renderToStaticMarkup(
      <AgentFleetTable
        agentsAvailable
        logsAvailable
        visaTtlSeconds={300}
        agents={[
          {
            id: "a1",
            name: "Scout",
            passport_pubkey: "pk_1234567890abcdef",
            status: "active",
            budget_tokens: 1000,
            budget_cents: 500,
            spent_tokens: 100,
            spent_microcents: 1_000_000,
            last_seen_at: null,
            allowed_scopes: [],
          },
        ]}
      />,
    );
    expect(fleetHtml).toMatch(/<div class="pc-fleet-table-wrap pc-table-scroll"><table class="pc-fleet-table">/);

    const departuresHtml = renderToStaticMarkup(
      <DeparturesBoard
        userId="u1"
        initialRows={[]}
        callContext={{ shadowRevisions: {}, agentNames: {} }}
        logsAvailable
      />,
    );
    expect(departuresHtml).toMatch(/<div class="pc-live-calls__table pc-table-scroll"><table>/);
    expect(departuresHtml).not.toContain("uppercase tracking-[0.14em]");

    const auditHtml = renderToStaticMarkup(
      <AuditLogTable
        logs={[
          {
            id: "l1",
            agent_id: "a1",
            user_id: "u1",
            created_at: "2026-11-23T10:00:00.000Z",
            passport_id: "pp_1234567890",
            jti: "jti_12345678",
            auth_method: "passport",
            agent_access_key_id: null,
            credential_use_id: null,
            provider: "openai",
            model: "gpt-4o-mini",
            input_tokens: 10,
            output_tokens: 20,
            cost_microcents: 100,
            enforced_tokens: 30,
            enforced_microcents: 100,
            status: "ok",
            latency_ms: 80,
            receipt: null,
            policy_shadow_would: null,
          } as never,
        ]}
        callContext={{ shadowRevisions: {}, agentNames: { a1: "Scout" } }}
        logsAvailable
      />,
    );
    expect(auditHtml).toMatch(/<div class="pc-table-scroll"><table class="pc-audit-table">/);

    const adminHtml = renderToStaticMarkup(
      <AdminAuditTable
        rows={[
          {
            id: "ad1",
            created_at: "2026-11-23T10:00:00.000Z",
            action: "agent.create",
            target_type: "agent",
            target_id: "a1",
            metadata: {},
          },
        ]}
        agentNames={{ a1: "Scout" }}
      />,
    );
    expect(adminHtml).toMatch(/<div class="pc-table-scroll"><table class="pc-audit-table">/);
  });

  it("caps running prose with max-w-prose and keeps section headers aligned at one left edge", () => {
    const activationHtml = renderToStaticMarkup(
      <FirstCallActivation
        userId="u1"
        providerConfigured
        refusalTest={null}
        initiallyHidden={false}
        agents={[{ id: "a1", name: "Scout", status: "active", identityKind: "passport" }]}
        initialLogs={[]}
        integrations={["generic"]}
        logsAvailable
      />,
    );
    expect(activationHtml).toMatch(/<p class="max-w-prose">Use the Passport SDK configuration saved/);

    const recapHtml = renderToStaticMarkup(
      <WeeklyRecapContent
        recap={{
          state: "ready",
          period: {
            start: "2026-11-16T00:00:00.000Z",
            end: "2026-11-23T00:00:00.000Z",
            previousStart: "2026-11-09T00:00:00.000Z",
          },
          totals: {
            spentMicrocents: 100_000_000,
            previousSpentMicrocents: 50_000_000,
            calls: 4,
            refusedCalls: 0,
            pausedCalls: 0,
          },
          agents: [
            {
              id: "a1",
              name: "Scout",
              spentMicrocents: 100_000_000,
              previousSpentMicrocents: 50_000_000,
              calls: 4,
              refusedCalls: 0,
              pausedCalls: 0,
              topModels: [{ provider: "openai", model: "gpt-4o-mini", calls: 4 }],
            },
          ],
          moreAgents: 0,
          text: "recap",
        }}
      />,
    );
    expect(recapHtml).toMatch(/<p class="[^"]*max-w-prose[^"]*">Top models by calls:/);

    // Specific home rule beats the <640px `.pc-app .pc-section-header { padding: 18px }` rule.
    expect(cssSource).toContain(".pc-app .pc-home-content .pc-section-header");
    // Row menu defaults stay inside the viewport even before JS placement runs.
    expect(cssSource).toMatch(/\.pc-row-menu > div\s*\{[^}]*right:\s*6px;/);
  });
});
