import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
it("B27: a short door imports the exact package and makes its own permission decision", () => {
  const source = readFileSync(new URL("../examples/door.mjs", import.meta.url), "utf8");
  expect(source).toContain('from "passcontrol/verify"');
  expect(source).toContain("verifyAgent(");
  expect(source).toContain("Accepts PassControl passports");
  expect(source).toContain("403");
  expect(source.trim().split("\n").length).toBeLessThanOrEqual(30);
});
