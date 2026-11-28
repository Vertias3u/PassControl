import { beforeEach, describe, expect, it, vi } from "vitest";

// Owner decision 2026-11-25 (Codex b5 #2): a public, unauthenticated lookup's only
// throttle is Redis. When Redis cannot be read, admitting the request would move the
// outage onto the shared database, so these lookups refuse as UNAVAILABLE (never as
// throttled, never as not-found) and make no database call at all.
const { dbCalls } = vi.hoisted(() => ({ dbCalls: [] as string[] }));
vi.mock("@/lib/state/redis", () => ({
  redis: () => ({ eval: async () => { throw new Error("redis down"); }, get: async () => { throw new Error("redis down"); } }),
}));
const recordingDb = () => new Proxy({}, { get: (_t, prop) => { dbCalls.push(String(prop)); return () => { throw new Error(`database touched: ${String(prop)}`); }; } });
vi.mock("@/lib/supabase", () => ({ serviceClient: () => recordingDb() }));

import { lookupPublicPassport } from "@/lib/verify/passport";
import { loadRevocationEntries } from "@/lib/revocation-list";
import { GET as agentKeys } from "@/app/agents/[id]/keys/route";

beforeEach(() => { dbCalls.length = 0; });

describe("public lookups fail closed when the limiter cannot read Redis", () => {
  it("passport check: unavailable, no database call", async () => {
    const r = await lookupPublicPassport(recordingDb() as never, "A".repeat(43), "203.0.113.7");
    expect(r).toEqual({ ok: false, reason: "unavailable" });
    expect(dbCalls).toEqual([]);
  });

  it("revocation list: unavailable, no database call", async () => {
    const r = await loadRevocationEntries(recordingDb() as never, "203.0.113.7");
    expect(r).toEqual({ ok: false, reason: "unavailable" });
    expect(dbCalls).toEqual([]);
  });

  it("agent key directory: 503, no database call", async () => {
    const res = await agentKeys(new Request("https://pc.example/agents/x/keys"), { params: Promise.resolve({ id: "A".repeat(43) }) });
    expect(res.status).toBe(503);
    expect(dbCalls).toEqual([]);
  });
});
