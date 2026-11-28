import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
const require = createRequire(import.meta.url);
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
it("documents request signing, directory identity, draft profile and its limits", () => {
  const guide = read("docs/public-api-v1.md");
  for (const text of ["## Web Bot Auth", "/agents/{id}/keys", "signAgentRequest", "verifyAgentRequest", 'from "passcontrol/sdk"',
    'from "passcontrol/verify"', "application/http-message-signatures-directory+json", "Signature-Agent", "@authority", "@method", "@target-uri",
    "web-bot-auth", "RFC 9421", "ETag", "grace", "passport_owned_at", "Body", "replay", "dictionary", "Core"]) expect(guide).toContain(text);
});
it("OpenAPI declares the anonymous Core directory at the instance origin", () => {
  const spec = require("yaml").parse(read("openapi.yaml"));
  const operation = spec.paths["/agents/{id}/keys"]?.get;
  expect(operation).toBeDefined();
  expect(operation.security).toEqual([]); expect(operation.servers[0].url).toBe("{gateway}");
  expect(operation.responses["200"].content["application/http-message-signatures-directory+json"]).toBeTruthy();
  for (const code of ["304", "404", "429", "503"]) expect(operation.responses[code]).toBeTruthy();
  expect(operation.responses["200"].headers.ETag).toBeTruthy();
});
