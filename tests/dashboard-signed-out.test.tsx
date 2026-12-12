import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/supabase/server", () => ({
  userClient: async () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }),
}));

it("gives a signed-out dashboard visitor a sign-in link", async () => {
  const { default: ControlTowerPage } = await import("@/app/dashboard/page");
  const html = renderToStaticMarkup(await ControlTowerPage());
  expect(html).toContain("Sign in to access your Agent Control Tower.");
  expect(html).toMatch(/<a\b[^>]*href="\/login"[^>]*>Sign in<\/a>/);
});
