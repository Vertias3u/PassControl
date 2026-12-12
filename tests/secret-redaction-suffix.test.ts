import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { suffixStart } from "@/cli/text-suffix.mjs";

it("finds the start of a long line-ending suffix within 75 ms", () => {
  const ordinaryText = "message";
  const line = ordinaryText + "\r\n".repeat(150_000);
  const start = performance.now();
  expect(suffixStart(line, "\r\n")).toBe(ordinaryText.length);
  expect(suffixStart("message", "\r\n")).toBe(7);
  expect(suffixStart("", "\r\n")).toBe(0);
  expect(performance.now() - start).toBeLessThan(75);
});

it("uses linear suffix handling in both stream formats", () => {
  const source = readFileSync(new URL("../lib/providers/secret-redaction.ts", import.meta.url), "utf8");
  expect(source.includes(String.raw`/[\r\n]+$/`)).toBe(false);
});

it("avoids repeated end matches on request and document text", () => {
  const cases = [
    ["../sdk/verify.ts", String.raw`/\/+$/`],
    ["../cli/verify.mjs", String.raw`/\/+$/`],
    ["../lib/providers/endpoint.ts", String.raw`/\/+$/`],
    ["../cli/memory-custody.mjs", String.raw`/[ \t]+$/`],
    ["../cli/memory-custody-sidecar.mjs", String.raw`/[ \t]+$/`],
  ] as const;
  for (const [file, pattern] of cases) {
    expect(readFileSync(new URL(file, import.meta.url), "utf8").includes(pattern), file).toBe(false);
  }
});
