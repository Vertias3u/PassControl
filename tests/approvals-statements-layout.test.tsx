// Layout guards for Approvals and Statements (2.0 UI run 7):
// waiting items newest-first and before answered history, calm empty states,
// and the Statements lead line (calm when intact, loud when broken).
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { PendingApprovalView } from "@/components/ApprovalsPanel";

vi.mock("@/app/dashboard/approvals/actions", () => ({ decideApprovalAction: vi.fn() }));
vi.mock("@/app/dashboard/agents/[id]/injection-actions", () => ({ clearInjectionTaint: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const { ApprovalsPanel, partitionApprovals } = await import("@/components/ApprovalsPanel");

const baseApproval: PendingApprovalView = {
  id: "approval-1",
  agentId: "agent-1",
  agentName: "Scout",
  serviceLabel: "GitHub",
  method: "POST",
  path: "/repos/acme/app/issues",
  preview: "",
  createdAt: Date.parse("2026-11-23T10:00:00Z"),
  onTelegram: false,
  hold: null,
};

describe("Approvals layout", () => {
  it("puts waiting items newest first and ahead of answered history", () => {
    const older: PendingApprovalView = {
      ...baseApproval,
      id: "older-waiting",
      agentName: "OlderAgent",
      createdAt: Date.parse("2026-11-23T09:00:00Z"),
    };
    const newer: PendingApprovalView = {
      ...baseApproval,
      id: "newer-waiting",
      agentName: "NewerAgent",
      createdAt: Date.parse("2026-11-23T11:00:00Z"),
    };
    const answered: PendingApprovalView = {
      ...baseApproval,
      id: "already-answered",
      agentName: "DoneAgent",
      createdAt: Date.parse("2026-11-23T12:00:00Z"),
    };

    const { waiting, answered: history } = partitionApprovals([older, answered, newer], {
      "already-answered": { ok: true, text: "Approved. The agent's next try sends it, once." },
    });
    expect(waiting.map((i) => i.id)).toEqual(["newer-waiting", "older-waiting"]);
    expect(history.map((i) => i.id)).toEqual(["already-answered"]);

    const html = renderToStaticMarkup(<ApprovalsPanel items={[older, newer]} />);
    expect(html.indexOf("NewerAgent")).toBeGreaterThan(-1);
    expect(html.indexOf("OlderAgent")).toBeGreaterThan(-1);
    expect(html.indexOf("NewerAgent")).toBeLessThan(html.indexOf("OlderAgent"));
    // Deny stays quiet (ghost), never red/danger.
    const denyTag = (html.match(/<button\b[^>]*data-action="deny"[^>]*>/) ?? [])[0] ?? "";
    expect(denyTag).toContain("ghost");
    expect(denyTag).not.toContain("danger");
  });

  it("shows a calm empty state with alert destination note and folds setup behind How it works", () => {
    const html = renderToStaticMarkup(<ApprovalsPanel items={[]} />);
    expect(html).toContain('data-approvals="empty"');
    expect(html).toContain("Nothing is waiting for you.");
    expect(html).toContain("/dashboard/settings#settings-alerts");
    expect(html).toContain("How it works");
    expect(html).not.toContain('data-action="approve"');
  });
});

