import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AgentPassport } from "@/components/AgentPassport";
import { buildAgentPassportView } from "@/app/dashboard/agents/[id]/passport-data";

vi.mock("@/components/ScopeEditor", () => ({ ScopeEditor: () => null }));
vi.mock("@/components/FallbackEditor", () => ({ FallbackEditor: () => null }));
vi.mock("@/components/CapabilityHistory", () => ({ CapabilityHistory: () => null }));
vi.mock("@/components/DirectAgentIdentity", () => ({ DirectAgentIdentity: () => null }));

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'");

describe("passport scope boxes", () => {
  it.each([
    { label: "many models", models: ["claude-haiku-5-5", "claude-opus-5-5", ...Array.from({ length: 100 }, (_, i) => `model-${i}`)] },
    { label: "one long model", models: ["very-long-model-name-".repeat(30)] },
    { label: "wide characters", models: ["模型".repeat(100)] },
    { label: "short models and XML characters", models: ["a&b", "small"] },
    { label: "empty models", models: [] },
  ])("budgets every text run inside its rect and retains full models: $label", ({ models }) => {
    const passport = buildAgentPassportView({
      id: "a0000000-0000-4000-8000-000000000001", name: "Scope sample",
      passport_pubkey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", status: "active",
      budget_tokens: null, budget_cents: null, spent_tokens: 0, spent_microcents: 0,
      allowed_scopes: [], created_at: "2026-10-01T00:00:00Z", last_seen_at: null,
    }, []);
    passport.visas = ["anthropic", "openai", "provider-with-a-very-long-name"].map((provider) => ({ provider, models }));
    const html = renderToStaticMarkup(<AgentPassport passport={passport} visaTtlSeconds={300} />);
    const svg = html.match(/<svg[^>]*data-passport-svg="export"[\s\S]*?<\/svg>/)![0];
    const boxes = [...svg.matchAll(/<g[^>]*>(?:<title>[\s\S]*?<\/title>)?<rect[^>]*y="626"[\s\S]*?<\/g>/g)];
    expect(boxes).toHaveLength(3);
    for (const [group] of boxes) {
      const rect = group.match(/<rect[^>]+>/)![0];
      const left = Number(rect.match(/ x="([^"]+)"/)![1]);
      const width = Number(rect.match(/ width="([^"]+)"/)![1]);
      for (const match of group.matchAll(/<text([^>]*)>([\s\S]*?)<\/text>/g)) {
        const attrs = match[1]!;
        const content = match[2]!;
        const size = Number(attrs.match(/font-size="([^"]+)"/)![1]);
        const spacing = Number(attrs.match(/letter-spacing="([^"]+)"/)?.[1] ?? 0);
        const x = Number(attrs.match(/ x="([^"]+)"/)![1]);
        const text = decode(content.replace(/<title>[\s\S]*?<\/title>/g, ""));
        const budget = Array.from(text).reduce((sum, c) => sum + size * (c.charCodeAt(0) < 128 ? 0.65 : 1) + spacing, 0);
        expect(x).toBeGreaterThanOrEqual(left + 16);
        expect(x + budget).toBeLessThanOrEqual(left + width - 16);
        // SVG also bounds the actual glyph advances if a fallback font differs.
        expect(attrs).toContain('lengthAdjust="spacingAndGlyphs"');
        const renderedWidth = Number(attrs.match(/textLength="([^"]+)"/)?.[1] ?? Infinity);
        expect(renderedWidth).toBeLessThanOrEqual(width - 32);
      }
      if (models.length) expect(decode(group)).toContain(models.join(" · "));
    }
  });
});
