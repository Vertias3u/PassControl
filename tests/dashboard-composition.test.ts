// The Control Tower is a surface you WATCH. Setup panels that live on it push
// the fleet table below the fold and cost serial round trips on every load, so
// where each section lives is a decision worth pinning.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const dashboard = read("app/dashboard/page.tsx");
const settings = read("app/dashboard/settings/page.tsx");
const shell = read("components/dashboard/DashboardShell.tsx");
const middleware = read("middleware.ts");
const firstCall = read("components/dashboard/FirstCallActivation.tsx");

describe("settings is behind the same gates as the Control Tower", () => {
  it("is not a public path", () => {
    // The single most expensive mistake available here: this page renders the
    // provider-key manager. PUBLIC_PATHS matches on prefix, so `/dashboard`
    // appearing in it would expose every dashboard route.
    const list = middleware.slice(middleware.indexOf("const PUBLIC_PATHS"));
    const line = list.slice(0, list.indexOf("]"));
    expect(line).not.toMatch(/["']\/dashboard/);
  });

  it("redirects an anonymous visitor and enforces the MFA step-up", () => {
    expect(settings).toMatch(/if \(!user\) redirect\("\/login"\)/);
    expect(settings).toMatch(/needsMfaStepUp\(db\)\) redirect\("\/login\/verify"\)/);
  });
});

describe("setup panels left the Control Tower", () => {
  it.each(["MfaManager", "ProviderKeysManager", "ApiKeysManager"])(
    "%s renders on settings, not on the dashboard",
    (component) => {
      expect(settings).toContain(`<${component}`);
      expect(dashboard).not.toContain(`<${component}`);
    }
  );

  it("drops the two serial round trips those panels needed", () => {
    // They were awaited one after another AFTER the main Promise.all — pure
    // TTFB on every Control Tower load, for panels nobody was looking at.
    expect(dashboard).not.toMatch(/getMfaStatus\(\)/);
    expect(dashboard).not.toMatch(/from\("api_keys"\)/);
  });

  it("still gates the dashboard itself on MFA", () => {
    // Only the enrolment PANEL moved. The step-up gate is the security control
    // and must stay exactly where it was.
    expect(dashboard).toMatch(/needsMfaStepUp\(db\)\) redirect\("\/login\/verify"\)/);
  });

  it("leaves a way to reach what moved", () => {
    expect(dashboard).toMatch(/<DashboardShell/);
    expect(shell).toMatch(/href: "\/dashboard\/settings"/);
  });
});

describe("the first-call guide reuses the first-run provider read", () => {
  it("threads provider readiness into the activation state without a new query", () => {
    expect(dashboard).toContain("<FirstCallActivation");
    expect(dashboard).toMatch(/providerConfigured=\{!needsFirstKey\}/);
    // LLM provider keys only (0074): a workspace holding just a GitHub token has
    // not stored a provider key. A failed read still counts as "set up".
    expect(dashboard).toMatch(/const storedLlmProviders = llmCredentialProviders\(providerKeys\.data \?\? \[\]\)/);
    expect(dashboard).toMatch(/const needsFirstKey = !providerKeys\.error && storedLlmProviders\.length === 0/);
  });

  it("reads only bounded provider labels and treats a failed count as set up", () => {
    // The first agent form needs the provider family but never a Vault id or
    // secret. Showing setup because a COUNT errored is still the more annoying
    // way to be wrong.
    // Bounded, but not at 6: the connect form reads this list as evidence that a
    // provider has NO key, and six rows of one provider must not hide another.
    expect(dashboard).toMatch(/from\("provider_credentials"\)[\s\S]{0,160}select\("provider"[\s\S]{0,80}limit\(200\)/);
    expect(dashboard).not.toMatch(/from\("provider_credentials"\)[\s\S]{0,120}vault_secret_id/);
    expect(dashboard).toMatch(/needsFirstKey = !providerKeys\.error &&/);
  });

  it("joins the count into the existing Promise.all rather than awaiting after it", () => {
    const all = dashboard.slice(dashboard.indexOf("await Promise.all(["));
    expect(all.slice(0, all.indexOf("]);"))).toMatch(/provider_credentials/);
  });

  it("resolves durable dismissal/completion on the server and stores completion from reality", () => {
    expect(dashboard).toContain('from("onboarding_state")');
    expect(dashboard).toContain('select("dismissed_at, completed_at")');
    expect(dashboard).toContain("onboardingStateHidden(onboardingState)");
    // The dismissal guard, now sharing its line with the unavailable-log guard
    // (T4-06). Matched loosely on purpose: what this test cares about is that
    // `hidden` still ends the render server-resolved, not the exact condition
    // beside it — pinning the literal made an unrelated honest fix look broken.
    expect(firstCall).toMatch(/if \([^)]*\bhidden\b[^)]*\) return null;/);
    expect(firstCall).toContain('.rpc("complete_onboarding")');
    expect(firstCall).toContain('.rpc("dismiss_onboarding")');
    expect(firstCall).not.toMatch(/localStorage\s*\.\s*(get|set|remove)Item|document\.cookie/);
    expect(dashboard).not.toMatch(/cookies\(\)|FIRST_CALL_DISMISSED_COOKIE/);
  });


  it("reads the refusal test on its own and no longer derives step 4 from audit rows", () => {
    // 0072: the last step is a same-worker scope refusal after a started test,
    // not a stop-control audit row. Its two columns are read in their own query
    // so an unmigrated database cannot fail the dismissed/completed read.
    expect(dashboard).not.toMatch(/latestControlExerciseAt|controlExerciseAt/);
    expect(dashboard).toContain('select("refusal_test_agent_id, refusal_test_started_at")');
    expect(dashboard).toContain('select("dismissed_at, completed_at")');
    expect(dashboard).toContain("refusalTest={refusalTest}");
    expect(dashboard.match(/from\("admin_audit"\)/g) ?? []).toHaveLength(1);
  });

  it("ends the guide on a deliberate refusal, not on one admitted call", () => {
    expect(firstCall).toContain('"Prove a refusal"');
    expect(firstCall).toContain('data-activation-state="refuse"');
    expect(firstCall).toContain('data-control="start-refusal-test"');
    // Trust boundary 3 in copy: tenant kill is reversible and independent of
    // per-agent suspension, and it purges nothing. The bar next to it said
    // otherwise until this step was written; neither may say it again.
    expect(firstCall).not.toMatch(/purge/i);
    const bar = read("components/GlobalKillSwitchBar.tsx");
    expect(bar).not.toMatch(/purges cached/i);
    // The bar and its own confirm dialog described the same action two different
    // ways: the dialog claimed it suspends every agent, which is the per-agent
    // control this switch deliberately leaves alone. Neither surface may claim it.
    expect(bar).not.toMatch(/immediately suspends/i);
  });
});

describe("what the Control Tower is left showing", () => {
  // 2.0 order (owner, 2026-11-22: home answers "does anything need me"): the stop,
  // then what needs you, then the agents; live calls, spend and history fold away.
  it("puts the stop and what needs you first, then the agents, then the folded detail", () => {
    const at = (needle: string) => dashboard.indexOf(needle);
    expect(at("<GlobalKillSwitchBar")).toBeLessThan(at("<FleetAttentionQueue"));
    expect(at("<FleetAttentionQueue")).toBeLessThan(at("<FirstCallActivation"));
    expect(at("<FirstCallActivation")).toBeLessThan(at("<FleetOverviewCards"));
    expect(at("<FleetOverviewCards")).toBeLessThan(at("<AgentFleetTable"));
    expect(at("<AgentFleetTable")).toBeLessThan(at("<DeparturesBoard"));
    expect(at("<DeparturesBoard")).toBeLessThan(at("<SpendChart"));
    expect(at("<SpendChart")).toBeLessThan(at("<ActivityWorkspace"));
    // The detail sections fold; the stop never does.
    expect(dashboard).toMatch(/<details id="activity"/);
    expect(dashboard).toMatch(/<details id="spend"/);
    expect(dashboard.slice(0, at("<GlobalKillSwitchBar"))).not.toMatch(/<details[\s>]/);
    expect(at("<ActivityWorkspace")).toBeLessThan(at("<OperationsPanel"));
    expect(read("components/FleetOverviewCards.tsx")).toContain("pc-overview-status-rail");
  });

  // Owner, 2026-11-23: the home page was crowded, and its title said "Nothing
  // needs you" over a queue titled "What needs attention" full of idle agents.
  // Housekeeping stays in the agents table; home shows only real alerts.
  it("keeps housekeeping off the home page: queue, title and card count the same alerts", () => {
    expect(dashboard).toMatch(/const urgentAttention = attentionQueue\.filter\(\(item\) => attentionItemTone\(item\) !== "neutral"\)/);
    expect(dashboard).toContain("<FleetAttentionQueue items={urgentAttention} />");
    expect(dashboard).toContain("summariseFleetAttention(urgentAttention)");
    expect(dashboard).toContain("attention: urgentAttention,");
  });

  it("keeps exactly one agent_logs query — the board and the audit log share it", () => {
    // Pinned when the departures board shipped; restructuring the page is
    // exactly when a second query gets added by accident.
    expect(dashboard.match(/from\("agent_logs"\)/g) ?? []).toHaveLength(1);
  });
});
