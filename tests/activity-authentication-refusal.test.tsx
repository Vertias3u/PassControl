import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityWorkspace } from "@/components/dashboard/ActivityWorkspace";
it("shows authentication refusals in Activity without counting them as governed calls", () => {
  const out = renderToStaticMarkup(<ActivityWorkspace logs={[]} logsAvailable callContext={{ agentNames: { "agent-1": "Scout" } } as never}
    adminRows={[{ id: "audit-1", created_at: "2026-12-02T00:00:00Z", action: "agent.authentication_refused", target_type: "agent", target_id: "agent-1", metadata: { stage: "authentication", code: "blocked_suspended", route: "/api/auth/challenge" } }]} />);
  expect(out).toContain("Authentication refusals");
  expect(out).toContain("Agent suspended");
  expect(out).toContain("No model call, charge or call receipt");
  expect(out).toContain('href="/dashboard/agents/agent-1"');
  expect(out).toContain("Scout");
});
