import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { middleware } from "@/middleware";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["/u/Reader?from=profile", "/@reader?from=profile"],
])("sets the permanent redirect for %s to the configured site", async (path, target) => {
  vi.stubEnv("PASSCONTROL_ISSUER", "https://canonical.example");
  const response = await middleware(new NextRequest(`https://listener.example${path}`));
  expect(response.status).toBe(308);
  expect(response.headers.get("location")).toBe(`https://canonical.example${target}`);
});

it("uses the listener origin for a self-host redirect without an issuer", async () => {
  vi.stubEnv("PASSCONTROL_ISSUER", undefined);
  const response = await middleware(new NextRequest("https://listener.example/u/Reader"));
  expect(response.headers.get("location")).toBe("https://listener.example/@reader");
});


it("uses suffix normalization without an unanchored repeated end match", () => {
  const source = readFileSync(new URL("../middleware.ts", import.meta.url), "utf8");
  expect(source.includes(String.raw`/\/+$/`)).toBe(false);
});
