import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { validateAgentUpdate } from "../lib/validate";
import { MAX_FALLBACKS, MAX_FALLBACK_MODEL_LEN } from "../lib/providers/fallbacks";
const require = createRequire(import.meta.url);
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const spec = require("yaml").parse(read("openapi.yaml"));
const schemas = spec.components.schemas;
const operation = (id: string): any => Object.values(spec.paths).flatMap((p: any) => Object.values(p)).find((op: any) => op.operationId === id);
it("C1: public guide states proof limits and provides curl, exact Node import and Python JWT verification", () => {
  const doc = read("docs/public-api-v1.md");
  for (const phrase of ["curl", 'from "passcontrol/verify"', "jwt.decode(", 'algorithms=["EdDSA"]', "audience=", "issuer=", "not permission", "300", "Accepts PassControl passports", "unpublished", "https://passcontrol.vertias.eu", "revocation", "offline", "no uptime guarantee"]) expect(doc).toContain(phrase);
});

it("documents the required creation proof, expiry input and returned expiry", () => {
  expect(schemas.AgentCreate.required).toContain("passportProof");
  expect(schemas.AgentCreate.properties.passportProof).toMatchObject({ type: "string", minLength: 86, maxLength: 86 });
  expect(schemas.AgentCreate.properties.expiresAt.type).toEqual(["string", "null"]);
  const created = operation("createAgent").responses[201].content["application/json"].schema.properties.data;
  expect(created.required).toEqual(expect.arrayContaining(["id", "name", "expires_at"]));
  expect(created.properties.expires_at.type).toEqual(["string", "null"]);
  expect(operation("createAgent").responses[503].description).toContain("passport_audience_unset");
});

it("matches the update validator's money and fallback bounds", () => {
  for (const name of ["AgentCreate", "AgentUpdate"]) {
    const maximum = schemas[name].properties.budget_cents.maximum;
    expect(validateAgentUpdate({ budget_cents: maximum })).toEqual({ budget_cents: maximum });
    expect(() => validateAgentUpdate({ budget_cents: maximum + 1 })).toThrow();
  }
  const fallbacks = schemas.AgentUpdate.properties.fallbacks;
  expect(fallbacks.maxItems).toBe(MAX_FALLBACKS);
  expect(fallbacks.items.properties.model.maxLength).toBe(MAX_FALLBACK_MODEL_LEN);
  expect(fallbacks.items.required).toEqual(["provider", "model"]);
  expect(validateAgentUpdate({ fallbacks: [] })).toEqual({ fallbacks: [] });
});

it("documents mandate proof tags, limiter outages, reasons and optional receipts", () => {
  const op = operation("checkPublicMandate");
  expect(op.responses[503]).toBeTruthy();
  expect(op.description).toContain('tag="passcontrol-mandate"');
  expect(op.description).not.toContain("Tags are web-bot-auth or");
  for (const reason of ["clause", "not_started", "not_found", "invalid_passport", "trial"]) {
    expect(schemas.MandateCheckAnswer.properties.reason.description).toContain(reason);
  }
  expect(schemas.MandateCheckAnswer.required).not.toContain("receipt");
  const intent = schemas.MandateSignedRequest.properties.headers.properties["PassControl-Act"];
  expect(intent.description).not.toContain("mandateIntentValue");
  expect(intent.description).toContain("id, act, optional amount and commit in that order");
  expect(Object.keys(intent).sort()).toEqual(["description", "type"]);
  for (const id of ["publicMandate", "checkPublicMandate"]) {
    expect(operation(id).responses[429].headers["Retry-After"].schema.enum).toEqual(["60"]);
  }
});

it("includes the returned kill, log, mandate-token and trace fields", () => {
  expect(operation("setKillSwitch").responses[200].content["application/json"].schema.properties.data.properties.durable.type).toBe("boolean");
  expect(spec.components.parameters.CallClass.schema.enum).toContain("service");
  for (const name of ["call_kind", "endpoint"]) expect(schemas.Log.properties[name].type).toEqual(["string", "null"]);
  expect(operation("listLogs").responses[400]).toBeTruthy();
  expect(operation("revokeOwnApiKey").responses[403]).toBeUndefined();
  const token = schemas.PublicAgentTokenClaims.allOf[1];
  expect(token.properties.mnd.required).toEqual(["id", "hash"]);
  expect(token.required).not.toContain("mnd");
  expect(operation("mintPublicAgentToken").responses[501]).toBeTruthy();
  const trace = operation("traceAgentDecision").requestBody.content["application/json"].schema;
  // The route accepts finite numbers and floors them, including fractions.
  expect(trace.properties.max_tokens).toMatchObject({ type: ["number", "null"], minimum: 1, maximum: 10_000_000 });
  expect(new RegExp(trace.properties.timestamp.pattern).test("2026-11-26T10:00:00Z")).toBe(true);
  expect(new RegExp(trace.properties.timestamp.pattern).test("2026-11-26T10:00:00+00:00")).toBe(false);
  expect(new RegExp(trace.properties.timestamp.pattern).test("")).toBe(true);
  expect(schemas.DecisionTrace.properties.break_glass.required).toEqual(["expires_at", "reason"]);
  expect(schemas.GateStep.properties.limit.type).toBe("number");
});

it("declares shared control errors only where those paths are reachable", () => {
  for (const [path, item] of Object.entries(spec.paths) as [string, any][]) {
    for (const [method, op] of Object.entries(item) as [string, any][]) {
      if (!op.operationId || op.security?.length === 0) continue;
      for (const status of [401, 429, 500]) expect(op.responses[status], `${method} ${path}: ${status}`).toBeTruthy();
      if (method !== "get") {
        for (const status of [400, 413]) expect(op.responses[status], `${method} ${path}: ${status}`).toBeTruthy();
        if (op.requestBody) expect(op.responses[415]).toBeTruthy();
      }
    }
  }
});
it("C2: OpenAPI describes anonymous public paths at the origin rather than under control/v1", () => {
  const schema = require("yaml").parse(read("openapi.yaml"));
  for (const [path, method] of [["/api/public/v1/passports/{id}", "get"], ["/api/verify/{id}", "get"], ["/.well-known/jwks.json", "get"], ["/.well-known/passport-revocations", "get"], ["/api/auth/agent-token", "post"]] as const) {
    const operation = schema.paths[path][method];
    expect(operation.security).toEqual([]);
    expect(operation.servers[0].url).toBe("{gateway}");
    expect(operation.responses["200"]).toBeTruthy();
  }
  expect(schema.components.schemas.PublicPassport.required).toEqual(expect.arrayContaining(["passportId", "displayId", "status", "issuedAt", "expiresAt", "retired", "owner"]));
});
