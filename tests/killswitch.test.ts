import { describe, it, expect, vi, beforeEach } from "vitest";

// In-memory Redis stand-in (get/set/del + set-type ops) so we can drive the
// kill switch without a real Redis. vi.hoisted keeps it reachable from the mock.
const { store, sets, redisMock, logFailOpenMock, passLookup } = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  const sets = new Map<string, Set<string>>();
  const redisMock = {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    mget: vi.fn(async (...ks: string[]) => ks.map((k) => store.get(k) ?? null)),
    set: vi.fn(async (k: string, v: unknown) => { store.set(k, v); return "OK"; }),
    del: vi.fn(async (...ks: string[]) => { let n = 0; for (const k of ks) if (store.delete(k)) n++; return n; }),
    smembers: vi.fn(async (k: string) => [...(sets.get(k) ?? [])]),
    sadd: vi.fn(async (k: string, ...m: string[]) => { const s = sets.get(k) ?? new Set(); m.forEach((x) => s.add(x)); sets.set(k, s); return m.length; }),
    srem: vi.fn(async (k: string, ...m: string[]) => { const s = sets.get(k) ?? new Set(); let n = 0; m.forEach((x) => { if (s.delete(x)) n++; }); return n; }),
  };
  return { store, sets, redisMock, logFailOpenMock: vi.fn(), passLookup: vi.fn() };
});
vi.mock("../lib/supabase", () => ({ serviceClient: () => ({ rpc: passLookup }) }));
vi.mock("../lib/state/redis", () => ({ redis: () => redisMock }));
vi.mock("../lib/observability", () => ({ logFailOpen: logFailOpenMock }));
// The durable record (0083) is out of scope here: nothing recorded, and every
// tenant reads as loaded once it has been asked (tests/kill-record-rebuild.test.ts).
vi.mock("../lib/state/kill-record", () => ({
  loadKillRecords: async () => [],
  saveKillRecord: async () => true,
  deleteKillRecord: async () => true,
}));

import {
  readKillState,
  isBlocked,
  blockedReason,
  armTenantKill,
  setPlatformKill,
  addToDenylist,
} from "../lib/state/killswitch";

beforeEach(() => {
  store.clear();
  sets.clear();
  vi.clearAllMocks();
  delete process.env.KILL_SWITCH_FAIL_CLOSED; // isolate the opt-in per test
});

describe("kill switch (Redis-backed)", () => {
  // THE regression guard for the cross-tenant bug (commit b7d8d5b). Pre-fix, the
  // switch was one shared global flag, so tenant A engaging it blocked tenant B
  // too. This asserts the opposite — it would FAIL against the old single-flag code.
  it("one tenant's kill switch does NOT block another tenant", async () => {
    await armTenantKill("userA", true); // A engages their own kill
    const a = await readKillState("userA");
    const b = await readKillState("userB");
    expect(isBlocked(a, "agentA")).toBe(true); // A blocked (their own)
    expect(isBlocked(b, "agentB")).toBe(false); // B untouched — the exploit guard
  });

  it("armTenantKill arms then disarms a tenant", async () => {
    await armTenantKill("userA", true);
    expect(isBlocked(await readKillState("userA"), "a")).toBe(true);
    await armTenantKill("userA", false);
    expect(isBlocked(await readKillState("userA"), "a")).toBe(false);
  });

  // A real tenant's emergency stop must NEVER expire on its own — an operator
  // arms it and it stays armed until a human disarms it. Only the public demo
  // opts into an expiry (see the ttlSeconds test below), and it must not leak
  // into this path.
  it("a real tenant arm is permanent (no TTL on the Redis write)", async () => {
    await armTenantKill("userA", true);
    expect(redisMock.set).toHaveBeenCalledWith("killswitch:tenant:userA", 1);
  });

  it("armTenantKill applies an expiry only when ttlSeconds is given", async () => {
    await armTenantKill("demo-user", true, { ttlSeconds: 120 });
    expect(redisMock.set).toHaveBeenCalledWith("killswitch:tenant:demo-user", 1, { ex: 120 });
  });

  // Disarm is a delete — an expiry would be meaningless and must never be sent.
  it("ttlSeconds is ignored when disarming", async () => {
    await armTenantKill("demo-user", false, { ttlSeconds: 120 });
    expect(redisMock.del).toHaveBeenCalledWith("killswitch:tenant:demo-user");
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it("platformKill blocks every tenant (ops-only global flag)", async () => {
    await setPlatformKill(true);
    expect(isBlocked(await readKillState("anyUser"), "anyAgent")).toBe(true);
  });

  it("denylist blocks only the listed agent", async () => {
    await addToDenylist("agent-bad");
    const s = await readKillState("userA");
    expect(isBlocked(s, "agent-bad")).toBe(true);
    expect(isBlocked(s, "agent-ok")).toBe(false);
  });

  it("a clean state blocks nothing", async () => {
    expect(isBlocked(await readKillState("userA"), "agentA")).toBe(false);
  });

  it("fails open by default if Redis read throws (no block-everyone path)", async () => {
    redisMock.mget.mockRejectedValueOnce(new Error("redis down")); // the kill read is one MGET (0083)
    const s = await readKillState("userA");
    expect(s).toEqual({ platformKill: false, userKill: false, denylist: [] });
    expect(isBlocked(s, "anyAgent")).toBe(false);
    expect(logFailOpenMock).toHaveBeenCalledOnce();
    expect(logFailOpenMock).toHaveBeenCalledWith("kill_read");
  });

  // Opt-in: an operator who wants the emergency stop to be strict can make a
  // kill-switch read failure BLOCK rather than pass through.
  it("fails CLOSED when KILL_SWITCH_FAIL_CLOSED=true (block on read failure)", async () => {
    process.env.KILL_SWITCH_FAIL_CLOSED = "true";
    redisMock.mget.mockRejectedValueOnce(new Error("redis down")); // the kill read is one MGET (0083)
    const s = await readKillState("userA");
    expect(isBlocked(s, "anyAgent")).toBe(true); // read failure => blocked
    expect(logFailOpenMock).toHaveBeenCalledOnce();
    expect(logFailOpenMock).toHaveBeenCalledWith("kill_read");
  });

  // The proxy answers every one of these with the SAME 403 body on the wire —
  // a caller is not told which control stopped it. The audit trail must not
  // inherit that blindness: an operator who armed the tenant kill switch used to
  // read "blocked_suspended" and go looking at the agent's suspension state,
  // which was never set. The distinction is free here and irrecoverable later.
  describe("blockedReason (audit attribution, not the wire response)", () => {
    it("attributes a tenant kill switch to the kill switch, not to suspension", async () => {
      await armTenantKill("userA", true);
      const state = await readKillState("userA");
      expect(blockedReason(state, "agentA", false)).toBe("blocked_killed");
    });

    it("attributes a platform kill to the kill switch", async () => {
      await setPlatformKill(true);
      const state = await readKillState("userA");
      expect(blockedReason(state, "agentA", false)).toBe("blocked_killed");
    });

    it("attributes a denylisted agent to the kill switch", async () => {
      await addToDenylist("agentA");
      const state = await readKillState("userA");
      expect(blockedReason(state, "agentA", false)).toBe("blocked_killed");
      expect(blockedReason(state, "agentB", false)).toBeNull();
    });

    it("attributes a per-agent suspend to suspension", async () => {
      const state = await readKillState("userA");
      expect(blockedReason(state, "agentA", true)).toBe("blocked_suspended");
    });

    // Both engaged at once: the kill switch is the operator's deliberate,
    // tenant-wide act and the one they are looking for in the log.
    it("reports the kill switch when both a kill and a suspend apply", async () => {
      await armTenantKill("userA", true);
      const state = await readKillState("userA");
      expect(blockedReason(state, "agentA", true)).toBe("blocked_killed");
    });

    it("returns null when nothing blocks", async () => {
      const state = await readKillState("userA");
      expect(blockedReason(state, "agentA", false)).toBeNull();
    });

    // blockedReason must stay consistent with isBlocked: any state the proxy
    // blocks on has to produce a reason, or a block would log as an allow.
    it("produces a reason for every state isBlocked rejects", async () => {
      await armTenantKill("userA", true);
      const state = await readKillState("userA");
      for (const suspended of [true, false]) {
        expect(isBlocked(state, "agentA") || suspended).toBe(true);
        expect(blockedReason(state, "agentA", suspended)).not.toBeNull();
      }
    });
  });
});

it.each([false, true])("uses the configured kill posture for an unreadable pass revocation (closed=%s)", async closed => {
  vi.stubEnv("KILL_SWITCH_FAIL_CLOSED", String(closed));
  try {
    redisMock.mget.mockRejectedValueOnce(new Error("Redis unavailable"));
    const state = await readKillState("userA", { pass: { passportId: "root", pid: "pass" } });
    expect(isBlocked(state, "agent")).toBe(closed);
    expect(Boolean(state.passRevoked)).toBe(closed);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps the legacy visa kill check at one MGET and one SMEMBERS", async () => {
  store.set("killswitch:loaded:userA", 1);
  await readKillState("userA");
  expect(redisMock.mget).toHaveBeenCalledExactlyOnceWith("killswitch:platform", "killswitch:tenant:userA", "killswitch:loaded:userA");
  expect(redisMock.smembers).toHaveBeenCalledOnce();
  for (const command of [redisMock.get, redisMock.set, redisMock.del, redisMock.sadd, redisMock.srem]) {
    expect(command).not.toHaveBeenCalled();
  }
});

it.each([undefined, "github"])("reads a pass and delegator alongside the legacy keys with service=%s", async service => {
  const pass = { passportId: "root", pid: "worker" };
  const delegation = { passportId: "delegator", pid: "owner" };
  store.set("killswitch:loaded:userA", 1);
  store.set("killswitch:passes-loaded:userA", 1);
  store.set("passrev:wrong-root:worker", 1);
  store.set("pass:worker", "key");
  if (service) store.set(`killswitch:tenant:userA:svc:${service}`, 1);
  const options = { pass, delegatorPass: delegation, service };
  const allowed = await readKillState("userA", options);
  expect(allowed.passRevoked).toBe(false);
  expect(allowed.passPublicKey).toBe("key");
  if (service) expect(allowed.serviceKill).toBe(true);
  expect(redisMock.mget).toHaveBeenCalledOnce();
  store.set("passrev:delegator:owner", 1);
  expect((await readKillState("userA", options)).passRevoked).toBe(true);
});

it("retains a known pass revocation if the independent denylist read fails", async () => {
  store.set("killswitch:loaded:userA", 1);
  store.set("killswitch:passes-loaded:userA", 1);
  store.set("passrev:root:pass", 1);
  redisMock.smembers.mockRejectedValueOnce(new Error("denylist unavailable"));
  const state = await readKillState("userA", { pass: { passportId: "root", pid: "pass" } });
  expect(state.passRevoked).toBe(true);
  expect(isBlocked(state, "agent")).toBe(true);
});

it("checks foreign worker and intermediate passes even when the principal's tenant is loaded", async () => {
  const root = { passportId: "root", pid: "root-pass" };
  const worker = { passportId: "worker", pid: "worker-pass" };
  const intermediate = { passportId: "intermediate", pid: "intermediate-pass" };
  store.set("killswitch:loaded:userA", 1);
  store.set("killswitch:passes-loaded:userA", 1);
  passLookup.mockImplementation(async (_name, params) => ({ error: null, data: {
    revoked_at: params.p_pid === intermediate.pid ? "2026-12-09T12:00:00.000Z" : null,
  } }));
  const options = { pass: worker, delegatorPass: root, otherDelegatorPasses: [intermediate], delegationRoot: root.passportId };
  expect((await readKillState("userA", options)).passRevoked).toBe(true);
  expect(passLookup.mock.calls).toEqual([
    ["public_pass_certificate", { p_passport: worker.passportId, p_pid: worker.pid }],
    ["public_pass_certificate", { p_passport: intermediate.passportId, p_pid: intermediate.pid }],
  ]);
  expect(redisMock.mget).toHaveBeenCalledOnce();
});
