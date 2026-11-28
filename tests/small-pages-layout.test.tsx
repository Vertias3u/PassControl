// Layout and boundary guards for the six small dashboard pages (2.0 UI run 12):
// CLI device approval, System health, Report a problem, Report triage,
// First-call feedback, and Invite beta.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SystemHealthSnapshot } from "@/lib/system-health";

const state = vi.hoisted(() => ({
  user: { id: "user-1", email: "user@example.com" },
  systemGate: { ok: true as boolean, user: { id: "user-1", email: "ops@example.com" } } as
    | { ok: true; user: { id: string; email: string } }
    | { ok: false; reason: "forbidden" | "enrollment_required" | "not_configured" | "misconfigured"; user: { id: string; email: string } },
  systemSnapshot: null as SystemHealthSnapshot | null,
  feedbackInitial: null as { setup_rating: number; feedback: string; contact_permitted: boolean } | null,
  betaGate: { ok: true as boolean, user: { id: "user-1", email: "ops@example.com" } } as
    | { ok: true; user: { id: string; email: string } }
    | { ok: false; reason: "forbidden" | "enrollment_required" | "not_configured"; user: { id: string; email: string } },
  ownReports: [] as Array<{ id: string; kind: string; status: string; createdAt: string }>,
  triageReports: [] as Array<{
    id: string;
    userId: string;
    kind: string;
    message: string;
    status: string;
    reporter: string;
    appVersion: string | null;
    schemaHead: string | null;
    releaseCommit: string | null;
    diagnosticsAttached: boolean;
    createdAt: string;
  }>,
  betaRows: [] as Array<Record<string, unknown>>,
  betaFeedback: [] as Array<Record<string, unknown>>,
}));

vi.mock("next/navigation", () => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`redirect:${path}`);
  }),
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useActionState: (_action: unknown, initial: unknown) => [initial, () => {}, false],
  };
});

vi.mock("react-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom")>();
  return {
    ...actual,
    useFormStatus: () => ({ pending: false }),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  userClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({ data: { user: state.user } }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: state.feedbackInitial, error: null }),
        }),
      }),
    }),
  })),
}));

vi.mock("@/lib/supabase", () => ({
  serviceClient: vi.fn(() => ({})),
}));

vi.mock("@/lib/mfa", () => ({
  needsMfaStepUp: vi.fn(async () => false),
}));

vi.mock("@/lib/operator-allowlist", () => ({
  operatorEmails: () => new Set<string>(),
}));

vi.mock("@/app/dashboard/actions-client", () => ({
  approveCliDevice: vi.fn(),
  denyCliDevice: vi.fn(),
  inspectCliDevice: vi.fn(),
}));

vi.mock("@/lib/system-health/operator", () => ({
  systemOperatorGate: vi.fn(async () => state.systemGate),
}));

vi.mock("@/lib/system-health/cache", () => ({
  getCachedSystemHealthSnapshot: vi.fn(async () => state.systemSnapshot),
}));

vi.mock("@/lib/system-health", () => ({
  getSystemHealthSnapshot: vi.fn(async () => state.systemSnapshot),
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
  DashboardTimestamp: ({ value }: { value: string | null }) => <time>{value ?? "None"}</time>,
}));

const { default: CliApprovalPage } = await import("@/app/dashboard/cli/page");
const { default: SystemHealthPage } = await import("@/app/dashboard/system/page");

const cliSource = readFileSync(resolve(process.cwd(), "components/CliDeviceApproval.tsx"), "utf8");

const baseSnapshot: SystemHealthSnapshot = {
  format_version: 1,
  generated_at: "2026-11-23T12:00:00.000Z",
  overall: "attention",
  build: { version: "1.10.0", commit: "abcdef1234567890", channel: "beta" },
  migrations: {
    state: "current",
    expected_head: "0100_standing_budget_pause.sql",
    applied_head: "0100_standing_budget_pause.sql",
    missing_count: 0,
    extra_count: 0,
    action: "Migration ledger matches this build.",
  },
  protocols: {
    control_api: { minimum: 1, maximum: 1 },
    gateway_api: { minimum: 1, maximum: 1 },
    receipt: { minimum: 1, maximum: 2 },
    agent_token: { minimum: 1, maximum: 1 },
    workspace_export: { minimum: 1, maximum: 1 },
    statement: { minimum: 1, maximum: 1 },
  },
  checks: [
    { id: "build_identity", category: "application", label: "Release identity", state: "ready", summary: "Available.", action: null },
    { id: "database", category: "database", label: "Migration ledger", state: "ready", summary: "Current.", action: null },
    { id: "redis", category: "runtime", label: "Redis", state: "degraded", summary: "Unreachable.", action: "Restore Redis." },
    { id: "control_posture", category: "trust", label: "Control posture", state: "ready", summary: "Matches declared posture.", action: null },
  ],
};

beforeEach(() => {
  state.systemGate = { ok: true, user: { id: "user-1", email: "ops@example.com" } };
  state.systemSnapshot = baseSnapshot;
  state.feedbackInitial = null;
  state.betaGate = { ok: true, user: { id: "user-1", email: "ops@example.com" } };
  state.ownReports = [];
  state.triageReports = [];
  state.betaRows = [];
  state.betaFeedback = [];
});

describe("CLI device approval page 2.0 layout", () => {
  it("renders a lead line, house-style content container, and closed How it works fold", async () => {
    const html = renderToStaticMarkup(await CliApprovalPage());
    expect(html).toContain('class="pc-agent-content"');
    expect(html).toContain('data-page-lead="true"');
    expect(html).toContain('data-state="entry"');
    expect(html).toContain('id="cli-code"');
    expect(html).toContain('name="code"');
    expect(html).toMatch(/<details[^>]*data-cli-help[^>]*>/);
    expect(html).not.toMatch(/<details[^>]*data-cli-help[^>]*\bopen\b/);
  });

  it("keeps the CLI approval server actions, form fields, confirmation, and data-* attributes exact", () => {
    expect(cliSource).toContain("approveCliDevice");
    expect(cliSource).toContain("denyCliDevice");
    expect(cliSource).toContain("inspectCliDevice");
    expect(cliSource).toContain('data-state="entry"');
    expect(cliSource).toContain('data-state="confirm"');
    expect(cliSource).toContain('data-state="approved"');
    expect(cliSource).toContain('data-state="denied"');
    expect(cliSource).toContain('data-field="code"');
    expect(cliSource).toContain('data-field="clientName"');
    expect(cliSource).toContain('data-field="ip"');
    expect(cliSource).toContain('id="cli-code"');
    expect(cliSource).toContain('name="code"');
    expect(cliSource).toContain("<DeviceApprovalNotice oneCommand={stage.oneCommand} oneCommandMinutes={stage.oneCommandMinutes} />");
    // Code and requester appear before DeviceApprovalNotice and Approve.
    expect(cliSource.indexOf('data-field="code"')).toBeLessThan(cliSource.indexOf("<DeviceApprovalNotice"));
    expect(cliSource.indexOf('data-field="clientName"')).toBeLessThan(cliSource.indexOf("<DeviceApprovalNotice"));
  });
});

describe("System health page 2.0 layout", () => {
  it("leads with the overall state, renders each check row including control_posture, and folds How it works", async () => {
    const html = renderToStaticMarkup(await SystemHealthPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('class="pc-agent-content"');
    expect(html).toContain('data-page-lead="true"');
    expect(html).toContain('data-state="attention"');
    expect(html).toContain("Needs attention");
    expect(html).toContain('data-check-id="control_posture"');
    expect(html).toContain("Control posture");
    expect(html).toContain('data-check-id="redis" data-state="degraded"');
    expect(html).toMatch(/<details[^>]*data-system-help[^>]*>/);
    expect(html).not.toMatch(/<details[^>]*data-system-help[^>]*\bopen\b/);
  });

  it("stays restricted for a non-operator and reveals no diagnostic data", async () => {
    state.systemGate = { ok: false, reason: "forbidden", user: { id: "user-1", email: "user@example.com" } };
    const html = renderToStaticMarkup(await SystemHealthPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Not available to this account");
    expect(html).toContain("This account is not an operator here");
    expect(html).not.toContain("Migration ledger");
    expect(html).not.toContain("Control posture");
    expect(html).not.toContain("PASSCONTROL_SYSTEM_OPERATOR_EMAILS");
  });
});

