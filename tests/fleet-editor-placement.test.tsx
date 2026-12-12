// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
vi.mock("@/app/dashboard/actions-client", () => ({
  setAgentSuspended: vi.fn(), updateAgentBudgets: vi.fn(), updateAgentScopes: vi.fn(),
}));
import { AgentFleetTable } from "@/components/AgentFleetTable";

const agents = ["Alpha", "Beta", "Gamma"].map((name, index) => ({
  id: `agent-${index}`, name, passport_pubkey: "pk", status: "active",
  budget_tokens: 1000, budget_cents: 100, spent_tokens: 0, spent_microcents: 0,
  last_seen_at: null, allowed_scopes: [],
}));
const scroll = vi.fn();
beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 656 });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
  scroll.mockClear();
});
afterEach(cleanup);
function fleet() {
  return render(<AgentFleetTable agents={agents} agentsAvailable logsAvailable visaTtlSeconds={300} />);
}
function agentContainer(name: string, layout: "table" | "card") {
  const link = screen.getAllByRole("link", { name })[layout === "table" ? 0 : 1];
  return link!.closest(layout === "table" ? "tr" : "li") as HTMLElement;
}
function open(name: string, kind: "budgets" | "scopes", layout: "table" | "card") {
  const container = agentContainer(name, layout);
  if (layout === "table") {
    const menu = container.querySelector("details.pc-row-menu")!;
    menu.setAttribute("open", "");
    fireEvent(menu, new Event("toggle"));
  }
  const button = within(container).getByRole("button", { name: layout === "table" ? `Edit ${kind}` : kind === "budgets" ? "Budgets" : "Scopes" });
  button.focus();
  fireEvent.click(button);
  return { container, button };
}
describe("Fleet editor placement and focus", () => {
  for (const layout of ["table", "card"] as const) {
    for (const kind of ["budgets", "scopes"] as const) {
      it(`opens ${kind} directly under the selected ${layout} and restores its opener`, () => {
        fleet();
        const { container, button } = open("Alpha", kind, layout);
        const editor = screen.getByLabelText(`Edit ${kind} for Alpha`);
        if (layout === "table") {
          expect(container.nextElementSibling?.contains(editor)).toBe(true);
          expect(editor.closest("td")?.colSpan).toBe(2);
        } else {
          expect(container.contains(editor)).toBe(true);
        }
        expect(document.querySelectorAll(".pc-fleet-editor")).toHaveLength(1);
        expect(document.activeElement).toBe(editor);
        expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
        fireEvent.click(within(editor).getByRole("button", { name: "Close" }));
        expect(document.querySelector(".pc-fleet-editor")).toBeNull();
        expect(document.activeElement).toBe(button);
      });
    }
  }
  it("switches agents and editor kinds without duplicating editors or retaining budget inputs", () => {
    fleet();
    open("Alpha", "budgets", "table");
    const editor = screen.getByLabelText("Edit budgets for Alpha");
    fireEvent.change(within(editor).getByLabelText(/Token cap/), { target: { value: "77" } });
    open("Beta", "budgets", "table");
    const next = screen.getByLabelText("Edit budgets for Beta");
    expect((within(next).getByLabelText(/Token cap/) as HTMLInputElement).value).toBe("1000");
    expect(document.querySelectorAll(".pc-fleet-editor")).toHaveLength(1);
    const { button } = open("Beta", "scopes", "card");
    const scopes = screen.getByLabelText("Edit scopes for Beta");
    expect(agentContainer("Beta", "card").contains(scopes)).toBe(true);
    fireEvent.click(within(scopes).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(button);
  });
});
