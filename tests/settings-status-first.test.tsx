import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  mfa: { enrolled: false, recoveryRemaining: null as number | null },
  apiKeys: [] as Record<string, unknown>[],
  credentials: [] as Record<string, unknown>[],
  lastExportAt: null as string | null,
  keyCustody: { state: "ready" as const, expectation: null as string | null },
  alertDestination: null as { destination: string; hint: string; events: string[] } | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
  useRouter: () => ({ refresh: () => {} }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("@/lib/mfa", () => ({ needsMfaStepUp: async () => false }));
vi.mock("@/app/dashboard/mfa-actions", () => ({
  getMfaStatus: async () => state.mfa,
  enrollMfa: async () => ({}),
  verifyMfaEnrollment: async () => ({}),
  unenrollMfa: async () => ({}),
  regenerateRecoveryCodes: async () => ({}),
}));
vi.mock("@/lib/key-custody-expectation", () => ({
  readKeyCustodyExpectation: async () => state.keyCustody,
}));
vi.mock("@/lib/operator-allowlist", () => ({
  operatorEmails: () => new Set<string>(),
}));
vi.mock("@/lib/providers/endpoint", () => ({
  endpointPolicy: () => ({ kind: "off" }),
}));
vi.mock("@/lib/motion-preference", () => ({
  motionTurnedOff: async () => false,
}));
vi.mock("@/lib/supabase", () => ({
  serviceClient: () => ({}),
}));
vi.mock("@/lib/supabase/server", () => ({
  userClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: "user-1", email: "owner@example.com" } } }),
    },
    from: (table: string) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        not: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => {
          if (table === "admin_audit") {
            return { data: state.lastExportAt ? { created_at: state.lastExportAt } : null, error: null };
          }
          if (table === "workspace_alerts") {
            return { data: state.alertDestination, error: null };
          }
          return { data: null, error: null };
        },
        then: (resolve: (value: unknown) => unknown) => {
          if (table === "api_keys") return resolve({ data: state.apiKeys, error: null });
          if (table === "provider_credentials") return resolve({ data: state.credentials, error: null });
          return resolve({ data: [], error: null });
        },
      };
      return chain;
    },
  }),
}));

vi.mock("@/components/dashboard/DashboardShell", () => ({
  DashboardShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/HashLanding", () => ({ HashLanding: () => null }));
vi.mock("@/components/dashboard/DashboardTime", () => ({
  useDashboardTime: () => ({ format: (value: string) => value }),
  DashboardTimestamp: ({ value }: { value: string }) => <time>{value}</time>,
}));
vi.mock("@/components/dashboard/LocalModels", () => ({
  useLocalModelsEnabled: () => false,
}));
vi.mock("@/app/dashboard/actions-client", () => ({
  addProviderKey: vi.fn(),
  deleteProviderKey: vi.fn(),
  rotateProviderKey: vi.fn(),
  setActiveProviderKey: vi.fn(),
  setProviderEndpoint: vi.fn(),
  connectOllama: vi.fn(),
  listLocalModelsForAgents: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
}));
vi.mock("@/app/dashboard/service-actions", () => ({ addServiceToken: vi.fn() }));
vi.mock("@/app/dashboard/settings/account-actions", () => ({ deleteAccount: vi.fn() }));
vi.mock("@/app/dashboard/settings/alert-actions", () => ({
  removeAlertDestination: vi.fn(),
  saveAlertSettings: vi.fn(),
  sendTestAlert: vi.fn(),
}));
vi.mock("@/app/dashboard/settings/key-custody-actions", () => ({ setKeyCustodyExpectation: vi.fn() }));


const { default: SettingsPage } = await import("@/app/dashboard/settings/page");

function sectionSlice(html: string, id: string): string {
  const start = html.indexOf(`<section id="${id}"`);
  expect(start, `section #${id} missing`).toBeGreaterThan(-1);
  const tagRe = /<\/?section\b/g;
  tagRe.lastIndex = start;
  let depth = 0;
  for (let match = tagRe.exec(html); match; match = tagRe.exec(html)) {
    depth += match[0] === "</section" ? -1 : 1;
    if (depth === 0) return html.slice(start, match.index + "</section>".length);
  }
  throw new Error(`unterminated section #${id}`);
}

function closedDetailsSlice(sectionHtml: string, marker: string): string {
  const start = sectionHtml.indexOf(marker);
  expect(start, `disclosure ${marker} missing`).toBeGreaterThan(-1);
  const openTagStart = sectionHtml.lastIndexOf("<details", start);
  const openTagEnd = sectionHtml.indexOf(">", openTagStart);
  const openTag = sectionHtml.slice(openTagStart, openTagEnd + 1);
  expect(openTag, `disclosure ${marker} must be closed by default`).not.toMatch(/\bopen\b/);

  const tagRe = /<\/?details\b/g;
  tagRe.lastIndex = openTagStart;
  let depth = 0;
  for (let match = tagRe.exec(sectionHtml); match; match = tagRe.exec(sectionHtml)) {
    depth += match[0] === "</details" ? -1 : 1;
    if (depth === 0) return sectionHtml.slice(openTagStart, match.index + "</details>".length);
  }
  throw new Error(`unterminated disclosure ${marker}`);
}

function assertStatusBeforeHelp(
  html: string,
  row: { id: string; statusText: string; actionText: string; explanationNeedle: string }
) {
  const section = sectionSlice(html, row.id);
  const statusIdx = section.indexOf(row.statusText);
  const actionIdx = section.indexOf(row.actionText);
  const explanationIdx = section.indexOf(row.explanationNeedle);

  expect(statusIdx, `${row.id}: status "${row.statusText}" missing`).toBeGreaterThan(-1);
  expect(actionIdx, `${row.id}: action "${row.actionText}" missing`).toBeGreaterThan(-1);
  expect(explanationIdx, `${row.id}: explanation "${row.explanationNeedle}" missing`).toBeGreaterThan(-1);
  expect(statusIdx, `${row.id}: status must precede explanation`).toBeLessThan(explanationIdx);

  // Status line and action live together in the first closed disclosure's summary.
  const firstSummaryStart = section.indexOf("<summary");
  const firstSummaryEnd = section.indexOf("</summary>", firstSummaryStart);
  const firstSummary = section.slice(firstSummaryStart, firstSummaryEnd);
  expect(firstSummary).toContain('class="pc-disclosure__summary pc-empty-feature-row"');
  expect(firstSummary).toContain('class="pc-settings-status"');
  expect(firstSummary).toContain('class="pc-disclosure__change"');
  expect(firstSummary).toContain(row.statusText);
  expect(firstSummary).toContain(row.actionText);
  expect(firstSummary).not.toContain(row.explanationNeedle);

  // Explanation lives inside a closed "How it works" disclosure.
  const helpDetails = closedDetailsSlice(section, 'data-settings-help=""');
  expect(helpDetails).toContain("How it works");
  expect(helpDetails).toContain(row.explanationNeedle);
}

beforeEach(() => {
  state.mfa = { enrolled: false, recoveryRemaining: null };
  state.apiKeys = [];
  state.credentials = [];
  state.lastExportAt = null;
  state.keyCustody = { state: "ready", expectation: null };
  state.alertDestination = null;
});

describe("Settings status-first layout", () => {
  it("puts the status line before the closed How it works fold on every row when unconfigured", async () => {
    const html = renderToStaticMarkup(await SettingsPage());

    const rows = [
      {
        id: "account-security",
        statusText: "Two-factor authentication is off",
        actionText: "Set up",
        explanationNeedle: "Optional, and a no-op until you enrol",
      },
      {
        id: "recovery",
        statusText: "No configuration export taken yet",
        actionText: "Export and details",
        explanationNeedle: "What PassControl can restore",
      },
      {
        id: "provider-credentials",
        statusText: "No provider keys yet",
        actionText: "Add a key",
        explanationNeedle: "The real vendor keys the gateway injects",
      },
      {
        id: "services",
        statusText: "No service tokens yet",
        actionText: "Add a token",
        explanationNeedle: "Tokens for APIs other than model providers",
      },
      {
        id: "control-api-keys",
        statusText: "No control API keys yet",
        actionText: "Create a key",
        explanationNeedle: "Developer keys for the control-plane API",
      },
      {
        id: "key-custody",
        statusText: "No expectation stated",
        actionText: "Set expectation",
        explanationNeedle: "Where you expect agents to keep their passport private keys",
      },
      {
        id: "alerts",
        statusText: "No alert destination set",
        actionText: "Set up alerts",
        explanationNeedle: "Messages in your own Slack, Discord or Telegram chat",
      },
      {
        id: "account-data",
        statusText: "Export your data or permanently delete this account",
        actionText: "Manage",
        explanationNeedle: "Take a portable copy of your account data",
      },
    ];

    for (const row of rows) {
      assertStatusBeforeHelp(html, row);
    }

    // Amber warning signal on two-factor off.
    const mfaSection = sectionSlice(html, "account-security");
    expect(mfaSection).toContain('data-signal="warning"');

    // Alerts uses Base UI Switch for on/off event toggles, keeping form names.
    const alertsSection = sectionSlice(html, "alerts");
    expect(alertsSection).toContain('role="switch"');
    expect(alertsSection).toContain('name="refused"');
    expect(alertsSection).toContain('name="budget"');
    expect(alertsSection).toContain('name="security"');
  });

  it("keeps status before explanation on configured profile, two-factor and owner rows", async () => {
    state.mfa = { enrolled: true, recoveryRemaining: 8 };

    const html = renderToStaticMarkup(await SettingsPage());

    assertStatusBeforeHelp(html, {
      id: "account-security",
      statusText: "Two-factor authentication is on · 8 recovery codes remaining",
      actionText: "Change",
      explanationNeedle: "Optional, and a no-op until you enrol",
    });
  });
});
