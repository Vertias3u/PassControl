import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AgentSectionNav,
  resolveGroupForHash,
  type AgentNavGroup,
} from "@/components/dashboard/AgentSectionNav";

const GROUPS: AgentNavGroup[] = [
  {
    id: "hold",
    label: "Hold",
    links: [
      { href: "#agent-operate", label: "Status" },
      { href: "#agent-access", label: "Scopes" },
      { href: "#agent-policy-lab", label: "Policy lab" },
    ],
  },
  {
    id: "watch",
    label: "Watch",
    links: [
      { href: "#agent-activity", label: "Activity" },
      { href: "#agent-workers", label: "Workers" },
      { href: "#agent-trace", label: "Trace" },
    ],
  },
  {
    id: "prove",
    label: "Prove",
    links: [
      { href: "#agent-identity", label: "Identity" },
      { href: "#agent-public", label: "Listing" },
    ],
  },
];

const PANELS = {
  hold: <div id="agent-access">Hold content</div>,
  watch: <div id="agent-workers">Watch content</div>,
  prove: <div id="agent-identity">Prove content</div>,
};

function panelTags(html: string): Array<{ id: string; hidden: boolean }> {
  const matches = [...html.matchAll(/<div[^>]*data-agent-tab-panel="([^"]+)"[^>]*>/g)];
  return matches.map((m) => ({
    id: m[1]!,
    hidden: /\shidden(?:=""|(?=\s|>))/.test(m[0]),
  }));
}

describe("AgentSectionNav real tabs", () => {
  it("shows only one group (Hold) from the first server-rendered paint, keeping inactive panels in the DOM with hidden", () => {
    const html = renderToStaticMarkup(
      <AgentSectionNav groups={GROUPS} panels={PANELS} />
    );
    const panels = panelTags(html);
    expect(panels).toEqual([
      { id: "hold", hidden: false },
      { id: "watch", hidden: true },
      { id: "prove", hidden: true },
    ]);
    // Every panel stays mounted so in-page anchors remain in the DOM.
    expect(html).toContain('id="agent-access"');
    expect(html).toContain('id="agent-workers"');
    expect(html).toContain('id="agent-identity"');
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*>[\s\S]*?Hold/);
  });

  it("includes a noscript fallback style so all groups remain visible when JavaScript is off", () => {
    const html = renderToStaticMarkup(<AgentSectionNav groups={GROUPS} panels={PANELS} />);
    expect(html).toContain("<noscript>");
    expect(html).toContain(".pc-agent-tab-panel[hidden]{display:block!important}");
  });

  it("resolves a hash owned by Watch to Watch and shows only Watch when selected", () => {
    const owner = resolveGroupForHash(GROUPS, "#agent-workers");
    expect(owner).toBe("watch");
    expect(resolveGroupForHash(GROUPS, "#watch")).toBe("watch");
    expect(resolveGroupForHash(GROUPS, "#agent-identity")).toBe("prove");
    expect(resolveGroupForHash(GROUPS, "#agent-public")).toBe("prove");
    expect(resolveGroupForHash(GROUPS, "#agent-policy-lab")).toBe("hold");
    // Fallback DOM owner lookup covers anchors inside panels not listed in navGroups.
    expect(resolveGroupForHash(GROUPS, "#agent-lifecycle", (id) => (id === "agent-lifecycle" ? "prove" : null))).toBe("prove");

    const html = renderToStaticMarkup(
      <AgentSectionNav groups={GROUPS} panels={PANELS} initialGroup={owner!} />
    );
    expect(panelTags(html)).toEqual([
      { id: "hold", hidden: true },
      { id: "watch", hidden: false },
      { id: "prove", hidden: true },
    ]);
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*>[\s\S]*?Watch/);
    expect(html).toContain('href="#agent-workers"');
    expect(html).not.toContain('href="#agent-access"');
  });
});
