import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { planAgentImports, planOwnershipImport } from "@/lib/workspace-import";

async function source(path: string): Promise<string> {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

// Fixed legacy IDs to exercise export compatibility. PUBKEY_A encodes a
// non-point that can be restored as a note on a keyless agent.
const PUBKEY_A = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const PUBKEY_B = "CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk";

function agent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "billing-bot",
    passport_pubkey: PUBKEY_A,
    allowed_scopes: [{ provider: "anthropic", models: ["claude-*"] }],
    budget_tokens: 1000,
    budget_cents: null,
    policy: { max_requests_per_hour: 10 },
    policy_shadow: null,
    fallbacks: [],
    status: "active",
    expires_at: null,
    ...over,
  };
}

describe("planAgentImports — the pure decision", () => {
  it("plans a create for an agent whose passport is not already registered", () => {
    const plan = planAgentImports([agent()], []);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ action: "create", name: "billing-bot" });
  });

  // The collision key is the passport public key, NOT the name: `agents` has a
  // unique constraint on passport_pubkey and none at all on name (0001_init),
  // so two agents may legitimately share a name and the same passport may not
  // be registered twice.
  it("skips an agent whose passport is already registered, and issues no row", () => {
    const plan = planAgentImports([agent()], [PUBKEY_A]);
    expect(plan[0]).toMatchObject({ action: "skip", reason: "already_exists" });
    expect(plan[0]).not.toHaveProperty("row");
  });

  // Round 4b (Codex): a skip that cannot read its links used to report success without them.
  it("refuses a skip whose revoked links are malformed, as it would refuse the create", () => {
    const valid = { jti: "jti_0123456789abcdef", revoked_at: "2026-11-01T00:00:00.000Z" };
    const plan = planAgentImports([agent({ delegation_revocations: [valid, {}] })], [PUBKEY_A]);
    expect(plan[0]).toEqual({ action: "reject", name: "billing-bot", reason: "invalid_delegation_revocations" });
  });

  // Round 4c (Codex): two entries for one held key both became skips, so a failed link write
  // on one still left the other naming the same agent for re-attach.
  it("refuses a second entry for a key the workspace already holds", () => {
    const plan = planAgentImports([agent(), agent({ name: "retry-alias" })], [PUBKEY_A]);
    expect(plan[0]).toMatchObject({ action: "skip", reason: "already_exists" });
    expect(plan[1]).toEqual({ action: "reject", name: "retry-alias", reason: "duplicate_passport_in_file" });
  });

  it("carries the file's status on a skip, for a key held only as a note too", () => {
    const plan = planAgentImports([agent({ passport_pubkey: null, restored_passport_pubkey: PUBKEY_A, status: "active" })], [PUBKEY_A]);
    expect(plan[0]).toMatchObject({ action: "skip", reason: "already_exists", passportPubkey: PUBKEY_A, fileStatus: "active" });
  });

  it("does not treat a shared name as a collision", () => {
    const plan = planAgentImports([agent({ passport_pubkey: PUBKEY_B })], [PUBKEY_A]);
    expect(plan[0]).toMatchObject({ action: "create" });
  });

  it("refuses a duplicate passport in the file instead of claiming the tenant already owns it", () => {
    const plan = planAgentImports([agent(), agent({ name: "same-key-copy" })], []);
    expect(plan[0]).toMatchObject({ action: "create" });
    expect(plan[1]).toMatchObject({
      action: "reject",
      name: "same-key-copy",
      reason: "duplicate_passport_in_file",
    });
  });

  // ── The permission-widening pins ──────────────────────────────────────────
  // lib/scope.ts:269 — parsePolicy(null) returns { deny: [], windows: [],
  // maxRequestsPerHour: null }. A null policy is therefore not "no policy yet",
  // it is NO RESTRICTIONS. Creating a policy-bearing agent without its policy
  // would hand back something strictly more permissive than the file described,
  // on a fleet table that shows it as restored. Reject the whole agent instead.
  it("rejects an agent whose policy is malformed rather than creating it unrestricted", () => {
    const plan = planAgentImports([agent({ policy: { bogusKey: true } })], []);
    expect(plan[0]).toMatchObject({ action: "reject" });
    expect(plan[0]).not.toHaveProperty("row");
  });

  // A missing property and an exported `null` are different facts. `null` is
  // the intentional, unrestricted policy setting; an absent property is a
  // truncated file. Letting the latter reach the column default would widen a
  // formerly constrained agent while still calling it restored.
  it("accepts an explicit null policy but rejects an omitted one", () => {
    const unrestricted = planAgentImports([agent({ policy: null })], []);
    expect(unrestricted[0]).toMatchObject({ action: "create" });
    expect((unrestricted[0] as { row: Record<string, unknown> }).row.policy).toBeNull();

    const truncated = agent();
    delete truncated.policy;
    expect(planAgentImports([truncated], [])[0]).toMatchObject({
      action: "reject",
      reason: "policy_missing",
    });
  });

  it("rejects a malformed shadow policy too", () => {
    const plan = planAgentImports([agent({ policy_shadow: { bogusKey: true } })], []);
    expect(plan[0]).toMatchObject({ action: "reject" });
  });

  // `[]` is how failover is switched off (lib/validate.ts:220-222), so writing
  // `[]` for a list that failed validation is not a safe default — it is a
  // different configuration that happens to look tidy.
  it("rejects a malformed fallback list rather than writing it as empty", () => {
    const plan = planAgentImports([agent({ fallbacks: [{ provider: "nope", model: 5 }] })], []);
    expect(plan[0]).toMatchObject({ action: "reject" });
  });

  it("rejects an agent with an invalid passport key", () => {
    const plan = planAgentImports([agent({ passport_pubkey: "not-a-key" })], []);
    expect(plan[0]).toMatchObject({ action: "reject" });
  });

  // Owner decision 2026-11-24 (round-3 review): a file proves nothing about who holds a key,
  // and every way of letting it back into the login lookup was abused (block the holder,
  // re-squat, revoke-to-keep, have the holder's own sign-in "prove" the squatter's row). So
  // EVERY restored agent comes back keyless, the key kept as a note (0107), and its owner
  // re-attaches it with a signed proof.
  it.each(["active", "suspended", "revoked"])("restores a %s agent keyless, with its key as a note", (status) => {
    const entry = agent({ status });
    const plan = planAgentImports([entry], []);
    expect(plan[0]).toMatchObject({ action: "create", passportPubkey: entry.passport_pubkey });
    const row = (plan[0] as { row: Record<string, unknown> }).row;
    expect(row.passport_pubkey).toBeNull();
    expect(row.restored_passport_pubkey).toBe(entry.passport_pubkey);
  });

  it("reads the note back from an export of a keyless restored agent, so round trips work", () => {
    const key = (agent({}) as { passport_pubkey: string }).passport_pubkey;
    const plan = planAgentImports([agent({ passport_pubkey: null, restored_passport_pubkey: key })], []);
    expect(plan[0]).toMatchObject({ action: "create", passportPubkey: key });
    expect(planAgentImports([agent({ passport_pubkey: null, restored_passport_pubkey: key })], [key])[0]).toMatchObject({ action: "skip" });
  });

  it("preserves a restrictive status rather than resurrecting the agent as active", () => {
    const plan = planAgentImports([agent({ status: "revoked" })], []);
    expect(plan[0]).toMatchObject({ action: "create" });
    expect((plan[0] as { row: Record<string, unknown> }).row.status).toBe("revoked");
  });

  it.each([
    "status",
    "budget_tokens",
    "budget_cents",
    "allowed_scopes",
    "expires_at",
    "fallbacks",
    "policy_shadow",
  ])("rejects a truncated %s field rather than taking a permissive database default", (field) => {
    const truncated = agent();
    delete truncated[field];
    expect(planAgentImports([truncated], [])[0]).toMatchObject({
      action: "reject",
      reason: `${field}_missing`,
    });
  });

  it("carries live restrictions and suspension into the one insert row", () => {
    const policy = { deny: [{ provider: "anthropic", models: ["claude-secret-*"] }], max_requests_per_hour: 3 };
    const shadow = { max_requests_per_hour: 2 };
    const plan = planAgentImports([
      agent({
        policy,
        policy_shadow: shadow,
        status: "suspended",
        budget_tokens: 42,
        budget_cents: 7,
        expires_at: "2028-01-01T00:00:00.000Z",
        fallbacks: [{ provider: "openai", model: "gpt-4o-mini" }],
      }),
    ], []);
    expect(plan[0]).toMatchObject({ action: "create" });
    expect((plan[0] as { row: Record<string, unknown> }).row).toMatchObject({
      policy,
      policy_shadow: shadow,
      status: "suspended",
      budget_tokens: 42,
      budget_cents: 7,
      expires_at: "2028-01-01T00:00:00.000Z",
      fallbacks: [{ provider: "openai", model: "gpt-4o-mini" }],
    });
  });

  // K1: optional in a file (older exports predate it), validated when present,
  // and never dropped silently — a bad pair refuses the agent.
  it("restores a periodic limit, and treats an older file without one as no limit", () => {
    const withLimit = planAgentImports([agent({ budget_period: "day", budget_period_cents: 2500 })], []);
    expect((withLimit[0] as { row: Record<string, unknown> }).row).toMatchObject({
      budget_period: "day",
      budget_period_cents: 2500,
    });
    const older = planAgentImports([agent()], []);
    expect(older[0]).toMatchObject({ action: "create" });
    expect((older[0] as { row: Record<string, unknown> }).row).not.toHaveProperty("budget_period");
  });

  it("refuses an agent whose periodic limit is half a pair, rather than dropping the limit", () => {
    const plan = planAgentImports([agent({ budget_period: "day", budget_period_cents: null })], []);
    expect(plan[0]).toMatchObject({ action: "reject", reason: "invalid_budget_period" });
  });

  it("rejects a status outside the enum instead of falling back to the default", () => {
    const plan = planAgentImports([agent({ status: "godmode" })], []);
    expect(plan[0]).toMatchObject({ action: "reject" });
  });

  // ── What must never cross ─────────────────────────────────────────────────
  it("never carries an identity, a public listing, or a server-clock field", () => {
    const plan = planAgentImports([agent({
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      user_id: "someone-elses-tenant",
      created_at: "1999-01-01T00:00:00Z",
      published: true,
      public_label: "Trusted Bot",
    })], []);
    const row = (plan[0] as { row: Record<string, unknown> }).row;
    // user_id is supplied by the route from the authenticated caller. A planner
    // that emitted it at all would make a file able to name its own tenant.
    for (const forbidden of ["id", "user_id", "created_at", "published", "public_label"]) {
      expect(Object.keys(row), `${forbidden} must not be importable`).not.toContain(forbidden);
    }
  });
});

describe("planOwnershipImport", () => {
  it("restores the declaration unverified, never the proof of it", () => {
    const plan = planOwnershipImport(
      { kind: "domain", subject: "example.com", tier: "domain", published: true, verified_at: "2026-01-01T00:00:00Z" },
      false
    );
    expect(plan).toMatchObject({ action: "create" });
    const row = (plan as { row: Record<string, unknown> }).row;
    // tier records what was actually PROVEN (0017_agent_owners.sql). A file that
    // could set it would make the verified badge self-declared.
    for (const forbidden of ["tier", "verified_at", "published", "verification_token", "user_id"]) {
      expect(Object.keys(row), `${forbidden} must not be importable`).not.toContain(forbidden);
    }
    expect(row).toMatchObject({ kind: "domain", subject: "example.com" });
  });

  it("skips when the tenant already has an owner row", () => {
    const plan = planOwnershipImport({ kind: "self_attested", subject: "me" }, true);
    expect(plan).toMatchObject({ action: "skip" });
  });

  it("rejects a kind outside the check constraint", () => {
    expect(planOwnershipImport({ kind: "trust-me", subject: "me" }, false)).toMatchObject({ action: "reject" });
  });
});

describe("workspace import route", () => {
  const ROUTE = "app/api/control/v1/workspace/import/route.ts";

  it("requires the control-plane write scope", async () => {
    expect(await source(ROUTE)).toContain('control("write"');
  });

  it("scopes every write to the authenticated caller, not to the file", async () => {
    const route = await source(ROUTE);
    expect(route).toContain("user_id: userId");
  });

  // The preview an operator confirms and the writes that follow must come from
  // one function. Two implementations drift, and the confirmation then describes
  // something that did not happen.
  it("computes the dry run and the apply from the same planner", async () => {
    const route = await source(ROUTE);
    expect(route).toContain("planAgentImports");
    expect(route.match(/planAgentImports\(/g) ?? []).toHaveLength(1);
  });

  it("never imports credentials, grants or a handle", async () => {
    const route = await source(ROUTE);
    for (const forbidden of ["providerMappings", "provider_credentials", "breakGlassGrants", "username"]) {
      expect(route, `${forbidden} must not be written by an import`).not.toContain(`${forbidden}:`);
    }
  });
});

it("restores a legacy non-point passport only as a note and keeps the owner's revocations", () => {
  const passport = "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const revocations = [{ jti: "jti_0123456789abcdef", revoked_at: "2026-11-01T00:00:00.000Z" }];
  const entry = agent({ passport_pubkey: passport, delegation_revocations: revocations });
  expect(planAgentImports([entry], [])[0]).toMatchObject({
    action: "create",
    passportPubkey: passport,
    row: { passport_pubkey: null, restored_passport_pubkey: passport },
  });
  expect(planAgentImports([entry], [passport])[0]).toMatchObject({
    action: "skip",
    reason: "already_exists",
    delegationRevocations: revocations,
  });
});

it("restores a PQ passport as a note and recognizes that note on retry", () => {
  const passport = "slh1." + PUBKEY_A;
  const entry = agent({ passport_pubkey: passport });
  expect(planAgentImports([entry], [])[0]).toMatchObject({
    action: "create", passportPubkey: passport,
    row: { passport_pubkey: null, restored_passport_pubkey: passport },
  });
  const held = agent({ passport_pubkey: null, restored_passport_pubkey: passport });
  expect(planAgentImports([held], [passport])[0]).toMatchObject({
    action: "skip", passportPubkey: passport, reason: "already_exists",
  });
});
