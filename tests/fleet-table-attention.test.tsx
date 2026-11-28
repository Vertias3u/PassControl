import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/dashboard/actions-client", () => ({
  setAgentSuspended: vi.fn(),
  observeAgentControl: vi.fn(),
  updateAgentBudgets: vi.fn(),
  updateAgentScopes: vi.fn(),
}));

import { AgentFleetTable } from "@/components/AgentFleetTable";
import { buildFleetAttention } from "@/lib/dashboard-attention";
import { toDeclaredKeyStorageView } from "@/lib/passport-key-storage";

const NOW = new Date("2026-11-24T12:00:00.000Z");

function makeAgent(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `agent-${id}`,
    passport_pubkey: null as string | null,
    status: "active",
    budget_tokens: null as number | null,
    budget_cents: null as number | null,
    spent_tokens: 0,
    spent_microcents: 0,
    last_seen_at: "2026-11-24T10:00:00.000Z" as string | null,
    expires_at: null as string | null,
    allowed_scopes: [],
    ...overrides,
  };
}

describe("AgentFleetTable attention grouping and calm rows", () => {
  it("renders attention agents first under Needs you with their FleetAttentionQueue reason, then Everything else", () => {
    const calmNewer = makeAgent("calm", {
      name: "Calm worker",
      last_seen_at: "2026-11-24T11:55:00.000Z",
    });
    const hygieneOnly = makeAgent("hygiene", {
      name: "No-expiry worker",
      passport_pubkey: "pk_hygiene_12345678",
      expires_at: null,
      last_seen_at: "2026-11-24T11:50:00.000Z",
    });
    const suspended = makeAgent("susp", {
      name: "Stopped worker",
      status: "suspended",
      last_seen_at: "2026-11-24T08:00:00.000Z",
    });
    const nearBudget = makeAgent("budget", {
      name: "Spendy worker",
      budget_cents: 1000,
      spent_microcents: 900_000_000,
      last_seen_at: "2026-11-24T09:00:00.000Z",
    });

    const agents = [calmNewer, hygieneOnly, suspended, nearBudget];
    const attentionQueue = buildFleetAttention(agents, [], NOW);

    const html = renderToStaticMarkup(
      <AgentFleetTable
        agents={agents}
        attentionQueue={attentionQueue}
        visaTtlSeconds={300}
        logsAvailable
        agentsAvailable
      />,
    );

    const tableHtml = html.slice(
      html.indexOf('<table class="pc-fleet-table">'),
      html.indexOf("</table>"),
    );

    expect(tableHtml).not.toContain("No agent needs your attention right now");
    expect(tableHtml).toContain("Needs you");
    expect(tableHtml).toContain("Everything else");
    expect(tableHtml.indexOf("Needs you")).toBeLessThan(tableHtml.indexOf("Everything else"));

    const attentionGroup = tableHtml.slice(
      tableHtml.indexOf('<tbody data-fleet-group="attention">'),
      tableHtml.indexOf("</tbody>", tableHtml.indexOf('<tbody data-fleet-group="attention">')),
    );
    const otherGroup = tableHtml.slice(
      tableHtml.indexOf('<tbody data-fleet-group="other">'),
      tableHtml.indexOf("</tbody>", tableHtml.indexOf('<tbody data-fleet-group="other">')),
    );

    // Urgent agents land in Needs you even though calmNewer has newer last_seen_at.
    expect(attentionGroup).toContain("Stopped worker");
    expect(attentionGroup).toContain("Spendy worker");
    expect(attentionGroup).not.toContain("Calm worker");
    expect(attentionGroup).not.toContain("No-expiry worker");

    // Each urgent row leads with the exact FleetAttentionQueue reason wording before the agent name.
    expect(attentionGroup).toContain("Suspended");
    expect(attentionGroup).toContain("Budget near limit");
    expect(attentionGroup.indexOf("Budget near limit")).toBeLessThan(attentionGroup.indexOf("Spendy worker"));
    expect(attentionGroup.indexOf("Suspended")).toBeLessThan(attentionGroup.indexOf("Stopped worker"));

    // Neutral-only hygiene items stay out of Needs you and preserve existing activity sort order.
    expect(otherGroup).toContain("Calm worker");
    expect(otherGroup).toContain("No-expiry worker");
    expect(otherGroup.indexOf("Calm worker")).toBeLessThan(otherGroup.indexOf("No-expiry worker"));
    expect(attentionGroup).not.toContain("Set a passport expiry");
  });

  it("shows the calm empty-attention line when nothing needs attention", () => {
    const calm = makeAgent("calm", { name: "Calm worker" });
    const hygieneOnly = makeAgent("hygiene", {
      name: "No-expiry worker",
      passport_pubkey: "pk_hygiene_12345678",
      expires_at: null,
    });
    const agents = [calm, hygieneOnly];
    const attentionQueue = buildFleetAttention(agents, [], NOW);

    const html = renderToStaticMarkup(
      <AgentFleetTable
        agents={agents}
        attentionQueue={attentionQueue}
        visaTtlSeconds={300}
        logsAvailable
        agentsAvailable
      />,
    );

    expect(html).toContain("No agent needs your attention right now");
    expect(html.indexOf("No agent needs your attention right now")).toBeLessThan(html.indexOf("Calm worker"));
    expect(html).not.toContain('data-fleet-group="attention"');
    expect(html).not.toContain("Everything else");
    expect(html).toContain("Calm worker");
    expect(html).toContain("No-expiry worker");
  });

  it("merges spend against cap and last seen into one quiet secondary line, moving custody and meters into Details", () => {
    const uncapped = makeAgent("u1", {
      name: "Uncapped worker",
      passport_pubkey: "pk_1234567890abcdef",
      spent_microcents: 348_000_000,
      budget_cents: null,
      last_seen_at: null,
    });
    const capped = makeAgent("c1", {
      name: "Capped worker",
      spent_microcents: 125_000_000,
      budget_cents: 500,
      spent_tokens: 1200,
      budget_tokens: 10000,
      last_seen_at: null,
    });

    const custody = {
      u1: toDeclaredKeyStorageView({ store: "os", fallback: false, declaredAt: NOW.toISOString() }, null),
    };

    const html = renderToStaticMarkup(
      <AgentFleetTable
        agents={[uncapped, capped]}
        attentionQueue={[]}
        keyCustody={custody}
        visaTtlSeconds={300}
        logsAvailable
        agentsAvailable
      />,
    );

    expect(html).toContain("$3.48 spent · no cap");
    expect(html).toContain("$1.25 of $5.00 cap");
    expect(html).toContain("last seen never");

    // Full cap bars and key custody live inside the collapsed <details> summary list, never deleted.
    const detailsMatch = html.match(/<details class="pc-fleet-details"><summary>Details<\/summary>[\s\S]*?<\/details>/g);
    expect(detailsMatch?.length).toBeGreaterThanOrEqual(2);
    const detailsAll = detailsMatch!.join("\n");
    expect(detailsAll).toContain("Token cap (cumulative)");
    expect(detailsAll).toContain("Cost cap (cumulative)");
    expect(detailsAll).toContain("Key custody (declared)");
    expect(detailsAll).toContain("Tier 1 · OS store");
    expect(detailsAll).toContain('class="pc-budget-meter"');
  });

  it("keeps every existing control, filter, sort option, and row action intact", () => {
    const active = makeAgent("a1", { name: "Alpha" });
    const suspended = makeAgent("s1", { name: "Beta", status: "suspended" });
    const attentionQueue = buildFleetAttention([active, suspended], [], NOW);

    const html = renderToStaticMarkup(
      <AgentFleetTable
        agents={[active, suspended]}
        attentionQueue={attentionQueue}
        visaTtlSeconds={300}
        logsAvailable
        agentsAvailable
      />,
    );

    // Search, filter select, sort select
    expect(html).toContain('placeholder="Agent name, passport ID, or direct identity…"');
    for (const option of ["Not revoked", "All states", "Active", "Suspended", "Revoked", "Needs attention"]) {
      expect(html).toContain(option);
    }
    for (const sort of ["Recent activity", "Name", "Highest spend", "Budget risk"]) {
      expect(html).toContain(sort);
    }

    // Desktop row Open + Actions menu controls + mobile card controls
    expect(html).toContain('href="/dashboard/agents/a1"');
    expect(html).toContain('aria-label="View agent workspace for Alpha"');
    expect(html).toContain('<details class="pc-row-menu"><summary aria-label="Actions for Alpha">Actions</summary>');
    expect(html).toContain("Edit budgets");
    expect(html).toContain("Edit scopes");
    expect(html).toContain('data-control="suspend"');
    expect(html).toContain("Suspend agent");
    expect(html).toContain('data-control="reactivate"');
    expect(html).toContain("Reactivate agent");
    expect(html).toContain("Open agent");

    // Dashboard page passes the already-computed attentionQueue prop with no new query
    const pageSource = readFileSync(resolve(process.cwd(), "app/dashboard/page.tsx"), "utf8");
    expect(pageSource).toContain("attentionQueue={attentionQueue}");
  });
});
