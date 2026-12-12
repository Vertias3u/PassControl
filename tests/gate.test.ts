import { describe, expect, it } from "vitest";
import {
  POLICY_UNREADABLE,
  evaluateGate,
  type GateInput,
  type GateStepName,
} from "@/lib/gate";
import { isBlocked, type KillState } from "@/lib/state/killswitch";

const MONDAY_MORNING = new Date("2026-07-27T10:00:00.000Z");

function allowedInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    agentId: "agent-a",
    killState: { platformKill: false, userKill: false, denylist: [] },
    suspended: false,
    scopes: [{ provider: "openai", models: ["gpt-4*"] }],
    provider: "openai",
    method: "POST",
    path: ["chat", "completions"],
    model: "gpt-4.1",
    policy: { kind: "value", value: {} },
    policyFailClosed: false,
    now: MONDAY_MORNING,
    budget: {
      ok: true,
      estimateTokens: 1_025,
      estimateMicrocents: 8_000,
      reservedTokens: 1_025,
      reservedMicrocents: 8_000,
      source: "atomic_reserve",
    },
    ...overrides,
  };
}

function statusByStep(input: GateInput): Record<GateStepName, string> {
  return Object.fromEntries(
    evaluateGate(input).steps.map((step) => [step.name, step.status])
  ) as Record<GateStepName, string>;
}

describe("shared ordered gate evaluator", () => {
  it.each([
    [
      "kill",
      allowedInput({
        killState: { platformKill: false, userKill: true, denylist: [] },
      }),
      "kill",
    ],
    ["suspend", allowedInput({ suspended: true }), "suspend"],
    ["scope", allowedInput({ scopes: [{ provider: "openai", models: ["gpt-3*"] }] }), "scope"],
    ["endpoint", allowedInput({ path: ["files"] }), "endpoint"],
    [
      "policy",
      allowedInput({
        policy: {
          kind: "value",
          value: { deny: [{ provider: "openai", models: ["gpt-4*"] }] },
        },
      }),
      "policy",
    ],
    [
      "budget",
      allowedInput({
        budget: {
          ok: false,
          reason: "tokens",
          estimateTokens: 1_025,
          estimateMicrocents: 8_000,
          source: "atomic_reserve",
        },
      }),
      "budget",
    ],
    ["fully allowed", allowedInput(), undefined],
  ])("matches the proxy verdict for %s", (_label, input, deniedBy) => {
    const result = evaluateGate(input);
    expect(result.complete).toBe(true);
    expect(result.verdict).toBe(deniedBy ? "deny" : "allow");
    expect(result.deniedBy).toBe(deniedBy);
  });

  it("short-circuits in order and marks every later step skipped", () => {
    expect(
      statusByStep(
        allowedInput({ scopes: [{ provider: "openai", models: ["gpt-3*"] }] })
      )
    ).toEqual({
      kill: "pass",
      suspend: "pass",
      scope: "fail",
      endpoint: "skipped",
      policy: "skipped",
      budget: "skipped",
    });
  });

  it("names the exact scope and policy rules that matched", () => {
    const allowed = evaluateGate(allowedInput());
    expect(allowed.steps.find((step) => step.name === "scope")?.rule).toBe(
      "scope:openai:gpt-4*"
    );

    const denied = evaluateGate(
      allowedInput({
        policy: {
          kind: "value",
          value: { deny: [{ provider: "openai", models: ["gpt-4*"] }] },
        },
      })
    );
    expect(denied.steps.find((step) => step.name === "policy")?.rule).toBe(
      "deny[0]:openai:gpt-4*"
    );
  });

  it("reuses the injected clock for deterministic policy-window traces", () => {
    const policy = {
      kind: "value" as const,
      value: { windows: [{ days: ["mon"], start: "09:00", end: "18:00", tz: "UTC" }] },
    };
    expect(evaluateGate(allowedInput({ policy })).verdict).toBe("allow");
    expect(
      evaluateGate(allowedInput({ policy, now: new Date("2026-07-27T20:00:00.000Z") }))
        .deniedBy
    ).toBe("policy");
  });

  it("represents unreadable policy explicitly under both operator postures", () => {
    const failOpen = evaluateGate(
      allowedInput({ policy: { kind: POLICY_UNREADABLE }, policyFailClosed: false })
    );
    const openStep = failOpen.steps.find((step) => step.name === "policy");
    expect(failOpen.verdict).toBe("allow");
    expect(failOpen.policy).toEqual({ outcome: "unreadable", posture: "fail_open" });
    expect(openStep).toMatchObject({ status: "pass", presentation: "warning" });
    expect(openStep?.reason).toMatch(/unreadable.*fail-open/i);

    const failClosed = evaluateGate(
      allowedInput({ policy: { kind: POLICY_UNREADABLE }, policyFailClosed: true })
    );
    const closedStep = failClosed.steps.find((step) => step.name === "policy");
    expect(failClosed.verdict).toBe("deny");
    expect(failClosed.policy).toEqual({ outcome: "unreadable", posture: "fail_closed" });
    expect(closedStep).toMatchObject({ status: "fail", presentation: "warning" });
    expect(closedStep?.reason).toMatch(/unreadable.*fail-closed/i);
  });

  it("does not claim completion before the route supplies its atomic reserve result", () => {
    const input = allowedInput();
    delete input.budget;
    const result = evaluateGate(input);
    expect(result.complete).toBe(false);
    expect(result.steps.find((step) => step.name === "budget")).toMatchObject({
      status: "skipped",
    });
  });
});

// ── Skipping scope may never let a model-bound call through ──────────────────
//
// `isModelListing` decides whether the per-model scope check is skipped, and it
// now also covers `GET /v1/models/{id}`. That breadth is safe ONLY because the
// endpoint step runs after scope in the same evaluation and always consults the
// real allowlist — so a skipped scope can co-occur with an allowed endpoint just
// for the GET forms, which carry no model. If that ordering, or the allowlist's
// GET-only rule, ever changed, this would become a scope bypass: a POST carrying
// an out-of-scope model under a `models/…` path.
describe("the model-listing scope exemption cannot become a bypass", () => {
  const outOfScope = (method: string, path: string[]): GateInput =>
    allowedInput({
      method,
      path,
      // Deliberately outside the visa's "gpt-4*" scope.
      model: "claude-haiku-4-5-20251001",
    });

  it("skips scope for the GET retrieve, and still admits it", () => {
    const gate = evaluateGate(outOfScope("GET", ["v1", "models", "claude-haiku-4-5-20251001"]));
    expect(gate.steps.find((s) => s.name === "scope")?.status).toBe("skipped");
    expect(gate.deniedBy).toBeUndefined();
  });

  it("denies a POST to the same path at the endpoint step", () => {
    // Scope is skipped here too — the endpoint allowlist is what refuses it, and
    // that is the whole load-bearing assumption.
    const gate = evaluateGate(outOfScope("POST", ["v1", "models", "claude-haiku-4-5-20251001"]));
    expect(gate.deniedBy).toBe("endpoint");
  });

  it("denies every non-GET method under a models path", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const gate = evaluateGate(outOfScope(method, ["v1", "models", "anything"]));
      expect(gate.deniedBy, `${method} must not pass`).toBe("endpoint");
    }
  });

  it("still enforces scope on a real chat call", () => {
    // The exemption must not have leaked to the model-bound path.
    const gate = evaluateGate(outOfScope("POST", ["v1", "chat", "completions"]));
    expect(gate.deniedBy).toBe("scope");
  });

  it("does not exempt a deeper path under models", () => {
    // Exactly one extra segment is a retrieve; anything deeper is not, so the
    // scope check still applies and refuses first. Denied earlier, not later —
    // what matters is that the exemption did not extend to it.
    const gate = evaluateGate(outOfScope("GET", ["v1", "models", "a", "b"]));
    expect(gate.steps.find((s) => s.name === "scope")?.status).not.toBe("skipped");
    expect(gate.deniedBy).toBe("scope");
  });
});

describe("the output ceiling in the policy step (K2)", () => {
  const ceiling = { kind: "value" as const, value: { max_output_tokens: 500 } };

  it("refuses a request over the ceiling with 403 and carries the ceiling on the step", () => {
    const result = evaluateGate(
      allowedInput({ policy: ceiling, requestedOutput: { kind: "stated", tokens: 501 } })
    );
    expect(result.deniedBy).toBe("policy");
    const step = result.steps.find((s) => s.name === "policy");
    expect(step).toMatchObject({ status: "fail", rule: "max_output_tokens:exceeded", httpStatus: 403, limit: 500 });
    expect(result.policyRateLimitRequired).toBeNull();
  });

  it("admits a request under the ceiling", () => {
    expect(
      evaluateGate(allowedInput({ policy: ceiling, requestedOutput: { kind: "stated", tokens: 500 } })).verdict
    ).toBe("allow");
  });

  it("refuses when the caller supplied no request facts at all", () => {
    expect(evaluateGate(allowedInput({ policy: ceiling })).steps.find((s) => s.name === "policy")?.rule).toBe(
      "max_output_tokens:missing"
    );
  });

  it("exempts a model listing, which runs no inference", () => {
    const listing = evaluateGate(allowedInput({ policy: ceiling, method: "GET", path: ["models"], model: "" }));
    expect(listing.deniedBy).toBeUndefined();
  });
});

describe("kill step parity with isBlocked", () => {
  it("denies a revoked pass with rule kill:pass_revoked and status 403", () => {
    const result = evaluateGate(
      allowedInput({
        killState: { platformKill: false, userKill: false, denylist: [], passRevoked: true },
      })
    );
    expect(result.verdict).toBe("deny");
    expect(result.deniedBy).toBe("kill");
    expect(result.steps.find((s) => s.name === "kill")).toMatchObject({
      status: "fail",
      rule: "kill:pass_revoked",
      httpStatus: 403,
    });
  });

  it("rejects every KillState that isBlocked rejects, and allows every state it allows", () => {
    const agentId = "agent-a";
    const states: KillState[] = [];
    for (const platformKill of [false, true]) {
      for (const userKill of [false, true]) {
        for (const passRevoked of [undefined, false, true]) {
          for (const denylist of [[], ["other-agent"], [agentId]]) {
            states.push({
              platformKill,
              userKill,
              denylist,
              ...(passRevoked === undefined ? {} : { passRevoked }),
            });
          }
        }
      }
    }
    for (const killState of states) {
      const result = evaluateGate(allowedInput({ agentId, killState }));
      const blocked = isBlocked(killState, agentId);
      expect(result.deniedBy === "kill", JSON.stringify(killState)).toBe(blocked);
      if (blocked) {
        expect(result.steps.find((s) => s.name === "kill")?.httpStatus).toBe(403);
      }
    }
  });
});
