import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  user: { id: "tenant-a" } as { id: string; factors?: { status: string }[] } | null,
  aal: "aal1", race: false,
  agent: {} as Record<string, unknown>,
  key: {} as Record<string, unknown>,
  writes: [] as { role: string; table: string; patch: Record<string, unknown>; filters: [string, unknown][] }[],
  audit: vi.fn(), revalidate: vi.fn(), policy: vi.fn(async () => true), fallbacks: vi.fn(async () => {}),
}));

// Separate clients: the user's role has the post-0114 ACL already. Reads apply
// the actual predicates even for service_role; deleting an ownership filter must
// expose the foreign fixture and fail the assertions below.
function database(role: "authenticated" | "service_role") {
  return {
    auth: { getUser: async () => ({ data: { user: h.user } }),
      getSession: async () => ({ data: { session: { access_token: `e30.${Buffer.from(JSON.stringify({ aal: h.aal })).toString("base64url")}.sig` } } }) },
    from(table: string) {
      let patch: Record<string, unknown> | null = null;
      let columns = "";
      const filters: [string, unknown][] = [];
      const nulls: string[] = [];
      const chain = {
        select(value: string) { columns = value; return chain; },
        update(value: Record<string, unknown>) { patch = value; return chain; },
        eq(key: string, value: unknown) { filters.push([key, value]); return chain; },
        is(key: string, value: null) { expect(value).toBeNull(); nulls.push(key); return chain; },
        async maybeSingle() {
          const row = table === "agents" ? h.agent : h.key;
          if (patch) {
            h.writes.push({ role, table, patch, filters });
            if (role === "authenticated") return { data: null, error: { code: "42501" } };
          }
          if (patch && h.race) { row.budget_cents = 10; h.race = false; }
          if (!filters.every(([key, value]) => typeof row[key] === "object" && row[key] !== null
            ? JSON.stringify(row[key]) === value : row[key] === value) || !nulls.every(key => row[key] === null)) {
            return { data: null, error: null };
          }
          if (patch) Object.assign(row, patch);
          return { data: Object.fromEntries(columns.split(",").map(key => key.trim()).map(key => [key, row[key]])), error: null };
        },
      };
      return chain;
    },
  };
}
vi.mock("@/lib/supabase/server", () => ({ userClient: async () => database("authenticated") }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => database("service_role") }));
vi.mock("next/cache", () => ({ revalidatePath: h.revalidate }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/audit", () => ({ recordAdminAction: h.audit }));
vi.mock("@/lib/state/redis", () => ({ purgeAgentPolicy: h.policy, purgeAgentFallbacks: h.fallbacks }));

import { updateAgentBudgets, updateAgentScopes, updateAgentFallbacks, revokeApiKey } from "@/app/dashboard/actions";

const id = "00000000-0000-4000-8000-000000000001";
const scopes = [{ provider: "openai", models: ["gpt-4o-mini"] }];
const cases = [
  { name: "budgets and pause switch", save: () => updateAgentBudgets(id, {
    budget_tokens: 1000, budget_cents: 250, budget_period: "day", budget_period_cents: 100,
    pause_percent: 80, pause_switch: { provider: "openai", model: "gpt-4o-mini" },
  }), patch: { budget_tokens: 1000, budget_cents: 250, budget_period: "day", budget_period_cents: 100,
    pause_percent: 80, pause_action: "switch", pause_switch_provider: "openai", pause_switch_model: "gpt-4o-mini" } },
  { name: "scopes", save: () => updateAgentScopes(id, scopes), patch: { allowed_scopes: scopes } },
  { name: "fallbacks", save: () => updateAgentFallbacks(id, [{ provider: "openai", model: "gpt-4o-mini" }]),
    patch: { fallbacks: [{ provider: "openai", model: "gpt-4o-mini" }] } },
];

beforeEach(() => {
  vi.clearAllMocks();
  h.user = { id: "tenant-a" };
  h.aal = "aal1"; h.race = false;
  h.agent = { id, user_id: "tenant-a", allowed_scopes: scopes, fallbacks: [], budget_tokens: null,
    budget_cents: null, budget_period: null, budget_period_cents: null, pause_percent: null,
    pause_action: "pause", pause_switch_provider: null, pause_switch_model: null };
  h.key = { id, user_id: "tenant-a", revoked_at: null, key_prefix: "pc_prefix" };
  h.writes.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe("dashboard writes after browser write grants are removed", () => {
  for (const c of cases) {
    it(`${c.name}: saves through the service role and retains audit and cache behavior`, async () => {
      expect(await c.save()).toEqual({ ok: true, value: undefined });
      expect(h.agent).toMatchObject(c.patch);
      expect(h.writes).toEqual([{ role: "service_role", table: "agents", patch: c.patch,
        filters: expect.arrayContaining([["user_id", "tenant-a"], ["id", id]]) }]);
      expect(h.audit).toHaveBeenCalledOnce();
      expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ userId: "tenant-a", action: "agent.update", targetId: id }));
      expect(h.revalidate).toHaveBeenCalledWith("/");
      if (c.name === "budgets and pause switch") {
        expect(h.policy).toHaveBeenCalledWith("tenant-a", id);
        expect(h.audit.mock.calls[0]![0].metadata).toMatchObject({ budgets_live: true,
          from: expect.stringContaining('"budget_tokens":null'), to: JSON.stringify(c.patch) });
      } else {
        expect(h.revalidate).toHaveBeenCalledWith(`/dashboard/agents/${id}`);
        expect(h.audit.mock.calls[0]![0].metadata).toMatchObject({ via: "dashboard", from: expect.any(String), to: expect.any(String) });
      }
      if (c.name === "fallbacks") expect(h.fallbacks).toHaveBeenCalledWith("tenant-a", id);
      else expect(h.fallbacks).not.toHaveBeenCalled();
      if (c.name === "scopes") expect(h.policy).not.toHaveBeenCalled(); // visa snapshot, unchanged
    });

    it(`${c.name}: refuses the same id owned by another user without audit/cache effects`, async () => {
      h.agent.user_id = "tenant-b";
      const before = { ...h.agent };
      expect((await c.save()).ok).toBe(false);
      expect(h.agent).toEqual(before);
      expect(h.audit).not.toHaveBeenCalled();
      expect(h.policy).not.toHaveBeenCalled();
      expect(h.fallbacks).not.toHaveBeenCalled();
      expect(h.revalidate).not.toHaveBeenCalled();
    });

    it(`${c.name}: requires a verified server session`, async () => {
      h.user = null;
      expect((await c.save()).ok).toBe(false);
      expect(h.writes).toEqual([]);
      expect(h.audit).not.toHaveBeenCalled();
    });
  }

  it.each([
    ["negative budget", () => updateAgentBudgets(id, { budget_tokens: -1, budget_cents: null })],
    ["invalid pause line", () => updateAgentBudgets(id, { budget_tokens: null, budget_cents: null, pause_percent: 101 })],
    ["out-of-scope switch", () => updateAgentBudgets(id, { budget_tokens: null, budget_cents: null, pause_percent: 80,
      pause_switch: { provider: "anthropic", model: "claude-haiku-4-5" } })],
    ["unknown scope", () => updateAgentScopes(id, [{ provider: "unknown", models: ["*"] }])],
    ["wildcard fallback model", () => updateAgentFallbacks(id, [{ provider: "openai", model: "*" }])],
  ] as const)("retains validation: %s", async (_name, save) => {
    expect((await save()).ok).toBe(false);
    expect(h.writes).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.policy).not.toHaveBeenCalled();
    expect(h.fallbacks).not.toHaveBeenCalled();
  });

  it("also moves name accepted by the budget action's generic validator", async () => {
    // Server Action arguments are runtime objects: the form's TS type does not
    // remove other keys accepted by validateAgentUpdate. This is the same sink.
    const input = { budget_tokens: null, budget_cents: null, name: "Renamed" };
    expect((await updateAgentBudgets(id, input)).ok).toBe(true);
    expect(h.agent.name).toBe("Renamed");
    expect(h.writes[0]).toMatchObject({ role: "service_role", patch: input,
      filters: expect.arrayContaining([["user_id", "tenant-a"], ["id", id]]) });
    expect(h.audit).toHaveBeenCalledOnce();
    expect(h.policy).toHaveBeenCalledWith("tenant-a", id);
    expect(h.revalidate).toHaveBeenCalledWith("/");
  });

  it("retains name validation on that generic input", async () => {
    const input = { budget_tokens: null, budget_cents: null, name: "" };
    expect((await updateAgentBudgets(id, input)).ok).toBe(false);
    expect(h.writes).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.policy).not.toHaveBeenCalled();
  });

  it("does not widen the generic validator's field allowlist with service authority", async () => {
    const input = { budget_tokens: null, budget_cents: null, user_id: "tenant-b", status: "active", passport_pubkey: "forged" };
    expect((await updateAgentBudgets(id, input)).ok).toBe(true);
    expect(h.writes[0]!.patch).toEqual({ budget_tokens: null, budget_cents: null });
    expect(h.agent.user_id).toBe("tenant-a");
    expect(h.agent).not.toHaveProperty("passport_pubkey");
    expect(h.agent).not.toHaveProperty("status");
  });

  it("revokes an owned key through a tenant-filtered service write, with audit and refresh", async () => {
    expect(await revokeApiKey(id)).toEqual({ ok: true, value: undefined });
    expect(h.key.revoked_at).toEqual(expect.any(String));
    expect(h.writes[0]).toMatchObject({ role: "service_role", table: "api_keys", filters: expect.arrayContaining([["user_id", "tenant-a"], ["id", id]]) });
    expect(h.audit).toHaveBeenCalledWith({ userId: "tenant-a", action: "apikey.revoke", targetType: "api_key", targetId: id, metadata: { prefix: "pc_prefix" } });
    expect(h.revalidate).toHaveBeenCalledWith("/");
    // Control-key revocation is read on every authentication; no cache to purge.
    expect(h.policy).not.toHaveBeenCalled();
    expect(h.fallbacks).not.toHaveBeenCalled();
  });

  it.each(["foreign", "already revoked", "invalid id", "signed out"])("refuses key revocation: %s", async reason => {
    if (reason === "foreign") h.key.user_id = "tenant-b";
    if (reason === "already revoked") h.key.revoked_at = "2026-11-25T00:00:00Z";
    if (reason === "signed out") h.user = null;
    const before = { ...h.key };
    expect((await revokeApiKey(reason === "invalid id" ? "bad" : id)).ok).toBe(false);
    expect(h.key).toEqual(before);
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.revalidate).not.toHaveBeenCalled();
  });
});

const looseningCases = [
  ["raise token cap", { budget_tokens: 200 }], ["remove token cap", { budget_tokens: null }],
  ["raise spend cap", { budget_cents: 200 }], ["remove spend cap", { budget_cents: null }],
  ["raise periodic cap", { budget_period: "day", budget_period_cents: 200 }],
  ["remove periodic cap", { budget_period: null, budget_period_cents: null }],
  ["lengthen periodic window", { budget_period: "month", budget_period_cents: 100 }],
  ["raise pause line", { pause_percent: 90 }], ["remove pause line", { pause_percent: null }],
  ["continue instead of pause", { pause_switch: { provider: "openai", model: "gpt-4o-mini" } }],
  ["generic scopes input", { scopes: [{ provider: "openai", models: ["*"] }] }],
  ["generic fallback input", { fallbacks: [{ provider: "openai", model: "gpt-4o-mini" }] }],
] as const;
function limitedAgent() {
  Object.assign(h.agent, { budget_tokens: 100, budget_cents: 100, budget_period: "day", budget_period_cents: 100, pause_percent: 80 });
}
describe("C-02 loosening dashboard policy", () => {
  for (const [name, patch] of looseningCases) {
    it(`${name}: refuses an enrolled aal1 session before writing`, async () => {
      limitedAgent(); h.user = { id: "tenant-a", factors: [{ status: "verified" }] };
      const r = await updateAgentBudgets(id, patch as Parameters<typeof updateAgentBudgets>[1]);
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/two-factor/i) });
      expect(h.writes).toEqual([]); expect(h.audit).not.toHaveBeenCalled();
    });
    it(`${name}: allows a no-factor account`, async () => {
      limitedAgent();
      expect((await updateAgentBudgets(id, patch as Parameters<typeof updateAgentBudgets>[1])).ok).toBe(true);
    });
    it(`${name}: allows an enrolled aal2 session`, async () => {
      limitedAgent(); h.user = { id: "tenant-a", factors: [{ status: "verified" }] }; h.aal = "aal2";
      expect((await updateAgentBudgets(id, patch as Parameters<typeof updateAgentBudgets>[1])).ok).toBe(true);
    });
  }
  for (const [name, save] of [
    ["scopes", () => updateAgentScopes(id, [{ provider: "openai", models: ["*"] }])],
    ["fallbacks", () => updateAgentFallbacks(id, [{ provider: "openai", model: "gpt-4o-mini" }])],
  ] as const) {
    it(`${name}: refuses an enrolled aal1 session`, async () => {
      h.user = { id: "tenant-a", factors: [{ status: "verified" }] };
      expect(await save()).toMatchObject({ ok: false, error: expect.stringMatching(/two-factor/i) });
      expect(h.writes).toEqual([]);
    });
  }
  it("allows all budget tightening at aal1", async () => {
    limitedAgent(); h.user = { id: "tenant-a", factors: [{ status: "verified" }] };
    expect((await updateAgentBudgets(id, { budget_tokens: 50, budget_cents: 50, budget_period: "day", budget_period_cents: 50, pause_percent: 60 })).ok).toBe(true);
  });
  it("allows scope narrowing and fallback removal at aal1", async () => {
    h.user = { id: "tenant-a", factors: [{ status: "verified" }] };
    h.agent.allowed_scopes = [{ provider: "openai", models: ["*"] }];
    expect((await updateAgentScopes(id, scopes)).ok).toBe(true);
    expect((await updateAgentFallbacks(id, [])).ok).toBe(true);
  });
});

it("does not turn an aal1 tightening into a raise after a concurrent edit", async () => {
  limitedAgent(); h.user = { id: "tenant-a", factors: [{ status: "verified" }] }; h.race = true;
  expect((await updateAgentBudgets(id, { budget_tokens: 50, budget_cents: 50 })).ok).toBe(false);
  expect(h.agent.budget_cents).toBe(10);
  expect(h.audit).not.toHaveBeenCalled();
});

it("does not treat a stored scope glob refused by the gateway as existing permission", async () => {
  h.user = { id: "tenant-a", factors: [{ status: "verified" }] };
  h.agent.allowed_scopes = [{ provider: "openai", models: ["g*".repeat(6)] }];
  expect(await updateAgentScopes(id, [{ provider: "openai", models: ["gggggg"] }]))
    .toMatchObject({ ok: false, error: expect.stringMatching(/two-factor/i) });
  expect(h.writes).toEqual([]);
});
