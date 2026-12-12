import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error The release script is plain JavaScript.
import { checkReleaseIntegrity } from "../scripts/check-release-integrity.mjs";

describe("release integrity", () => {
  it("keeps public claims and package metadata aligned", () => {
    // Until the T0.3 root ceremony fills cli/cloud-root.json, the release check
    // fails on purpose with exactly one problem; anything else is a real failure.
    const { thumbprint } = JSON.parse(readFileSync("cli/cloud-root.json", "utf8"));
    const pending = (problem: string) => thumbprint === "" && /T0\.3/.test(problem);
    expect(checkReleaseIntegrity().filter((problem: string) => !pending(problem))).toEqual([]);
  });
});
