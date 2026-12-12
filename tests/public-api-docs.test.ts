import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { ALGS, ROOT_ALG, SIZE_BUDGETS, INSTANCE_ALG } from "../cli/pq-core.mjs";
import { AGENT_COLS } from "../lib/control/columns";
import { validateAgentUpdate } from "../lib/validate";
import { MAX_FALLBACKS, MAX_FALLBACK_MODEL_LEN } from "../lib/providers/fallbacks";
const require = createRequire(import.meta.url);
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const spec = require("yaml").parse(read("openapi.yaml"));
const schemas = spec.components.schemas;
const operation = (id: string): any => Object.values(spec.paths).flatMap((p: any) => Object.values(p)).find((op: any) => op.operationId === id);
it("C1: public guide states proof limits and provides curl, exact Node import and Python JWT verification", () => {
  const doc = read("docs/public-api-v1.md");
  for (const phrase of ["curl", 'from "passcontrol/verify"', "jwt.decode(", 'algorithms=["ML-DSA-44"]', "audience=", "issuer=", "not permission", "300", "Accepts PassControl passports", "unpublished", "https://passcontrol.vertias.eu", "revocation", "offline", "no uptime guarantee"]) expect(doc).toContain(phrase);
  const python = doc.split("```python\n").find(block => block.split("```")[0]?.includes("jwt.decode("))?.split("```")[0];
  expect(python).toContain('key.verify(signature, msg)');
  expect(python).toContain('"passcontrol-agent+jwt"');
  expect(python).toContain('"passcontrol-receipt+jwt"');
  expect(python).not.toContain('verify_signature');
});

it("documents the required creation proof, expiry input and returned expiry", () => {
  expect(schemas.AgentCreate.required).toContain("passportProof");
  const proofLength = Math.ceil(ALGS[ROOT_ALG].signatureBytes * 4 / 3);
  const props = schemas.AgentCreate.properties;
  expect(props.passportProof.oneOf[0]).toMatchObject({ type: "string", minLength: proofLength, maxLength: proofLength });
  const proof = Buffer.alloc(ALGS[ROOT_ALG].signatureBytes).toString("base64url");
  expect(proof).toMatch(new RegExp(props.passportProof.oneOf[0].pattern));
  expect(proof.slice(0, -1) + "B").not.toMatch(new RegExp(props.passportProof.oneOf[0].pattern));
  expect(props.passportPubkey.oneOf[0].pattern).toBe("^slh1\\.[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$");
  expect(props.passportPubkey.description).toMatch(/422 passport_proof_invalid/);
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

it("documents the anonymous pass revocation document and durable revoke acknowledgement", () => {
  const op = spec.paths["/agents/{id}/revocations"]?.get;
  expect(op).toMatchObject({ security: [], servers: [{ url: "{gateway}" }] });
  expect(op.responses[200].content["application/jose"]).toBeDefined();
  for (const status of [404, 429, 503]) expect(op.responses[status]).toBeDefined();
  expect(schemas.PublicRevocationClaims.allOf[1].then.required).toEqual(["passRevocations"]);
  const revoke = spec.paths["/agents/{id}/passes/revoke"].post.responses[200].content["application/json"];
  expect(revoke.schema.properties.data.properties.immediate.description).toMatch(/recorded.*15 minutes.*retry/i);
  expect(read("docs/public-api-v1.md")).toContain("/agents/{id}/revocations");
});

it("exposes the stored passport algorithm on control agent reads", () => {
  expect(AGENT_COLS.split(", ")).toContain("passport_alg");
  expect(schemas.Agent.properties.passport_alg.enum).toEqual([ROOT_ALG, "Ed25519", null]);
});

it("documents standard and emergency auth size budgets and the nullable emergency pid", () => {
  const cases = [
    ["mintWorkVisa", "challengeBody"],
    ["mintPublicAgentToken", "agentTokenBody"],
    ["exchangeDelegation", "delegatedBody"],
  ] as const;
  for (const [id, budget] of cases) {
    const limits = SIZE_BUDGETS[budget];
    expect(operation(id).description).toContain(`${limits[INSTANCE_ALG]! / 1024} KiB`);
    expect(operation(id).description).toContain(`${limits[ROOT_ALG]! / 1024} KiB under \`LATTICE_SIGNATURES=refuse\``);
  }
  expect(operation("exchangeDelegation").requestBody.content["application/json"].schema.properties.chain.items.maxLength)
    .toBe(SIZE_BUDGETS.delegationLink[INSTANCE_ALG]);
  expect(schemas.PublicAgentTokenClaims.allOf[1].properties.pid).toMatchObject({
    type: ["string", "null"], description: expect.stringMatching(/null only.*emergency/i),
  });
});

it("documents pass registration, passport mutations and the optional anchor", () => {
  const register = operation("registerAgentPass");
  expect(register.security).toEqual([]);
  expect(register.requestBody.content["application/json"].schema.required).toEqual(["certificate", "pop"]);
  for (const status of [200, 201]) {
    expect(register.responses[status].content["application/json"].schema.required).toEqual(["pid", "nbf", "exp"]);
  }
  for (const [id, fields] of [
    ["rotateAgentPassport", ["id", "passport_pubkey", "previous_valid_until", "expires_at", "max_grace_seconds"]],
    ["attachAgentPassport", ["id", "passport_pubkey"]],
  ] as const) {
    const op = operation(id);
    expect(op.security).toBeUndefined();
    expect(op.responses[200].content["application/json"].schema.properties.data.required).toEqual(fields);
  }
  expect(operation("getPqRootAnchor")).toMatchObject({ security: [], responses: { 404: expect.any(Object) } });
});
