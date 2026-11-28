import { describe, it, expect } from "vitest";
import {
  LIMITS,
  validateAgentInput,
  validateAgentUpdate,
  validateFallbacks,
  validatePeriodBudget,
  validatePolicy,
  validateProviderKeyInput,
  validateRotateInput,
  validateScopes,
} from "../lib/validate";
import { POLICY_LIMITS, scopeAllows } from "../lib/scope";
import {
  MAX_FALLBACKS,
  MAX_FALLBACK_MODEL_LEN,
  parseFallbacks,
} from "../lib/providers/fallbacks";

// A valid base64url-encoded 32-byte key (43 chars, no padding).
// A real Ed25519 public key (seed 0x07 × 32). 32 zero bytes is a small-order point and is refused.
const VALID_PUBKEY = "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw";

describe("validateAgentInput", () => {
  it("accepts a well-formed agent", () => {
    const out = validateAgentInput({
      name: "  Bot  ",
      passportPubkey: VALID_PUBKEY,
      scopes: [{ provider: "anthropic", models: ["claude-*"] }],
    });
    expect(out.name).toBe("Bot");
    expect(out.scopes[0]!.provider).toBe("anthropic");
  });
  it("accepts OpenAI-compatible providers in scopes", () => {
    const out = validateAgentInput({
      name: "Groq Bot",
      passportPubkey: VALID_PUBKEY,
      scopes: [{ provider: "groq", models: ["llama-*"] }],
    });
    expect(out.scopes[0]!.provider).toBe("groq");
  });
  it("rejects empty name", () => {
    expect(() => validateAgentInput({ name: "", passportPubkey: VALID_PUBKEY, scopes: [] })).toThrow();
  });
  it("rejects bad pubkey", () => {
    expect(() => validateAgentInput({ name: "x", passportPubkey: "nope", scopes: [] })).toThrow();
  });
  it("rejects unknown provider", () => {
    expect(() =>
      validateAgentInput({ name: "x", passportPubkey: VALID_PUBKEY, scopes: [{ provider: "evil", models: ["*"] }] })
    ).toThrow();
  });
});

// Gemini re-review of b1, 2026-11-25 (#3): a padded key passed the length floor, but Fetch
// trims header whitespace, so the upstream received (and could echo) the short core while
// the redactor looked for the padded value.
describe("a provider key is measured as it is sent", () => {
  it.each(["abc   ", "   abc", "\tabc\n  "])("refuses %j", (key) => {
    expect(() => validateProviderKeyInput({ provider: "openai", label: "k", key })).toThrow();
    expect(() => validateRotateInput({ credentialId: "11111111-1111-4111-8111-111111111111", key })).toThrow();
  });
  it("stores a pasted key without its surrounding whitespace", () => {
    expect(validateProviderKeyInput({ provider: "openai", label: "k", key: "  sk-test-x\n" }).key).toBe("sk-test-x");
    expect(validateRotateInput({ credentialId: "11111111-1111-4111-8111-111111111111", key: "sk-test-x " }).key).toBe("sk-test-x");
  });
});

describe("validateProviderKeyInput", () => {
  it("accepts valid", () => {
    expect(validateProviderKeyInput({ provider: "openai", label: "main", key: "sk-test-x" }).provider).toBe("openai");
  });
  it("accepts OpenAI-compatible provider keys", () => {
    expect(validateProviderKeyInput({ provider: "deepseek", label: "main", key: "sk-test-x" }).provider).toBe("deepseek");
  });
  it("rejects unknown provider + empty key", () => {
    expect(() => validateProviderKeyInput({ provider: "x", label: "", key: "k" })).toThrow();
    expect(() => validateProviderKeyInput({ provider: "openai", label: "", key: "" })).toThrow();
  });
});

describe("validateRotateInput", () => {
  it("requires a UUID credential id", () => {
    expect(() => validateRotateInput({ credentialId: "not-a-uuid", key: "k" })).toThrow();
    expect(
      validateRotateInput({ credentialId: "123e4567-e89b-12d3-a456-426614174000", key: "k-rotated" }).key
    ).toBe("k-rotated");
  });
});

describe("validateFallbacks", () => {
  it("accepts an ordered list of concrete provider/model pairs", () => {
    expect(
      validateFallbacks([
        { provider: "groq", model: "llama-3.3-70b" },
        { provider: " mistral ", model: "  mistral-large-latest  " },
      ])
    ).toEqual([
      { provider: "groq", model: "llama-3.3-70b" },
      { provider: "mistral", model: "mistral-large-latest" },
    ]);
  });

  it("accepts an empty list — that is how failover is turned off", () => {
    expect(validateFallbacks([])).toEqual([]);
  });

  it("rejects an unknown provider", () => {
    expect(() => validateFallbacks([{ provider: "evil", model: "x" }])).toThrow();
  });

  it("rejects a missing or non-string model", () => {
    expect(() => validateFallbacks([{ provider: "groq" }])).toThrow();
    expect(() => validateFallbacks([{ provider: "groq", model: 7 }])).toThrow();
    expect(() => validateFallbacks([{ provider: "groq", model: "  " }])).toThrow();
  });

  it("rejects a wildcard — a fallback names a model to call, not a pattern to match", () => {
    expect(() => validateFallbacks([{ provider: "groq", model: "*" }])).toThrow();
    expect(() => validateFallbacks([{ provider: "groq", model: "llama-*" }])).toThrow();
  });

  it("rejects a list longer than the cap", () => {
    const tooMany = Array.from({ length: MAX_FALLBACKS + 1 }, () => ({
      provider: "groq",
      model: "llama-3.3-70b",
    }));
    expect(() => validateFallbacks(tooMany)).toThrow();
  });

  it("rejects a model string longer than the gateway will parse", () => {
    expect(() =>
      validateFallbacks([{ provider: "groq", model: "x".repeat(MAX_FALLBACK_MODEL_LEN + 1) }])
    ).toThrow();
  });

  it("rejects a non-array", () => {
    for (const value of [null, undefined, 42, "groq", { provider: "groq", model: "x" }]) {
      expect(() => validateFallbacks(value)).toThrow();
    }
  });

  // The property that keeps the two ends of this feature honest.
  //
  // parseFallbacks rejects the ENTIRE list on any violation, so a validator that
  // is even slightly more permissive than the parser produces the worst possible
  // outcome: the operator's save succeeds, the editor shows the list back to
  // them, and the gateway honours none of it. Silent, and indistinguishable from
  // "the provider never failed".
  it("never accepts anything the gateway's parser would throw away", () => {
    const candidates: unknown[] = [
      [{ provider: "groq", model: "llama-3.3-70b" }],
      [
        { provider: "groq", model: "llama-3.3-70b" },
        { provider: "mistral", model: "mistral-large-latest" },
        { provider: "openai", model: "gpt-4o-mini" },
      ],
      [],
      [{ provider: "groq", model: "x".repeat(MAX_FALLBACK_MODEL_LEN) }],
      [{ provider: "anthropic", model: " claude-opus-5 " }],
    ];
    for (const candidate of candidates) {
      const accepted = validateFallbacks(candidate);
      // Round-trips through jsonb unchanged: what the column holds is what the
      // gateway will act on.
      expect(parseFallbacks(JSON.parse(JSON.stringify(accepted)))).toEqual(accepted);
    }
  });
});

describe("validateScopes — a saved pattern must be one the matcher will run", () => {
  it("accepts the wildcard shapes a scope actually uses", () => {
    expect(validateScopes([{ provider: "openai", models: ["gpt-4*", "*", "o1-*-preview"] }])).toEqual(
      [{ provider: "openai", models: ["gpt-4*", "*", "o1-*-preview"] }]
    );
  });

  it("rejects a wildcard-stuffed pattern instead of saving one that never matches", () => {
    // The matcher refuses these outright — evaluating them is the stall this
    // whole change is about. A validator that accepted one would store a scope
    // row the operator can see and the gateway will never honour.
    const stuffed = `${"a*".repeat(15)}b`;
    expect(scopeAllows([{ provider: "openai", models: [stuffed] }], "openai", "aaaaab")).toBe(false);
    expect(() => validateScopes([{ provider: "openai", models: [stuffed] }])).toThrow();
  });

  it("rejects a pattern longer than the matcher will evaluate", () => {
    expect(() =>
      validateScopes([{ provider: "openai", models: ["a".repeat(LIMITS.modelPattern + 1)] }])
    ).toThrow();
  });
});

describe("validatePolicy — bounds live in the parser, not in the form", () => {
  // Every case here is reachable WITHOUT the dashboard: a server action is
  // addressable over HTTP by its id, and both policy columns are jsonb a tenant
  // can PATCH. The form's own caps (10 rules, 6 windows) bound nothing.
  it("accepts a policy an operator would actually write", () => {
    const policy = {
      deny: [{ provider: "openai", models: ["gpt-4*"] }],
      windows: [{ days: ["mon"], start: "09:00", end: "18:00", tz: "UTC" }],
      max_requests_per_hour: 100,
    };
    expect(validatePolicy(policy)).toEqual(policy);
  });

  it("rejects more deny rules than the gateway will read", () => {
    const deny = Array.from({ length: POLICY_LIMITS.denyRules + 1 }, () => ({
      provider: "openai",
      models: ["gpt-4*"],
    }));
    expect(() => validatePolicy({ deny })).toThrow();
  });

  it("rejects more patterns than the gateway will read, however they are spread", () => {
    const perRule = 5;
    const rules = Math.ceil((POLICY_LIMITS.denyPatterns + 1) / perRule);
    const deny = Array.from({ length: rules }, () => ({
      provider: "openai",
      models: Array.from({ length: perRule }, (_, i) => `m${i}*`),
    }));
    expect(deny.length).toBeLessThanOrEqual(POLICY_LIMITS.denyRules); // under the rule cap …
    expect(() => validatePolicy({ deny })).toThrow(); // … and still refused
  });

  it("rejects a single rule carrying an unbounded model list", () => {
    const models = Array.from({ length: POLICY_LIMITS.modelsPerRule + 1 }, (_, i) => `m${i}`);
    expect(() => validatePolicy({ deny: [{ provider: "openai", models }] })).toThrow();
  });

  it("rejects more windows than the gateway will read", () => {
    const windows = Array.from({ length: POLICY_LIMITS.windows + 1 }, () => ({
      days: ["mon"],
      start: "09:00",
      end: "18:00",
      tz: "UTC",
    }));
    expect(() => validatePolicy({ windows })).toThrow();
  });

  it("still treats null as a value — that is how a policy is turned off", () => {
    expect(validatePolicy(null)).toBeNull();
    expect(validatePolicy(undefined)).toBeNull();
  });
});

describe("validateAgentUpdate — fallbacks", () => {
  it("passes a valid list through to the column patch", () => {
    const patch = validateAgentUpdate({ fallbacks: [{ provider: "groq", model: "llama-3.3-70b" }] });
    expect(patch.fallbacks).toEqual([{ provider: "groq", model: "llama-3.3-70b" }]);
  });

  it("leaves the column alone when the caller does not mention it", () => {
    const patch = validateAgentUpdate({ name: "Bot" });
    expect("fallbacks" in patch).toBe(false);
  });

  // [] is a real value, not "unset": it is how an operator turns failover off.
  it("distinguishes an empty list from an absent field", () => {
    const patch = validateAgentUpdate({ fallbacks: [] });
    expect(patch.fallbacks).toEqual([]);
  });

  it("rejects a bad list rather than dropping it silently", () => {
    expect(() => validateAgentUpdate({ fallbacks: [{ provider: "evil", model: "x" }] })).toThrow();
  });
});

// ── The keyless demo provider is legal in ONE place ──────────────────────────
//
// It has to be legal in scopes: a brand-new tenant has no key in Vault, so a
// demo call is the only one its first agent can lawfully make, and `passcontrol
// login` proves itself with exactly that. It must stay illegal everywhere a
// credential or a failover target is chosen, because there is no demo key to
// store and no demo endpoint to fail over to.
//
// The asymmetry is the whole point, so it is pinned from both sides. Collapsing
// `isScopeProvider` back into `isProvider` breaks the first test; widening
// `isProvider` to include demo breaks the other three.
describe("the demo provider's one legal home", () => {
  it("is accepted in an agent's scopes, intact", () => {
    expect(validateScopes([{ provider: "demo", models: ["*"] }])).toEqual([
      { provider: "demo", models: ["*"] },
    ]);
  });

  it("is accepted alongside a real provider, in the order given", () => {
    const scopes = validateScopes([
      { provider: "demo", models: ["*"] },
      { provider: "anthropic", models: ["claude-*"] },
    ]);
    expect(scopes.map((s) => s.provider)).toEqual(["demo", "anthropic"]);
  });

  it("is refused as a provider key, because there is no demo credential", () => {
    expect(() =>
      validateProviderKeyInput({ provider: "demo", label: "demo", key: "sk-x" })
    ).toThrow("Unknown provider.");
  });

  it("is refused as a failover target, because nothing forwards there", () => {
    expect(() => validateFallbacks([{ provider: "demo", model: "demo-1" }])).toThrow(
      "Unknown provider in fallbacks."
    );
  });
});

// K1 — the periodic limit is stored, and validated, as a pair.
describe("validatePeriodBudget", () => {
  it("accepts a day or month limit in whole cents, and both null as no limit", () => {
    expect(validatePeriodBudget("day", 2500)).toEqual({ budget_period: "day", budget_period_cents: 2500 });
    expect(validatePeriodBudget("month", 0)).toEqual({ budget_period: "month", budget_period_cents: 0 });
    expect(validatePeriodBudget(null, null)).toEqual({ budget_period: null, budget_period_cents: null });
  });

  it.each([
    ["week", 100],
    ["day", null],
    [null, 100],
    ["day", -1],
    ["day", 1.5],
    ["day", "2500"],
    ["day", 2_147_483_648],
    ["DAY", 100],
  ])("refuses %s / %s", (period, cents) => {
    expect(() => validatePeriodBudget(period, cents)).toThrow(/budget_period/);
  });

  it("moves through an agent update only as a pair", () => {
    expect(validateAgentUpdate({ budget_period: "month", budget_period_cents: 900 })).toEqual({
      budget_period: "month",
      budget_period_cents: 900,
    });
    expect(validateAgentUpdate({ budget_period: null, budget_period_cents: null })).toEqual({
      budget_period: null,
      budget_period_cents: null,
    });
    expect(() => validateAgentUpdate({ budget_period_cents: 900 })).toThrow(/together/);
  });
});

// L4 (1.6.0): the soft pause line, a whole percentage of the agent's limits.
describe("validateAgentUpdate pause_percent", () => {
  it("takes a whole 1–99, or null for no pause line", () => {
    expect(validateAgentUpdate({ pause_percent: 80 })).toEqual({ pause_percent: 80 });
    expect(validateAgentUpdate({ pause_percent: 1 })).toEqual({ pause_percent: 1 });
    expect(validateAgentUpdate({ pause_percent: 99 })).toEqual({ pause_percent: 99 });
    // No line, no switch (0088): clearing the line clears the switch with it.
    expect(validateAgentUpdate({ pause_percent: null })).toEqual({
      pause_percent: null,
      pause_action: "pause",
      pause_switch_provider: null,
      pause_switch_model: null,
    });
  });

  it.each([0, 100, 80.5, -5, "80", Number.NaN])("refuses %s", (value) => {
    expect(() => validateAgentUpdate({ pause_percent: value })).toThrow(/pause_percent/);
  });
});

// L7 (1.6.0, 0088): what happens at the pause line. `pause_switch: null` is a
// value (pause, as before); an object switches to that model.
describe("validateAgentUpdate pause_switch", () => {
  it("writes the three columns as one change", () => {
    expect(validateAgentUpdate({ pause_switch: { provider: "anthropic", model: "claude-haiku-4-5" } })).toEqual({
      pause_action: "switch",
      pause_switch_provider: "anthropic",
      pause_switch_model: "claude-haiku-4-5",
    });
    expect(validateAgentUpdate({ pause_switch: null })).toEqual({
      pause_action: "pause",
      pause_switch_provider: null,
      pause_switch_model: null,
    });
  });

  it("refuses an unknown provider, a missing or unusable model, and a pattern", () => {
    for (const bad of [
      { provider: "evil", model: "x" },
      { provider: "anthropic", model: "" },
      { provider: "anthropic" },
      { provider: "anthropic", model: "claude-*" },
      { provider: "anthropic", model: "x".repeat(300) },
      "claude-haiku-4-5",
    ]) {
      expect(() => validateAgentUpdate({ pause_switch: bad }), JSON.stringify(bad)).toThrow(/pause_switch/);
    }
  });

  it("refuses a switch in the same change that removes the pause line", () => {
    expect(() =>
      validateAgentUpdate({ pause_percent: null, pause_switch: { provider: "openai", model: "gpt-5-mini" } })
    ).toThrow(/pause line/);
  });
});


describe("budget storage boundaries", () => {
  it.each([
    { budget_tokens: 0, budget_cents: 0 },
    { budget_tokens: Number.MAX_SAFE_INTEGER, budget_cents: 2_147_483_647 },
    { budget_tokens: null, budget_cents: null },
  ])("keeps valid create/update budgets %j", budgets => {
    expect(validateAgentInput({ name: "bot", passportPubkey: VALID_PUBKEY, scopes: [], ...budgets })).toMatchObject(budgets);
    expect(validateAgentUpdate(budgets)).toEqual(budgets);
  });
});
