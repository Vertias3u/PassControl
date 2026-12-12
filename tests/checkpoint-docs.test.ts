import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("documents all three anonymous checkpoint operations and the exact proof shape", () => {
  const spec = parse(readFileSync("openapi.yaml", "utf8"));
  for (const [path, name] of [
    ["/api/public/v1/checkpoints", "listCheckpoints"],
    ["/api/public/v1/checkpoints/{seq}", "getCheckpoint"],
    ["/api/public/v1/receipts/{id}/inclusion", "getReceiptInclusion"],
  ] as const) {
    const operation = spec.paths[path]?.get;
    expect(operation).toMatchObject({ operationId: name, security: [], servers: [{ url: "{gateway}" }] });
    for (const status of [200, 400, 429, 503]) expect(operation.responses[status]).toBeDefined();
  }
  expect(spec.components.schemas.ReceiptCheckpointInclusion).toMatchObject({
    additionalProperties: false, required: ["seq", "leaf_index", "tree_size", "proof"],
    properties: { proof: { items: { pattern: "^[0-9a-f]{64}$" } } },
  });
});
