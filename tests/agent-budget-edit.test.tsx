import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/dashboard/actions-client", () => ({ updateAgentBudgets: vi.fn() }));
import { AgentBudgetEdit } from "@/components/AgentBudgetEdit";
import { readBudgetEditorAgent } from "@/app/dashboard/agents/[id]/budget-editor-data";

const agent = { id: "a1", name: "Scout", budget_tokens: 500, budget_cents: 50, budget_period: "day" as const, budget_period_cents: 2000, pause_percent: 80, pause_action: "switch", pause_switch_provider: "openai", pause_switch_model: "gpt-5-mini", allowed_scopes: [{ provider: "openai", models: ["gpt-5-mini"] }] };

function database(data: unknown, error: unknown = null) {
  const query = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn().mockResolvedValue({ data, error }) };
  query.select.mockReturnValue(query); query.eq.mockReturnValue(query);
  return { from: vi.fn().mockReturnValue(query), query };
}

describe("agent workspace budget editor", () => {
  it("offers a named keyboard button opening a labelled dialog", () => {
    const html = renderToStaticMarkup(<AgentBudgetEdit agent={agent} />);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*aria-label="Edit budgets for Scout"[^>]*aria-haspopup="dialog"[^>]*>Edit<\/button>/);
    expect(html).toContain('aria-labelledby=');
  });
  it("reuses the fleet BudgetEditor and its save path", () => {
    const source = readFileSync("components/AgentBudgetEdit.tsx", "utf8");
    expect(source).toContain('import { BudgetEditor');
    expect(source).toContain('from "@/components/AgentFleetTable"');
    expect(source).toContain('<BudgetEditor');
    expect(source).not.toContain('updateAgentBudgets');
    expect(source).toContain('key={');
    expect(source).toContain('router.refresh()');
    const header = readFileSync("components/AgentOperatingHeader.tsx", "utf8");
    expect(header).toMatch(/Spend and limits[\s\S]*budgetEdit/);
    const page = readFileSync("app/dashboard/agents/[id]/page.tsx", "utf8");
    expect(page).toContain('readBudgetEditorAgent(db, user.id, id)');
    expect(page).toContain('budgetEdit={');
  });
  it("loads the complete saved editor settings for this tenant and agent", async () => {
    const db = database(agent);
    expect(await readBudgetEditorAgent(db as never, "owner", "a1")).toEqual(agent);
    expect(db.from).toHaveBeenCalledWith("agents");
    expect(db.query.eq.mock.calls).toEqual([["user_id", "owner"], ["id", "a1"]]);
    const columns = db.query.select.mock.calls[0]![0] as string;
    for (const field of Object.keys(agent)) expect(columns.split(", ")).toContain(field);
  });
  it("does not supply guessed settings on a failed or missing read", async () => {
    expect(await readBudgetEditorAgent(database(null, { message: "unavailable" }) as never, "owner", "a1")).toBeNull();
    expect(await readBudgetEditorAgent(database(null) as never, "owner", "a1")).toBeNull();
  });
});
