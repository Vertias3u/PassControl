// The stepper is the only part of the activation guide an operator reads before
// they understand the product, and `stepState` computes it from an index lookup
// into a list of stage names. That is quiet code with a loud failure mode: drop
// a name from the list and indexOf returns -1, so every earlier step falls
// through both branches and renders grey `upcoming`.
//
// The concrete regression this pins: a refused first call would visibly
// un-complete the provider key and the agent the operator had just finished
// creating, telling them their setup had come undone when only the call failed.
// Nothing in the derived state is wrong when that happens — the stage is still
// `diagnose` — so a logic-level test cannot see it. Only the markup can.
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/lib/supabase/client", () => ({
  browserClient: () => ({
    channel: () => ({ on() { return this; }, subscribe() { return this; } }),
    removeChannel() {},
  }),
}));
vi.mock("@/components/ProviderKeyOnramp", () => ({ ProviderKeyOnramp: () => null }));
vi.mock("@/components/PassportIssuanceModal", () => ({ PassportIssuanceModal: () => null }));
vi.mock("@/components/DirectAgentConnect", () => ({ DirectAgentConnect: () => null }));

const { FirstCallActivation } = await import("@/components/dashboard/FirstCallActivation");

const agents = [
  { id: "agent-1", name: "Scout", status: "active", identityKind: "passport" as const },
];
const log = (status: string) => ({
  id: "l1",
  agent_id: "agent-1",
  provider: "openai",
  model: "gpt-5-mini",
  status,
  receipt: null,
  auth_method: "passport" as const,
  created_at: "2026-08-20T10:00:00.000Z",
});

const html = (initialLogs: ComponentProps<typeof FirstCallActivation>["initialLogs"], overrides: Partial<ComponentProps<typeof FirstCallActivation>> = {}) =>
  renderToStaticMarkup(
    <FirstCallActivation
      userId="u1"
      providerConfigured
      refusalTest={null}
      initiallyHidden={false}
      agents={agents}
      initialLogs={initialLogs}
      integrations={["generic"]}
      logsAvailable
      {...overrides}
    />
  );

const steps = (markup: string) =>
  (markup.match(/<li data-state="([a-z]+)"/g) ?? []).map((li) => li.split('"')[1]);

describe("first-call stepper markup", () => {
  it("gives subscription users a path beside the API-key checklist", () => {
    const out = html([], { providerConfigured: false, agents: [] });
    expect(out).toContain("no provider key is needed");
    expect(out).toContain("passcontrol configure claude-code --subscription --write");
    expect(out).toContain("passcontrol sidecar");
    expect(out).toContain("Reported by Claude Code");
    expect(out).toContain("this checklist tracks API-key calls");
    expect(out).toContain('href="https://github.com/Vertias3u/PassControl/blob/main/docs/integrations/claude-code.md#on-a-claude-pro-or-max-subscription"');
  });

  it("shows four steps, ending on proving a refusal", () => {
    const out = html([]);
    expect(out).toContain("Prove a refusal");
    expect(steps(out)).toHaveLength(4);
  });

  // Owner, 2026-11-23: the guide stayed full-size halfway through setup. Before
  // the first step it explains itself and shows the step; once started, the
  // explanation goes and the step panel folds behind one line.
  it("explains itself before setup starts and folds once a step is done", () => {
    const fresh = html([], { providerConfigured: false, agents: [] });
    expect(steps(fresh)[0]).not.toBe("complete");
    expect(fresh).toContain("Configuration is not proof.");
    expect(fresh).toMatch(/<details class="pc-first-call__more" open="">/);
    const started = html([]);
    expect(started).not.toContain("Configuration is not proof.");
    expect(started).toMatch(/<details class="pc-first-call__more">/);
    expect(started).toContain("Show the next step");
  });

  it("marks the outstanding governed call as current", () => {
    expect(steps(html([]))).toEqual(["complete", "complete", "current", "upcoming"]);
  });

  // ── The regression that shipped, and the test that would have caught it ────
  //
  // Dismissal used to resolve in an effect, so the server rendered nothing and
  // the client never mounted to fix it. Every dismissible stage was invisible on
  // a cold load. `renderToStaticMarkup` IS the first paint, so asserting the
  // markup here is exactly the check that was missing — a source-grep for the
  // guard could never see it.
  it("renders the refusal stage in the first paint, not after hydration", () => {
    const out = html([log("ok")]);
    expect(out).toContain('data-stage="refuse"');
    expect(out).toContain('data-activation-state="refuse"');
    expect(out).toContain('data-refusal-test="not-started"');
    expect(out).toContain('data-control="start-refusal-test"');
    expect(out).toContain("Now prove PassControl can say no");
    expect(out).not.toMatch(/purge/i);
  });

  it("never renders complete from the browser's own derivation", () => {
    // Completion waits on complete_onboarding(); the first paint of a proven
    // pair is "confirming", never the completion panel.
    const out = renderToStaticMarkup(
      <FirstCallActivation
        userId="u1"
        providerConfigured
        refusalTest={{ agentId: "agent-1", startedAt: "2026-08-20T10:05:00.000Z" }}
        initiallyHidden={false}
        agents={agents}
        initialLogs={[
          { ...log("blocked_scope"), id: "l2", model: "gpt-5", created_at: "2026-08-20T10:06:00.000Z" },
          log("ok"),
        ]}
        integrations={["generic"]}
        logsAvailable
      />
    );
    expect(out).toContain('data-activation-state="proven"');
    expect(out).not.toContain('data-stage="complete"');
  });

  it("says the refusal step is unavailable rather than guessing when its row cannot be read", () => {
    const out = renderToStaticMarkup(
      <FirstCallActivation
        userId="u1"
        providerConfigured
        refusalTest="unavailable"
        initiallyHidden={false}
        agents={agents}
        initialLogs={[log("ok")]}
        integrations={["generic"]}
        logsAvailable
      />
    );
    expect(out).toContain('data-refusal-test-state="unavailable"');
    expect(out).not.toContain('data-control="start-refusal-test"');
  });

  it("still hides a dismissed guide in the first paint", () => {
    const out = renderToStaticMarkup(
      <FirstCallActivation
        userId="u1"
        providerConfigured
        refusalTest={null}
        initiallyHidden
        agents={agents}
        initialLogs={[log("ok")]}
        integrations={["generic"]}
        logsAvailable
      />
    );
    expect(out).toBe("");
  });

  it("does not un-complete finished setup when a call is refused", () => {
    // `diagnose` is a stage with no step named after it. It must still hold its
    // position in the order, or steps 1 and 2 regress to grey here.
    const out = html([log("blocked_scope")]);
    expect(out).toContain('data-stage="diagnose"');
    expect(steps(out)).toEqual(["complete", "complete", "attention", "upcoming"]);
  });
});

describe("first-call completion count", () => {
  it.each<[string, number, Partial<ComponentProps<typeof FirstCallActivation>>]>([
    ["provider", 0, { providerConfigured: false }],
    ["agent", 1, { agents: [] }],
    ["call", 2, {}],
    ["diagnose", 2, { initialLogs: [log("blocked_scope")] }],
    ["refuse", 3, { initialLogs: [log("ok")] }],
    ["proven", 3, {
      refusalTest: { agentId: "agent-1", startedAt: "2026-08-20T10:05:00.000Z" },
      initialLogs: [
        { ...log("blocked_scope"), id: "l2", model: "gpt-5", created_at: "2026-08-20T10:06:00.000Z" },
        log("ok"),
      ],
    }],
  ])("counts only completed steps at %s", (stage, count, overrides) => {
    const out = html([], overrides);
    expect(out).toContain(`data-stage="${stage}"`);
    expect(out).toContain(`${count} of 4 done`);
    expect(steps(out).filter((state) => state === "complete")).toHaveLength(count);
    expect(out.indexOf(`${count} of 4 done`)).toBeLessThan(out.indexOf('<ol class="pc-first-call__steps"'));
  });

  it("hides the count with a dismissed guide or unreadable call history", () => {
    expect(html([], { initiallyHidden: true })).toBe("");
    expect(html([], { logsAvailable: false })).toBe("");
  });
});

describe("the keyless entrance", () => {
  it("puts the demo before provider import, with install, login and separate progress", () => {
    const out = html([], { providerConfigured: false, agents: [] });
    expect(out.indexOf("Run a keyless test")).toBeGreaterThan(-1);
    expect(out.indexOf("Run a keyless test")).toBeLessThan(out.indexOf("Provider key"));
    expect(out).toContain("npm install -g passcontrol");
    expect(out).toContain("<code>passcontrol login</code>");
    expect(out).toContain("Approve the device");
    expect(out).toContain("Demo call");
    expect(out).toContain("no model and no provider");
    expect(out).toContain("receipt verified");
    expect(out).toContain("Real-provider setup");
    expect(out).toContain("0 of 4 done");
    expect(out).toContain('data-activation-state="provider"');
  });
  it("reports a stored demo receipt without claiming the dashboard verified it", () => {
    const demo = { ...log("ok"), provider: "demo", model: "demo-1", receipt: "signed.receipt" };
    const out = html([demo], { providerConfigured: false });
    expect(out).toContain("Demo receipt stored");
    expect(out).toContain("0 of 4 done");
    expect(out).toContain('data-activation-state="provider"');
  });
});
