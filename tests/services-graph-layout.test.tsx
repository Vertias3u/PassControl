import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ServiceOverview } from "@/app/dashboard/services/services-data";
import { buildControlGraph } from "@/lib/control-graph";

const servicesOverviewMock = vi.fn<() => Promise<ServiceOverview[]>>();

vi.mock("next/navigation", () => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`redirect:${path}`);
  }),
}));

vi.mock("@/lib/supabase/server", () => ({
  userClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: "user-1", email: "owner@example.com" } } }),
    },
    from: (table: string) => {
      const result =
        table === "agents"
          ? {
              data: [
                {
                  id: "ag-1",
                  name: "Ops Bot",
                  passport_pubkey: "abcd1234",
                  status: "active",
                  allowed_scopes: [{ provider: "anthropic", models: ["claude-sonnet-4-6"] }],
                  budget_tokens: null,
                  budget_cents: null,
                  spent_tokens: 0,
                  spent_microcents: 0,
                  policy: null,
                  policy_shadow: null,
                  fallbacks: null,
                },
              ],
              error: null,
            }
          : table === "provider_credentials"
            ? { data: [{ provider: "anthropic" }], error: null }
            : { data: [], error: null };
      const chain = {
        select: () => chain,
        eq: () => chain,
        is: () => chain,
        gt: () => chain,
        order: () => chain,
        limit: async () => result,
      };
      return chain;
    },
  })),
}));

vi.mock("@/lib/mfa", () => ({
  needsMfaStepUp: vi.fn(async () => false),
}));

vi.mock("@/lib/state/killswitch", () => ({
  observeServiceKill: vi.fn(async () => false),
  readKillState: vi.fn(async () => ({
    userKill: false,
    platformKill: false,
    denylist: [] as string[],
  })),
}));

vi.mock("@/lib/operator-allowlist", () => ({
  operatorEmails: () => new Set<string>(),
}));

vi.mock("@/app/dashboard/service-actions", () => ({
  setServiceKill: vi.fn(),
  observeServiceKillAction: vi.fn(),
}));

vi.mock("@/app/dashboard/services/services-data", () => ({
  readServicesOverview: (...args: unknown[]) => servicesOverviewMock(...(args as [])),
}));

vi.mock("@/components/dashboard/DashboardShell", () => ({
  DashboardShell: ({
    title,
    description,
    eyebrow,
    contentClassName,
    children,
  }: {
    title: string;
    description?: string;
    eyebrow?: string;
    contentClassName?: string;
    children: ReactNode;
  }) => (
    <main data-shell-title={title} data-shell-eyebrow={eyebrow} className={contentClassName}>
      <h1>{title}</h1>
      {description ? <p>{description}</p> : null}
      {children}
    </main>
  ),
}));

vi.mock("@/components/dashboard/DashboardTime", () => ({
  DashboardTimestamp: ({ value }: { value: string }) => <time>{value}</time>,
}));

vi.mock("@/components/dashboard/CallDetailDrawer", () => ({
  CallDetailDrawer: () => null,
}));

const { default: ServicesPage } = await import("@/app/dashboard/services/page");
const { default: ControlGraphPage } = await import("@/app/dashboard/graph/page");
const { ServiceStopControl } = await import("@/components/ServiceStopControl");
const { ControlGraph } = await import("@/components/dashboard/ControlGraph");

const stopControlSource = readFileSync(resolve(process.cwd(), "components/ServiceStopControl.tsx"), "utf8");
const graphSource = readFileSync(resolve(process.cwd(), "components/dashboard/ControlGraph.tsx"), "utf8");

describe("Services page 2.0 layout", () => {
  it("leads with connected and stopped counts, marks stopped services in words, and keeps unconnected rows to one line + one action", async () => {
    servicesOverviewMock.mockResolvedValue([
      {
        id: "github",
        label: "GitHub",
        stopped: true,
        token: { state: "stored", label: "Work PAT", createdAt: "2026-11-20T10:00:00Z", count: 1 },
        agents: {
          state: "ok",
          total: 2,
          withAccess: [{ id: "ag-1", name: "Ops Bot", state: "rules", rules: 2, writes: 1, cap: 60 }],
        },
        lastHour: { state: "ok", calls: 4, refused: 1 },
      },
      {
        id: "discord",
        label: "Discord",
        stopped: false,
        token: { state: "stored", label: "Bot token", createdAt: "2026-11-21T10:00:00Z", count: 1 },
        agents: { state: "ok", total: 2, withAccess: [] },
        lastHour: { state: "ok", calls: 0, refused: 0 },
      },
      {
        id: "notion",
        label: "Notion",
        stopped: false,
        token: { state: "none" },
        agents: { state: "ok", total: 2, withAccess: [] },
        lastHour: { state: "ok", calls: 0, refused: 0 },
      },
    ]);

    const html = renderToStaticMarkup(await ServicesPage());

    // House-style shell & lead line.
    expect(html).toContain('class="pc-agent-content"');
    expect(html).toContain('data-services-lead="true"');
    expect(html).toContain("2 of 3 services connected · 1 stopped.");

    // Stopped service is marked clearly in words AND signal attribute (never colour alone).
    expect(html).toContain('data-service-card="github" data-service-state="stopped"');
    expect(html).toContain('data-service-status="stopped" data-signal="danger">Stopped</span>');
    expect(html).toContain('data-service-stop="stopped"');
    expect(html).toContain("GitHub · Stopped");
    expect(html).toContain("Every GitHub call from every agent in this workspace is refused. Model calls are not affected.");
    expect(html).toContain('data-action="resume-service"');

    // Connected running service uses summary list + ServiceStopControl.
    expect(html).toContain('data-service-card="discord" data-service-state="connected"');
    expect(html).toContain('data-service-status="connected" data-signal="ok">Connected</span>');
    expect(html).toContain("Discord · Running");
    expect(html).toContain("pc-summary-list");

    // Not-connected service is one line + one action (pc-empty-feature-row).
    expect(html).toContain('data-service-card="notion" data-service-state="not-connected"');
    expect(html).toContain("pc-empty-feature-row");
    expect(html).toContain('data-service-status="not-connected">Not connected</span>');
    expect(html).toContain('href="/dashboard/settings#services"');
    expect(html).toContain("Add token in Settings");

    // Explanation sits behind one closed How it works fold.
    expect(html).toMatch(/<details[^>]*data-services-help[^>]*>/);
    expect(html).not.toMatch(/<details[^>]*data-services-help[^>]*\bopen\b/);
  });

  it("keeps the Add token in Settings action link at least 24px tall (WCAG 2.5.8)", async () => {
    servicesOverviewMock.mockResolvedValue([
      {
        id: "notion",
        label: "Notion",
        stopped: false,
        token: { state: "none" },
        agents: { state: "ok", total: 1, withAccess: [] },
        lastHour: { state: "ok", calls: 0, refused: 0 },
      },
    ]);

    const html = renderToStaticMarkup(await ServicesPage());
    expect(html).toContain('class="pc-service-row__action"');
    expect(html).toMatch(/<a[^>]*class="pc-service-row__action"[^>]*>Add token in Settings<\/a>/);

    const css = readFileSync(resolve(process.cwd(), "app/globals.css"), "utf8");
    const actionBlock = css.slice(css.indexOf(".pc-service-row__action {"));
    const actionRule = actionBlock.slice(0, actionBlock.indexOf("}"));
    expect(actionRule).toMatch(/display:\s*inline-flex/);
    expect(actionRule).toMatch(/align-items:\s*center/);
    expect(actionRule).toMatch(/min-height:\s*24px/);
  });

  it("keeps ServiceStopControl server actions, confirmation step, data-* attributes, disabled states, and button semantics exact", () => {
    // Server actions unchanged.
    expect(stopControlSource).toContain("setServiceKill");
    expect(stopControlSource).toContain("observeServiceKillAction");
    expect(stopControlSource).toContain("await setServiceKill(service, next)");
    expect(stopControlSource).toContain("await observeServiceKillAction(service, unconfirmed?.requested ?? stopped === true)");

    // Confirmation step, data-* attributes, and disabled states unchanged.
    expect(stopControlSource).toContain('data-service-stop={phase}');
    expect(stopControlSource).toContain('data-service={service}');
    expect(stopControlSource).toContain('data-service-stop-durable="false"');
    expect(stopControlSource).toContain('data-action="retry-service-save"');
    expect(stopControlSource).toContain('data-action="refresh-service-stop"');
    expect(stopControlSource).toContain('data-action="resume-service"');
    expect(stopControlSource).toContain('data-confirm="stop-service"');
    expect(stopControlSource).toContain('data-action="confirm-stop-service"');
    expect(stopControlSource).toContain('data-action="stop-service"');
    expect(stopControlSource).toContain("disabled={pending}");

    // Stays a button, never a switch or checkbox (rule 2), and uses sentence case (no CAPS).
    expect(stopControlSource).not.toContain('role="switch"');
    expect(stopControlSource).not.toContain('type="checkbox"');
    expect(stopControlSource).not.toContain('"RUNNING"');
    expect(stopControlSource).not.toContain('"STOPPED"');
    expect(stopControlSource).not.toContain('"STATE UNREADABLE"');

    const runningHtml = renderToStaticMarkup(
      <ServiceStopControl service="github" serviceLabel="GitHub" initialStopped={false} failClosed={false} />
    );
    expect(runningHtml).toContain("<button type=\"button\"");
    expect(runningHtml).toContain('data-action="stop-service"');
    expect(runningHtml).toContain("GitHub · Running");
  });
});

describe("Control graph page 2.0 layout", () => {
  it("leads with the topology summary line and places the explanation behind one closed How it works fold", async () => {
    const html = renderToStaticMarkup(await ControlGraphPage());

    expect(html).toContain("pc-agent-content");
    expect(html).toContain('data-graph-lead="true"');
    expect(html).toContain("1 agent · 1 provider · 1 allowed route");

    // One closed "How it works" fold holds the legend and call-flow explanation.
    const foldMatches = html.match(/data-graph-help/g) ?? [];
    expect(foldMatches).toHaveLength(1);
    expect(html).not.toMatch(/<details[^>]*data-graph-help[^>]*\bopen\b/);
    expect(html).toContain("How it works");
    expect(html).toContain("Lines are possible routes—not calls.");
    expect(html).toContain("The graph never reconstructs history with today&#x27;s policy.");

    // Sentence case and no italic <em> tags.
    expect(html).toContain("1 · Agent asks");
    expect(html).toContain("2 · Controls check");
    expect(html).toContain("3 · Key used here");
    expect(html).toContain("4 · Provider");
    expect(graphSource).not.toContain("STANDING BY");
    expect(graphSource).not.toMatch(/<em\b/);
  });

  it("renders ControlGraph cleanly with its How it works fold when given a direct snapshot", () => {
    const snapshot = buildControlGraph({
      agents: [],
      providerCredentials: [],
      grants: [],
      logs: [],
      killArmed: true,
      denylistedAgentIds: [],
    });
    const html = renderToStaticMarkup(
      <ControlGraph
        userId="user-1"
        initialSnapshot={snapshot}
        callContext={{ shadowRevisions: {}, agentNames: {} }}
      />
    );
    expect(html).toContain("Kill switch armed");
    expect(html).toContain("data-graph-help");
    expect(html).toContain("No agents yet");
  });
});
