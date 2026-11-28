// The list promises "may gain entries, must never lose one". PostgREST caps every
// select (Supabase's default: 1,000 rows) and says nothing when it cuts one short,
// so a loader that does one select per source signs a list with entries missing.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ratelimit", () => ({ rateLimit: async () => ({ success: true, remaining: 10 }) }));

import { loadRevocationEntries } from "@/lib/revocation-list";

type Row = Record<string, any>;
const uuid = (group: number, i: number) => `00000000-0000-4000-800${group}-${String(i).padStart(12, "0")}`;
const N = 2_005;

let tables: Record<string, Row[]>;
beforeEach(() => {
  const range = Array.from({ length: N }, (_, i) => i);
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
  tables = {
    agents: [...range.map((i) => ({ id: uuid(1, i), status: "revoked", passport_pubkey: `revoked-${i}`, passport_owned_at: at(i), previous_passport_pubkey: `rotated-${i}`, previous_owned: true })), { id: "root-agent", passport_pubkey: "root", passport_owned_at: at(0) }],
    admin_audit: [
      ...range.map((i) => ({
        id: uuid(2, i), action: "agent.revoke", target_type: "agent", target_id: uuid(1, i), created_at: at(i), metadata: {},
      })),
      ...range.map((i) => ({
        id: uuid(3, i), action: "agent.update", target_type: "agent", target_id: uuid(1, i), created_at: at(i),
        metadata: { rotated: true, from: `rotated-${i}`, previous_valid_until: at(i) },
      })),
      ...range.map((i) => ({
        id: uuid(4, i), action: "agent.delegation_revoke", target_type: "agent", target_id: "root-agent", created_at: at(i),
        metadata: { all: false, jti: `jti-${String(i).padStart(20, "0")}`, passports: ["root"] },
      })),
    ],
    passport_tombstones: range.map((i) => ({ id: uuid(5, i), passport_pubkey: `buried-${i}`, not_valid_after: at(i) })),
    delegation_tombstones: range.map((i) => ({
      id: uuid(6, i), passport_pubkey: "buried-root", jti: `jti-${String(i).padStart(20, "0")}`, revoked_at: at(i),
    })),
    delegation_watermark_tombstones: range.map((i) => ({ id: uuid(7, i), passport_pubkey: "buried-root", valid_after: at(i) })),
  };
});

/** PostgREST as far as this loader can tell: filters, order, limit, and a silent cap. */
type Read = { table: string; ids: string[] | null; rows: Row[] };
function database(opts: {
  cap: number;
  beforeRead?: (read: number, table: string) => "fail" | void;
  onRead?: (read: Read) => void;
}) {
  let reads = 0;
  return {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let ids: string[] | null = null;
      let order: string | null = null;
      let limit = Infinity;
      const value = (row: Row, key: string) =>
        key === "metadata->>rotated" ? String(row.metadata?.rotated) : row[key];
      const query: any = {
        select: () => query,
        eq: (key: string, v: unknown) => (filters.push((r) => value(r, key) === v), query),
        in: (key: string, values: string[]) => {
          if (key === "id") ids = values;
          filters.push((r) => values.includes(r[key]));
          return query;
        },
        not: (key: string) => (filters.push((r) => r[key] !== null), query),
        gt: (key: string, v: string) => (filters.push((r) => r[key] > v), query),
        order: (key: string) => ((order = key), query),
        limit: (n: number) => ((limit = n), query),
        then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
          if (opts.beforeRead?.(++reads, table) === "fail") {
            return Promise.resolve({ data: null, error: { code: "XX000" } }).then(resolve, reject);
          }
          const rows = tables[table]!.filter((r) => filters.every((f) => f(r)));
          if (order) rows.sort((a, b) => (a[order!] < b[order!] ? -1 : a[order!] > b[order!] ? 1 : 0));
          const data = rows.slice(0, Math.min(limit, opts.cap));
          opts.onRead?.({ table, ids, rows: data });
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        },
      };
      return query;
    },
  };
}

async function load(opts: Parameters<typeof database>[0]) {
  return loadRevocationEntries(database(opts) as never, "198.51.100.7");
}

describe("the signed revocation list past the row cap", () => {
  // 1,000 is Supabase's default; 400 is an instance configured lower, where "a
  // short page means the last page" would be wrong.
  it.each([1_000, 400])("loses nothing from any of its seven reads at a cap of %i", async (cap) => {
    const list = await load({ cap });
    if (!list.ok) throw new Error(list.reason);
    const ids = new Set(list.entries.map((e) => e.id));
    expect([...Array(N).keys()].filter((i) => !ids.has(`revoked-${i}`))).toEqual([]);
    expect([...Array(N).keys()].filter((i) => !ids.has(`rotated-${i}`))).toEqual([]);
    expect([...Array(N).keys()].filter((i) => !ids.has(`buried-${i}`))).toEqual([]);
    expect(list.delegations).toHaveLength(2 * N);
    expect(list.delegationWatermarks).toHaveLength(N);
  });

  it("does not skip an entry when an earlier row is deleted between two pages", async () => {
    // Account deletion cascades audit rows. Paging by offset would shift every
    // later row up one place and step over the first row of the next page.
    let deleted = false;
    const list = await load({
      cap: 1_000,
      beforeRead(read) {
        // 7: the first second page, after the six audit/tombstone sources.
        if (read === 7 && !deleted) {
          tables.admin_audit = tables.admin_audit!.filter((r) => r.id !== uuid(4, 0));
          deleted = true;
        }
      },
    });
    if (!list.ok) throw new Error(list.reason);
    const live = list.delegations.filter((d) => d.id === "root");
    expect(live.map((d) => d.jti)).toContain(`jti-${String(1_000).padStart(20, "0")}`);
    expect(live).toHaveLength(N);
  });

  it("serves no list at all when a later page fails", async () => {
    const list = await load({ cap: 1_000, beforeRead: (read) => (read === 9 ? "fail" : undefined) });
    expect(list).toEqual({ ok: false, reason: "unavailable" });
  });
});


describe("ownership reads follow audit targets", () => {
  it("reads only deduplicated target ids in batches of at most 200, even below the batch row cap", async () => {
    const needed = tables.agents!.map(a => a.id);
    tables.agents!.push(...Array.from({ length: 2_000 }, (_, i) => ({
      id: uuid(8, i), passport_pubkey: `unrelated-${i}`, passport_owned_at: "2026-01-01T00:00:00Z",
    })));
    // Null targets can come from old/swept rotations; they need no agent lookup.
    tables.admin_audit!.push({ id: uuid(9, 0), action: "agent.update", target_id: null,
      metadata: { rotated: true, from: "swept", previous_valid_until: "2026-01-01T00:00:00Z" } });
    const reads: Read[] = [];
    const result = await load({ cap: 75, onRead: r => { if (r.table === "agents") reads.push(r); } });
    expect(result.ok).toBe(true);
    expect(reads.flatMap(r => r.rows).length).toBe(needed.length);
    expect(reads.flatMap(r => r.rows.map(a => a.id)).sort()).toEqual([...needed].sort());
    expect(reads.every(r => r.ids !== null && r.ids.length > 0 && r.ids.length <= 200)).toBe(true);
    // Every batch is paged through to empty, without rereading ids in another batch.
    const batches = reads.filter(r => r.rows.length === 0).flatMap(r => r.ids ?? []);
    expect(batches.sort()).toEqual([...needed].sort());
  });

  it("does not read agents when no audit row names one, and still publishes tombstones", async () => {
    tables.admin_audit = [];
    const reads: Read[] = [];
    const result = await load({ cap: 1_000, onRead: r => { if (r.table === "agents") reads.push(r); } });
    expect(reads).toHaveLength(0);
    expect(result.ok && result.entries.length).toBe(N);
    expect(result.ok && result.delegations.length).toBe(N);
    expect(result.ok && result.delegationWatermarks.length).toBe(N);
  });

  it("keeps current, grace, unowned, missing-agent and tombstone entry semantics", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    tables = {
      agents: [
        { id: "owned", passport_pubkey: "current", passport_owned_at: at, previous_passport_pubkey: "grace", previous_owned: true },
        { id: "unowned", passport_pubkey: "unproved", previous_passport_pubkey: "unproved-grace", previous_owned: false },
        { id: "unrelated", passport_pubkey: "unproved-grace", passport_owned_at: at },
      ],
      admin_audit: [
        { id: "1", action: "agent.revoke", target_type: "agent", target_id: "owned", created_at: at },
        { id: "2", action: "agent.update", target_id: "owned", metadata: { rotated: true, from: "grace", previous_valid_until: at } },
        { id: "3", action: "agent.revoke", target_type: "agent", target_id: "unowned", created_at: at },
        { id: "4", action: "agent.update", target_id: "unowned", metadata: { rotated: true, from: "unproved-grace", previous_valid_until: at } },
        { id: "5", action: "agent.revoke", target_type: "agent", target_id: "deleted", created_at: at },
        ...[false, true].map((all, i) => ({ id: `d${i}`, action: "agent.delegation_revoke", target_type: "agent", target_id: "owned", created_at: at,
          metadata: { all, jti: "jti-0000000000000001", valid_after: at, passports: ["current", "grace", "unproved"] } })),
      ],
      passport_tombstones: [{ id: "t", passport_pubkey: "buried", not_valid_after: at }],
      delegation_tombstones: [{ id: "t", passport_pubkey: "buried", jti: "jti-0000000000000001", revoked_at: at }],
      delegation_watermark_tombstones: [{ id: "t", passport_pubkey: "buried", valid_after: at }],
    };
    expect(await load({ cap: 1 })).toEqual({
      ok: true,
      entries: ["buried", "current", "grace"].map(id => ({ id, notValidAfter: at })),
      delegations: ["buried", "current", "grace"].map(id => ({ id, jti: "jti-0000000000000001", notValidAfter: at })),
      delegationWatermarks: ["buried", "current", "grace"].map(id => ({ id, issuedAtOrBefore: at, notValidAfter: at })),
    });
  });

  it("fails closed if a later ownership batch fails", async () => {
    let ends = 0;
    const result = await load({ cap: 1_000,
      onRead: r => { if (r.table === "agents" && r.rows.length === 0) ends++; },
      beforeRead: (_n, table) => table === "agents" && ends === 1 ? "fail" : undefined,
    });
    expect(result.ok).toBe(false);
    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });
});
