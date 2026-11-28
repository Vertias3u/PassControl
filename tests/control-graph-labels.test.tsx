import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  buildControlGraph,
  type ControlGraphAgentRow,
  type ControlGraphGrantRow,
} from "@/lib/control-graph";
import type { DepartureRow } from "@/lib/departures";

vi.mock("@/components/dashboard/DashboardTime", () => ({
  DashboardTimestamp: ({ value }: { value: string }) => <time>{value}</time>,
}));

vi.mock("@/components/dashboard/CallDetailDrawer", () => ({
  CallDetailDrawer: () => null,
}));

import {
  ControlGraph,
  DENSE_AGENT_LABEL_THRESHOLD,
  RECENT_EVENT_AGENT_CAP,
  STAGE_BAND_HEIGHT,
  initialNodePositions,
  nodeRadius,
  recentEventAgentNodeIds,
  shouldShowNodeLabel,
} from "@/components/dashboard/ControlGraph";

const NOW = new Date("2026-11-24T12:00:00.000Z");

function makeAgent(index: number, overrides: Partial<ControlGraphAgentRow> = {}): ControlGraphAgentRow {
  const num = String(index + 1).padStart(2, "0");
  return {
    id: `ag-${num}`,
    name: `Fleet Agent ${num}`,
    passport_pubkey: `pub-${num}`,
    status: "active",
    allowed_scopes: [{ provider: "anthropic", models: ["claude-sonnet-4-6"] }],
    budget_tokens: null,
    budget_cents: null,
    spent_tokens: 0,
    spent_microcents: 0,
    policy: null,
    fallbacks: null,
    ...overrides,
  };
}

function makeLog(id: string, agentId: string): DepartureRow {
  return {
    id,
    agent_id: agentId,
    user_id: "user-1",
    created_at: "2026-11-24T11:59:00.000Z",
    passport_id: null,
    jti: null,
    auth_method: "passport",
    agent_access_key_id: null,
    credential_use_id: null,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    input_tokens: 10,
    output_tokens: 5,
    cost_microcents: 1000,
    status: "ok",
    latency_ms: 180,
    receipt: null,
    policy_shadow_would: null,
  };
}

function extractAgentGroups(html: string): Array<{
  nodeId: string;
  labelVisible: string;
  hasText: boolean;
  hasTitle: boolean;
  titleText: string;
}> {
  const groups = html.match(/<g class="pc-control-graph__node is-agent"[\s\S]*?<\/g>/g) ?? [];
  return groups.map((group) => {
    const idMatch = group.match(/data-node-id="([^"]+)"/);
    const visibleMatch = group.match(/data-label-visible="([^"]+)"/);
    const titleMatch = group.match(/<title>([^<]*)<\/title>/);
    return {
      nodeId: idMatch?.[1] ?? "",
      labelVisible: visibleMatch?.[1] ?? "",
      hasText: /<text\b/.test(group),
      hasTitle: Boolean(titleMatch),
      titleText: titleMatch?.[1] ?? "",
    };
  });
}

describe("ControlGraph fleet readability and labelling", () => {
  it("renders visible labels for all 6 agents when below the dense threshold", () => {
    const agents = Array.from({ length: 6 }, (_, i) => makeAgent(i));
    const snapshot = buildControlGraph({
      agents,
      providerCredentials: ["anthropic"],
      grants: [],
      logs: [],
      killArmed: false,
      now: NOW,
    });
    const html = renderToStaticMarkup(
      <ControlGraph
        userId="user-1"
        initialSnapshot={snapshot}
        callContext={{ shadowRevisions: {}, agentNames: {} }}
      />
    );

    const rendered = extractAgentGroups(html);
    expect(rendered).toHaveLength(6);
    expect(rendered.every((g) => g.labelVisible === "true" && g.hasText)).toBe(true);
    expect(rendered.every((g) => g.hasTitle)).toBe(true);
    for (let i = 0; i < 6; i += 1) {
      expect(html).toContain(`Fleet Agent 0${i + 1}`);
    }
  });

  it("with 41 agents renders visible labels only for selected, attention, and recent-event nodes", () => {
    const agents = Array.from({ length: 41 }, (_, i) => {
      if (i === 14) return makeAgent(i, { status: "suspended" });
      if (i === 24) return makeAgent(i, { status: "revoked" });
      return makeAgent(i);
    });
    const grants: ControlGraphGrantRow[] = [
      {
        id: "grant-1",
        agent_id: "ag-30",
        scopes: [{ provider: "openai", models: ["gpt-5-mini"] }],
        expires_at: "2026-11-24T14:00:00.000Z",
        revoked_at: null,
      },
    ];
    const snapshot = buildControlGraph({
      agents,
      providerCredentials: ["anthropic", "openai"],
      grants,
      logs: [makeLog("log-1", "ag-35")],
      killArmed: false,
      denylistedAgentIds: ["ag-20"],
      now: NOW,
    });
    const html = renderToStaticMarkup(
      <ControlGraph
        userId="user-1"
        initialSnapshot={snapshot}
        callContext={{ shadowRevisions: {}, agentNames: {} }}
      />
    );

    const rendered = extractAgentGroups(html);
    expect(rendered).toHaveLength(41);

    // Expected visible labels:
    // - ag-01 (initial selected node)
    // - ag-15 (suspended)
    // - ag-20 (emergency-blocked / armed)
    // ag-25 is revoked: finished, not something that needs the owner, so no label.
    // - ag-30 (active break-glass elevation)
    // - ag-35 (recent event)
    const expectedLabelled = new Set([
      "agent:ag-01",
      "agent:ag-15",
      "agent:ag-20",
      "agent:ag-30",
      "agent:ag-35",
    ]);

    const labelled = rendered.filter((g) => g.hasText);
    const unlabelled = rendered.filter((g) => !g.hasText);

    expect(new Set(labelled.map((g) => g.nodeId))).toEqual(expectedLabelled);
    expect(labelled.every((g) => g.labelVisible === "true")).toBe(true);
    expect(unlabelled).toHaveLength(36);
    expect(unlabelled.every((g) => g.labelVisible === "false")).toBe(true);
    // Every unlabelled agent still has its name in an accessible <title>.
    expect(unlabelled.every((g) => g.hasTitle && g.titleText.includes("Fleet Agent"))).toBe(true);
  });

  it("caps recent-event labels when 41 agents all have stored events, and reveals on hover or focus", () => {
    const agents = Array.from({ length: 41 }, (_, i) => makeAgent(i));
    const logs = Array.from({ length: 40 }, (_, i) =>
      makeLog(`log-${i}`, `ag-${String(i + 2).padStart(2, "0")}`)
    );
    const snapshot = buildControlGraph({
      agents,
      providerCredentials: ["anthropic"],
      grants: [],
      logs,
      killArmed: false,
      now: NOW,
    });

    const recent = recentEventAgentNodeIds(snapshot.events, null);
    expect(recent.size).toBe(RECENT_EVENT_AGENT_CAP);

    // An ordinary agent (ag-40) is unlabelled at rest, then labelled under pointer hover or keyboard focus.
    const ordinaryNode = snapshot.nodes.find((n) => n.id === "agent:ag-40")!;
    expect(
      shouldShowNodeLabel({
        node: ordinaryNode,
        agentCount: 41,
        selectedNodeId: "agent:ag-01",
        focusedAgentNodeId: null,
        hoveredNodeId: null,
        focusedNodeId: null,
        recentAgentNodeIds: recent,
        agentDetail: snapshot.agents["ag-40"],
      })
    ).toBe(false);
    expect(
      shouldShowNodeLabel({
        node: ordinaryNode,
        agentCount: 41,
        selectedNodeId: "agent:ag-01",
        focusedAgentNodeId: null,
        hoveredNodeId: "agent:ag-40",
        focusedNodeId: null,
        recentAgentNodeIds: recent,
        agentDetail: snapshot.agents["ag-40"],
      })
    ).toBe(true);
    expect(
      shouldShowNodeLabel({
        node: ordinaryNode,
        agentCount: 41,
        selectedNodeId: "agent:ag-01",
        focusedAgentNodeId: null,
        hoveredNodeId: null,
        focusedNodeId: "agent:ag-40",
        recentAgentNodeIds: recent,
        agentDetail: snapshot.agents["ag-40"],
      })
    ).toBe(true);
  });

  it("places every node below the stage caption band and clips the graph layer below it", () => {
    for (const count of [6, DENSE_AGENT_LABEL_THRESHOLD, 41]) {
      const agents = Array.from({ length: count }, (_, i) => makeAgent(i));
      const snapshot = buildControlGraph({
        agents,
        providerCredentials: ["anthropic", "openai", "google", "groq", "mistral"],
        grants: [],
        logs: [],
        killArmed: false,
        now: NOW,
      });
      const positions = initialNodePositions(snapshot.nodes);
      for (const node of snapshot.nodes) {
        const pos = positions.get(node.id);
        expect(pos).toBeDefined();
        const r = nodeRadius(node, count);
        expect(pos!.y - r).toBeGreaterThan(STAGE_BAND_HEIGHT);
      }

      const html = renderToStaticMarkup(
        <ControlGraph
          userId="user-1"
          initialSnapshot={snapshot}
          callContext={{ shadowRevisions: {}, agentNames: {} }}
        />
      );
      expect(html).toContain('data-stage-band="true"');
      expect(html).toContain('clip-path="url(#pc-graph-viewport)"');
      // Stage caption band renders after the nodes layer so nodes never paint over captions.
      expect(html.lastIndexOf('data-stage-band="true"')).toBeGreaterThan(
        html.lastIndexOf('pc-control-graph__node')
      );
    }
  });
});
