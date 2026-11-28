// Sidebar order, sentence-case group labels, mobile menu parity, first-run
// narrowing, and absence of Carry (PassControl 2.0 UI, run 16).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  agents: [
    { id: "ag-1", name: "Scout", passport_pubkey: "abcd1234" },
  ] as Array<{ id: string; name: string; passport_pubkey: string | null }> | null,
  agentError: null as { message: string } | null,
  email: "owner@example.com",
  systemOperators: new Set<string>(),
  betaOperators: new Set<string>(),
  verifiedTotp: true,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) => (
    <a href={href} {...(rest as object)}>{children as never}</a>
  ),
}));
vi.mock("@/lib/motion-preference", () => ({
  motionTurnedOff: async () => false,
}));
vi.mock("@/app/actions/auth", () => ({
  signOut: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  userClient: async () => ({
    from: (table: string) => {
      const result =
        table === "agents"
          ? { data: state.agents, error: state.agentError }
          : { data: [], error: null };
      const chain: Record<string, unknown> = {};
      for (const method of ["select", "eq", "is", "gt", "order"]) {
        chain[method] = () => chain;
      }
      (chain as { then: unknown }).then = (onFulfilled: (v: unknown) => unknown) => onFulfilled(result);
      return chain;
    },
  }),
}));
vi.mock("@/lib/supabase", () => ({
  serviceClient: () => ({}),
}));
vi.mock("@/lib/profile/manage", () => ({
  readProfile: async () => ({ ok: false, data: null }),
}));
vi.mock("@/lib/mfa", () => ({
  mfaAuthorizedUser: async () => ({
    ok: true,
    user: {
      id: "user-1",
      email: state.email,
      factors: state.verifiedTotp ? [{ factor_type: "totp", status: "verified" }] : [],
    },
  }),
}));
vi.mock("@/lib/system-health/operator", () => ({
  systemOperatorEmails: () => state.systemOperators,
}));
vi.mock("@/lib/system-health/cache", () => ({
  getCachedMigrationHealth: async () => null,
}));
vi.mock("@/lib/operator-allowlist", () => ({
  operatorEmails: () => state.betaOperators,
}));
vi.mock("@/lib/providers/endpoint", () => ({
  endpointPolicy: () => ({ kind: "off" }),
}));

const { DashboardShell } = await import("@/components/dashboard/DashboardShell");

const css = readFileSync(resolve(process.cwd(), "app/globals.css"), "utf8");
const shellSource = readFileSync(resolve(process.cwd(), "components/dashboard/DashboardShell.tsx"), "utf8");

function extractNavBlock(html: string, className: string): string {
  const match = html.match(new RegExp(`<nav[^>]*class="${className}"[^>]*>([\\s\\S]*?)<\\/nav>`));
  expect(match, `missing <nav class="${className}">`).not.toBeNull();
  return match![1]!;
}

function extractLinks(navHtml: string): Array<{ href: string; label: string; active: boolean }> {
  return [...navHtml.matchAll(/<a\b([^>]*)>[\s\S]*?<span>([^<]+)<\/span><\/a>/g)].map((m) => {
    const attrs = m[1] ?? "";
    const href = attrs.match(/href="([^"]+)"/)?.[1] ?? "";
    const active = attrs.includes("is-active") && attrs.includes('aria-current="page"');
    return { href, label: m[2]!, active };
  });
}

function extractGroupLabels(navHtml: string): string[] {
  return [...navHtml.matchAll(/<p\b[^>]*class="pc-nav-group__label"[^>]*>([^<]+)<\/p>/g)].map((m) => m[1]!);
}

beforeEach(() => {
  state.agents = [{ id: "ag-1", name: "Scout", passport_pubkey: "abcd1234" }];
  state.agentError = null;
  state.email = "owner@example.com";
  state.systemOperators = new Set();
  state.betaOperators = new Set();
  state.verifiedTotp = true;
});

describe("DashboardShell sidebar order and 2.0 shell rules", () => {
  it("lists Overview, Agents, Hold, Watch, Prove, then Settings in both desktop and mobile menus, with no Carry", async () => {
    const html = renderToStaticMarkup(
      await DashboardShell({
        userId: "user-1",
        active: "approvals",
        title: "Approvals",
        children: <div>Body</div>,
      })
    );

    const desktopNav = extractNavBlock(html, "pc-sidebar__nav");
    const mobileNav = extractNavBlock(html, "pc-mobile-nav__links");

    const expectedLinks = [
      { href: "/dashboard#overview", label: "Overview", active: false },
      { href: "/dashboard#fleet", label: "Agents", active: false },
      { href: "/dashboard/approvals", label: "Approvals", active: true },
      { href: "/dashboard/services", label: "Services", active: false },
      { href: "/dashboard#activity", label: "Activity", active: false },
      { href: "/dashboard#spend", label: "Spend", active: false },
      { href: "/dashboard/graph", label: "Control graph", active: false },
      { href: "/dashboard/settings", label: "Settings", active: false },
    ];

    const expectedGroups = [
      "Hold",
      "Watch",
    ];

    expect(extractLinks(desktopNav)).toEqual(expectedLinks);
    expect(extractLinks(mobileNav)).toEqual(expectedLinks);
    expect(extractGroupLabels(desktopNav)).toEqual(expectedGroups);
    expect(extractGroupLabels(mobileNav)).toEqual(expectedGroups);

    // Carry arrives in 2.1 and must not appear in markup or source.
    expect(desktopNav).not.toContain("Carry");
    expect(mobileNav).not.toContain("Carry");
    expect(shellSource).not.toContain("Carry");

    // Non-first-run workspaces do not show the first-run hint.
    expect(desktopNav).not.toContain("pc-nav-first-run-hint");
    expect(mobileNav).not.toContain("pc-nav-first-run-hint");

    // Mobile menu control remains intact.
    expect(html).toContain('<summary aria-label="Open navigation">Menu</summary>');
  });

  it("renders group names in sentence case with one rhythm, one icon size, and an active indicator beyond colour", () => {
    const labelBlock = css.slice(css.indexOf(".pc-nav-group__label {"));
    const labelRule = labelBlock.slice(0, labelBlock.indexOf("}"));
    expect(labelRule).toMatch(/text-transform:\s*none/);
    expect(labelRule).not.toMatch(/text-transform:\s*uppercase/);
    expect(labelRule).toMatch(/letter-spacing:\s*normal/);

    const kickerBlock = css.slice(css.indexOf(".pc-kicker {"));
    const kickerRule = kickerBlock.slice(0, kickerBlock.indexOf("}"));
    expect(kickerRule).toMatch(/text-transform:\s*none/);
    expect(kickerRule).not.toMatch(/color:\s*var\(--pc-signal\)/);

    // Active nav item stays violet while everything else stays neutral, and
    // marks active state with both weight and a left bar.
    const activeBlock = css.slice(css.indexOf(".pc-nav-link.is-active {"));
    const activeRule = activeBlock.slice(0, activeBlock.indexOf("}"));
    expect(activeRule).toContain("var(--pc-signal-soft)");
    expect(activeRule).toMatch(/font-weight:\s*600/);
    expect(css).toMatch(/\.pc-nav-link\.is-active::before\s*\{[^}]*background:\s*var\(--pc-signal\)/);
    expect(css).toMatch(/\.pc-nav-link\.is-active svg\s*\{[^}]*color:\s*var\(--pc-signal\)/);

    // One icon size across all nav items and one spacing rhythm above groups.
    const navIconBlock = css.slice(css.indexOf(".pc-nav-link svg {"));
    const navIconRule = navIconBlock.slice(0, navIconBlock.indexOf("}"));
    expect(navIconRule).toMatch(/width:\s*15px/);
    expect(navIconRule).toMatch(/height:\s*15px/);
    expect(css).not.toContain(".pc-nav-link--grouped svg");

    const groupBlock = css.slice(css.indexOf(".pc-nav-group {"));
    const groupRule = groupBlock.slice(0, groupBlock.indexOf("}"));
    expect(groupRule).toMatch(/margin-top:\s*16px/);
    const footerBlock = css.slice(css.indexOf(".pc-nav-footer {"));
    const footerRule = footerBlock.slice(0, footerBlock.indexOf("}"));
    expect(footerRule).toMatch(/margin-top:\s*16px/);
  });

  it("keeps the mobile header .pc-brand link at least 24px tall (WCAG 2.5.8)", async () => {
    const html = renderToStaticMarkup(
      await DashboardShell({
        userId: "user-1",
        active: "overview",
        title: "Overview",
        children: <div>Body</div>,
      })
    );

    const mobileHeader = html.match(/<header class="pc-mobile-bar">[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(mobileHeader).toContain('class="pc-brand"');
    expect(mobileHeader).toContain('aria-label="PassControl overview"');

    const brandBlock = css.slice(css.indexOf(".pc-sidebar__brand,\n.pc-brand {"));
    const brandRule = brandBlock.slice(0, brandBlock.indexOf("}"));
    expect(brandRule).toMatch(/display:\s*inline-flex/);
    expect(brandRule).toMatch(/align-items:\s*center/);
    expect(brandRule).toMatch(/min-height:\s*24px/);
  });

  it("narrows first-run workspaces with zero agents to Overview, Agents, Hold, and Settings with a quiet hint under Hold", async () => {
    state.agents = [];
    const html = renderToStaticMarkup(
      await DashboardShell({
        userId: "user-1",
        active: "overview",
        title: "Overview",
        children: <div>Body</div>,
      })
    );

    const desktopNav = extractNavBlock(html, "pc-sidebar__nav");
    const mobileNav = extractNavBlock(html, "pc-mobile-nav__links");

    const firstRunLinks = [
      { href: "/dashboard#overview", label: "Overview", active: true },
      { href: "/dashboard#fleet", label: "Agents", active: false },
      { href: "/dashboard/approvals", label: "Approvals", active: false },
      { href: "/dashboard/services", label: "Services", active: false },
      { href: "/dashboard/settings", label: "Settings", active: false },
    ];

    expect(extractLinks(desktopNav)).toEqual(firstRunLinks);
    expect(extractLinks(mobileNav)).toEqual(firstRunLinks);
    expect(extractGroupLabels(desktopNav)).toEqual(["Hold"]);
    expect(extractGroupLabels(mobileNav)).toEqual(["Hold"]);

    const expectedHint = "Watch appears once you add your first agent.";
    expect(desktopNav).toContain(`class="pc-nav-first-run-hint">${expectedHint}</p>`);
    expect(mobileNav).toContain(`class="pc-nav-first-run-hint">${expectedHint}</p>`);
    expect(desktopNav.indexOf("Hold")).toBeLessThan(desktopNav.indexOf(expectedHint));
    expect(desktopNav.indexOf(expectedHint)).toBeLessThan(desktopNav.indexOf("Settings"));
  });

  it("keeps deep links to Watch pages active and reachable during first run", async () => {
    state.agents = [];
    const html = renderToStaticMarkup(
      await DashboardShell({
        userId: "user-1",
        active: "graph",
        title: "Control graph",
        children: <div>Body</div>,
      })
    );

    const desktopNav = extractNavBlock(html, "pc-sidebar__nav");
    const mobileNav = extractNavBlock(html, "pc-mobile-nav__links");

    expect(extractGroupLabels(desktopNav)).toEqual(["Hold", "Watch"]);
    expect(extractGroupLabels(mobileNav)).toEqual(["Hold", "Watch"]);
    expect(extractLinks(desktopNav)).toContainEqual({
      href: "/dashboard/graph",
      label: "Control graph",
      active: true,
    });
    expect(extractLinks(mobileNav)).toContainEqual({
      href: "/dashboard/graph",
      label: "Control graph",
      active: true,
    });
  });

  it("keeps the full navigation when the agents query fails (never mistakes an error for first run)", async () => {
    state.agents = null;
    state.agentError = { message: "transient read error" };
    const html = renderToStaticMarkup(
      await DashboardShell({
        userId: "user-1",
        active: "overview",
        title: "Overview",
        children: <div>Body</div>,
      })
    );

    const desktopNav = extractNavBlock(html, "pc-sidebar__nav");
    expect(extractGroupLabels(desktopNav)).toContain("Watch");
    expect(desktopNav).not.toContain("pc-nav-first-run-hint");
  });

  it("keeps the operator group at the bottom in sentence case, gated on verified MFA + allowlist", async () => {
    state.systemOperators = new Set(["owner@example.com"]);
    state.betaOperators = new Set(["owner@example.com"]);

    const html = renderToStaticMarkup(
      await DashboardShell({
        userId: "user-1",
        active: "system",
        title: "System health",
        showBetaOperator: true,
        children: <div>Body</div>,
      })
    );

    const desktopNav = extractNavBlock(html, "pc-sidebar__nav");
    const mobileNav = extractNavBlock(html, "pc-mobile-nav__links");
    const labels = extractGroupLabels(desktopNav);
    expect(labels[labels.length - 1]).toBe("Operator");
    expect(extractGroupLabels(mobileNav)).toEqual(labels);

    const links = extractLinks(desktopNav);
    expect(extractLinks(mobileNav)).toEqual(links);
    const settingsIdx = links.findIndex((item) => item.label === "Settings");
    const operatorLinks = links.slice(settingsIdx + 1);
    expect(operatorLinks).toEqual([
      { href: "/dashboard/system", label: "System health", active: true },
    ]);
  });
});
