import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { coreSource } from "./support/curated-source";
import { openEnclosingDetails, type DetailsNode } from "@/lib/hash-landing";

const settingsSource = readFileSync(
  resolve(process.cwd(), "app/dashboard/settings/page.tsx"),
  "utf8"
);
const css = readFileSync(resolve(process.cwd(), "app/globals.css"), "utf8");

const variants = [
  { name: "Core", settingsSource: coreSource("app/dashboard/settings/page.tsx"), cloud: false },
];

describe.each(variants)("$name settings page 2.0 layout", ({ settingsSource, cloud }) => {
  it("lists the four groups in order in the compact top in-page nav as anchors, not tabs", () => {
    const navMatch = settingsSource.match(/<nav[^>]*className="pc-settings-nav"[^>]*>([\s\S]*?)<\/nav>/);
    expect(navMatch, "top settings nav missing").not.toBeNull();
    const nav = navMatch![1]!;
    expect(nav).not.toContain('role="tab"');

    const links = [...nav.matchAll(/<a href="(#[^"]+)">([^<]+)<\/a>/g)].map((m) => ({
      href: m[1],
      label: m[2],
    }));
    expect(links).toEqual([
      { href: "#settings-account", label: "Your account" },
      { href: "#settings-keys", label: "Keys and services" },
      { href: "#settings-alerts", label: "Alerts" },
      { href: "#settings-advanced", label: "Advanced" },
    ]);
  });

  it("renders the four groups in the required order", () => {
    const groups = [
      'id="settings-group-account"',
      'id="settings-group-keys"',
      'id="settings-group-alerts"',
      'id="settings-group-advanced"',
    ];
    const positions = groups.map((marker) => settingsSource.indexOf(marker));
    for (const [index, pos] of positions.entries()) {
      expect(pos, `${groups[index]} missing`).toBeGreaterThan(-1);
    }
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("keeps every existing section id in the DOM, in group order", () => {
    const sectionIds = [
      // 1. Your account
      ...(cloud ? ["profile"] : []),
      "account-security",
      ...(cloud ? ["ownership"] : []),
      "recovery",
      // 2. Keys and services
      "provider-credentials",
      "services",
      "control-api-keys",
      "key-custody",
      // 3. Alerts
      "alerts",
      ...(cloud ? ["standing-cascade"] : []),
      // 4. Advanced (account-data at the very end)
      ...(cloud ? ["appearance"] : []),
      "account-data",
    ];
    const positions = sectionIds.map((id) => settingsSource.indexOf(`id="${id}"`));
    for (const [index, pos] of positions.entries()) {
      expect(pos, `section id="${sectionIds[index]}" missing`).toBeGreaterThan(-1);
    }
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("folds Advanced into one closed <details> by default, containing appearance and account-data", () => {
    const advancedStart = settingsSource.indexOf('<details id="settings-advanced"');
    expect(advancedStart).toBeGreaterThan(-1);
    const openingTag = settingsSource.slice(advancedStart, settingsSource.indexOf(">", advancedStart) + 1);
    // Closed by default: no `open` attribute on <details id="settings-advanced">.
    expect(openingTag).not.toMatch(/\bopen\b/);

    // Match tag depth so nested <details> inside Advanced rows stay inside the slice.
    const tagRe = /<\/?details\b/g;
    tagRe.lastIndex = advancedStart;
    let depth = 0;
    let advancedEnd = -1;
    for (let match = tagRe.exec(settingsSource); match; match = tagRe.exec(settingsSource)) {
      if (match[0] === "</details") {
        depth -= 1;
        if (depth === 0) {
          advancedEnd = match.index;
          break;
        }
      } else {
        depth += 1;
      }
    }
    expect(advancedEnd).toBeGreaterThan(advancedStart);
    const advancedBody = settingsSource.slice(advancedStart, advancedEnd);
    if (cloud) {
      expect(advancedBody).toContain('id="appearance"');
      expect(advancedBody.indexOf('id="appearance"')).toBeLessThan(advancedBody.indexOf('id="account-data"'));
    } else {
      expect(advancedBody).not.toContain('id="appearance"');
      for (const id of ['profile','ownership','standing-cascade']) {
        expect(settingsSource).not.toContain(`id="${id}"`);
      }
    }
    expect(advancedBody).toContain('id="account-data"');
    expect(advancedBody).toContain('data-zone="danger"');
  });

  it("mounts HashLanding unconditionally and opens Advanced on deep links to #appearance or #account-data", () => {
    expect(settingsSource).toContain("<HashLanding />");
    // Must not sit inside a curate:private block so both Cloud and Core open folds on hash navigation.
    const beforeMount = settingsSource.slice(0, settingsSource.indexOf("<HashLanding />"));
    // Marker words assembled from pieces: curate-public.sh edits any line that names one.
    const MARK = ["curate", "private"].join(":");
    const privateStarts = (beforeMount.match(new RegExp(`${MARK}-start`, "g")) ?? []).length;
    const privateEnds = (beforeMount.match(new RegExp(`${MARK}-end`, "g")) ?? []).length;
    expect(privateStarts).toBe(privateEnds);

    for (const targetId of cloud ? ["appearance", "account-data"] : ["account-data"]) {
      const advancedDetails: DetailsNode = { tagName: "DETAILS", open: false, parentElement: null };
      const bodyDiv: DetailsNode = { tagName: "DIV", parentElement: advancedDetails };
      const section: DetailsNode = { tagName: "SECTION", parentElement: bodyDiv };
      const byId = new Map<string, DetailsNode>([
        ["settings-advanced", advancedDetails],
        [targetId, section],
      ]);

      const found = openEnclosingDetails(`#${targetId}`, { getElementById: (id) => byId.get(id) ?? null });
      expect(found).toBe(section);
      expect(advancedDetails.open).toBe(true);
    }
  });

  it("pins every settings row action to one fixed right-hand column at all widths without changing non-settings rows", () => {
    const summaryStart = css.indexOf(".pc-settings-content .pc-disclosure--empty > .pc-disclosure__summary {");
    expect(summaryStart).toBeGreaterThan(-1);
    const summaryRule = css.slice(summaryStart, css.indexOf("}", summaryStart));
    expect(summaryRule).toMatch(/display:\s*grid/);
    expect(summaryRule).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/);
    expect(summaryRule).toMatch(/align-items:\s*baseline/);

    const changeStart = css.indexOf(".pc-disclosure__change {");
    expect(changeStart).toBeGreaterThan(-1);
    const changeRule = css.slice(changeStart, css.indexOf("}", changeStart));
    expect(changeRule).toMatch(/justify-self:\s*end/);
    expect(changeRule).toMatch(/white-space:\s*nowrap/);

    // Non-settings empty-feature rows keep their flex-wrap layout.
    const emptyRowStart = css.indexOf(".pc-empty-feature-row {");
    expect(emptyRowStart).toBeGreaterThan(-1);
    const emptyRowRule = css.slice(emptyRowStart, css.indexOf("}", emptyRowStart));
    expect(emptyRowRule).toMatch(/display:\s*flex/);
    expect(emptyRowRule).toMatch(/flex-wrap:\s*wrap/);
  });
});
