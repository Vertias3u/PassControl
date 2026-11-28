import { renderToString } from "react-dom/server";
import { expect, it } from "vitest";
import { DashboardCommandPalette } from "@/components/dashboard/DashboardCommandPalette";

it("keeps the shell palette's accessible ids stable when its ancestor tree changes", () => {
  // Model the shell-tree divergence recorded in the settings browser audit.
  // This is an id stability regression, not a signed-in browser hydration test.
  const server = renderToString(<div><DashboardCommandPalette /></div>);
  const clientTree = renderToString(<div><span /><DashboardCommandPalette /></div>);
  const labelledBy = (html: string) => html.match(/aria-labelledby="([^"]+)"/)![1];
  expect(labelledBy(server)).toBe(labelledBy(clientTree));
  expect(server).toContain(`id="${labelledBy(server)}"`);
  expect(clientTree).toContain(`id="${labelledBy(clientTree)}"`);
});
