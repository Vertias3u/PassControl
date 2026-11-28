// The OpenAPI document's provider enums drifted from lib/providers.ts once already:
// xAI shipped (package 2, step 4) and the three enums still stopped at gemini.
// Derived from the registry, so the next provider fails here instead.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { PROVIDERS, SCOPE_PROVIDERS } from "@/lib/providers";

const spec = parse(readFileSync(join(process.cwd(), "openapi.yaml"), "utf8"));
const scopeEnums = [
  spec.components.schemas.Scope.properties.provider.enum,
  spec.components.schemas.DecisionTrace.properties.provider.enum,
  spec.paths["/agents/{id}/trace"].post.requestBody.content["application/json"].schema.properties.provider.enum,
];

describe("openapi.yaml provider enums", () => {
  it("exist", () => {
    for (const values of scopeEnums) expect(values.length).toBeGreaterThan(0);
  });

  it("name exactly the providers a scope may hold", () => {
    for (const values of scopeEnums) expect([...values].sort()).toEqual([...SCOPE_PROVIDERS].sort());
  });

  it("limits fallback targets to actual upstream providers", () => {
    const values = spec.components.schemas.AgentUpdate.properties.fallbacks.items.properties.provider.enum;
    expect([...values].sort()).toEqual([...PROVIDERS].sort());
    expect(values).not.toContain("demo");
  });
});
