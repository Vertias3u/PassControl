import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bytesToBase64url } from "@/lib/encoding";
import { merkleLeaf, merkleProof, merkleRoot, verifyIndexedMerkleProof } from "@/lib/merkle";
import {
  ROOT_ALG, acceptInstanceKey, certifyInstanceKey, instanceKeyFromSeed, jwkToPublicKey, verifySignature,
} from "@/lib/crypto/pq";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), eval: vi.fn(), set: vi.fn() }));
vi.mock("@/lib/state/redis", () => ({ redis: () => mocks }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => mocks }));
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));

const originalNow = Date.now;
let now = Date.parse("2026-01-01T04:00:01Z");
const h = "2026-01-01T04:00:00.000Z";
const issuer = "https://checkpoints.example";
const checkpointSeed = bytesToBase64url(new Uint8Array(48).fill(1));
const rootSeed = bytesToBase64url(new Uint8Array(48).fill(2));
const receiptSeed = bytesToBase64url(new Uint8Array(32).fill(3));
const db = new PGlite();
const marks = new Map<string, number>();
type Prepared = { seq: number; prev_jws: string | null; rows: { source: string; row_id: string; leaf_hash: string }[] };
const prepare = (hour: string) => db.query<{ value: Prepared | null }>("select checkpoint_prepare($1) as value", [hour]);
const commit = (args: Record<string, unknown>) => db.query<{ value: boolean }>(
  "select checkpoint_commit($1,$2,$3,$4,$5,$6) as value",
  [args.p_seq, args.p_covered_until, args.p_jws, args.p_root, args.p_built_at, JSON.stringify(args.p_rows)]
);
const loadBuilder = () => import("@/lib/checkpoints/build");
const loadRoute = () => import("@/app/api/checkpoints/build/route");

function installMocks() {
  marks.clear();
  mocks.eval.mockReset().mockImplementation(async (_script, keys: string[]) =>
    keys[0] === "checkpoint:build" ? 1 : marks.has(keys[0]!) || marks.has(keys[1]!) ? "done" : "claimed");
  mocks.set.mockReset().mockImplementation(async (key, value) => { marks.set(key, value); return "OK"; });
  mocks.rpc.mockReset().mockImplementation(async (name, args) => {
    const result = name === "checkpoint_prepare" ? await prepare(args.p_hour) : await commit(args);
    return { data: result.rows[0]!.value, error: null };
  });
}

it("admits a lazy read and checks its hour markers in one Redis operation", async () => {
  vi.stubEnv("CHECKPOINT_SIGNING_KEY", checkpointSeed);
  try {
    const { sealPendingHourIfDue } = await loadBuilder();
    mocks.eval.mockReset().mockResolvedValue("done");
    mocks.rpc.mockClear();
    const admission = { key: "checkpoint-read:203.0.113.1", limit: 60, windowSeconds: 60 };
    expect(await sealPendingHourIfDue(admission)).toEqual({ success: true });
    expect(mocks.eval).toHaveBeenCalledTimes(1);
    const [script, keys, args] = mocks.eval.mock.calls[0]!;
    expect(script.match(/redis.call\('MGET'/g)).toHaveLength(1);
    expect(keys.at(-1)).toBe("ratelimit:checkpoint-read:203.0.113.1");
    expect(args.slice(1)).toEqual(["60", "60"]);
    expect(mocks.rpc).not.toHaveBeenCalled();

    mocks.eval.mockResolvedValueOnce("limited");
    expect(await sealPendingHourIfDue(admission)).toMatchObject({ success: false });
    mocks.eval.mockRejectedValueOnce(new Error("Redis unavailable"));
    expect(await sealPendingHourIfDue(admission)).toEqual({ success: false, unreadable: true });
    expect(mocks.rpc).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("skips the build trigger and lazy builder when the signing key is absent", async () => {
  vi.stubEnv("CHECKPOINT_SIGNING_KEY", "");
  mocks.eval.mockReset().mockResolvedValue("claimed");
  mocks.rpc.mockReset().mockResolvedValue({ data: null, error: null });
  try {
    const { POST } = await loadRoute();
    const { sealPendingHourIfDue } = await loadBuilder();
    expect((await POST(new Request(issuer + "/api/checkpoints/build", { method: "POST" }))).status).toBe(503);
    expect(await sealPendingHourIfDue()).toBeNull();
    expect(mocks.rpc).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("checkpoint failure cooldown", () => {
  it.each(["prepare", "sign", "commit"])("backs off after %s fails across trigger and lazy callers", async (failure) => {
    vi.stubEnv("PASSCONTROL_ISSUER", issuer);
    vi.stubEnv("CHECKPOINT_SIGNING_KEY", checkpointSeed);
    let cooldownUntil = 0;
    let elapsed = 0;
    const signer = await import("@/lib/crypto/checkpoint-signer");
    const sign = vi.spyOn(signer, "signCheckpoint").mockResolvedValue("signed");
    if (failure === "sign") sign.mockRejectedValue(new Error("sign failed"));
    mocks.eval.mockReset().mockImplementation(async (script: string, keys: string[], args: string[]) => {
      if (keys[0] === "checkpoint:build") {
        if (keys[1] === "checkpoint:backoff" && args[1] === "120" &&
            script.includes("redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])")) cooldownUntil = elapsed + 120;
        return 1;
      }
      return keys[3] === "checkpoint:backoff" && elapsed < cooldownUntil &&
        script.includes("if state[4] then return 'backoff' end") ? "backoff" : "claimed";
    });
    mocks.rpc.mockReset().mockImplementation(async (name: string) => {
      if (name === "checkpoint_prepare") return failure === "prepare" ? { error: "prepare failed" } : {
        data: { seq: 0, prev_jws: null, rows: [{ leaf_hash: "ab".repeat(32) }] },
      };
      return { error: "commit failed" };
    });
    try {
      const { buildCheckpoint, sealPendingHourIfDue } = await loadBuilder();
      const admission = { key: "checkpoint-read:203.0.113.1", limit: 60, windowSeconds: 60 };
      expect(await buildCheckpoint("203.0.113.2")).toMatchObject({ status: 503 });
      const calls = mocks.rpc.mock.calls.length;
      const signCalls = sign.mock.calls.length;
      elapsed = 119;
      expect(await buildCheckpoint("203.0.113.3")).toMatchObject({ status: 503 });
      expect(await sealPendingHourIfDue(admission)).toEqual({ success: true });
      expect(mocks.rpc).toHaveBeenCalledTimes(calls);
      expect(sign).toHaveBeenCalledTimes(signCalls);
      elapsed = 120;
      await buildCheckpoint("203.0.113.3");
      expect(mocks.rpc).toHaveBeenCalledTimes(calls * 2);
    } finally {
      sign.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

it("clamps the signed and committed build time after a backward clock step", async () => {
  vi.stubEnv("PASSCONTROL_ISSUER", issuer);
  vi.stubEnv("CHECKPOINT_SIGNING_KEY", checkpointSeed);
  const { buildCheckpoint } = await loadBuilder();
  const clock = vi.spyOn(Date, "now").mockReturnValueOnce(Date.parse(h) + 10).mockReturnValue(Date.parse(h) - 10);
  const sign = vi.spyOn(await import("@/lib/crypto/checkpoint-signer"), "signCheckpoint").mockResolvedValue("signed");
  mocks.eval.mockReset().mockResolvedValue("claimed");
  mocks.set.mockReset().mockResolvedValue("OK");
  mocks.rpc.mockReset()
    .mockResolvedValueOnce({ data: { seq: 0, prev_jws: null, rows: [{ leaf_hash: "ab".repeat(32) }] } })
    .mockResolvedValueOnce({ data: true });
  try {
    expect(await buildCheckpoint()).toEqual({ sealed: 0, status: 200 });
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ built_at: Date.parse(h) / 1000 }));
    expect(mocks.rpc).toHaveBeenLastCalledWith("checkpoint_commit", expect.objectContaining({ p_built_at: h }));
  } finally {
    clock.mockRestore();
    sign.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("checks indexed proofs, including promotions, bounds, and exact proof length", () => {
  const leaves = ["a", "b", "c", "d", "e"].map(merkleLeaf);
  const root = merkleRoot(leaves)!;
  const proof = merkleProof(leaves, 4);
  expect(verifyIndexedMerkleProof(leaves[4]!, 4, 5, proof, root)).toBe(true);
  expect(verifyIndexedMerkleProof(leaves[0]!, 4, 5, proof, root)).toBe(false);
  expect(verifyIndexedMerkleProof(leaves[4]!, 3, 5, proof, root)).toBe(false);
  expect(verifyIndexedMerkleProof(leaves[4]!, 5, 5, proof, root)).toBe(false);
  expect(verifyIndexedMerkleProof(leaves[4]!, 4, 5, [...proof, ...proof], root)).toBe(false);
  expect(verifyIndexedMerkleProof(leaves[4]!, 4, 5, [], root)).toBe(false);
  expect(verifyIndexedMerkleProof(leaves[4]!, 4, 5, Array(100).fill(proof[0]), root)).toBe(false);
  expect(verifyIndexedMerkleProof(leaves[4]!, 4, 5, [{ ...proof[0]!, hash: new Uint8Array(31) }], root)).toBe(false);
  const relabeled = [{ ...proof[0]!, right: true }];
  expect(verifyIndexedMerkleProof(leaves[4]!, 4, 5, relabeled, root)).toBe(true);
});

describe("checkpoint builder and storage", () => {
  // The fixtures use the production columns read by the invoker functions.
  beforeAll(async () => {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create table agent_logs (id uuid primary key default gen_random_uuid(), created_at timestamptz, receipt text);
      create table standing_things (id uuid primary key default gen_random_uuid(), created_at timestamptz, ending_receipt text);
      create table mandate_acts (id uuid primary key default gen_random_uuid(), created_at timestamptz, answer jsonb);
      grant select, insert on agent_logs, standing_things, mandate_acts to service_role;
    `);
    await db.exec(readFileSync(new URL("../db/migrations/0126_checkpoints.sql", import.meta.url), "utf8"));
    await db.exec("set role service_role");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    Date.now = originalNow;
    await db.close();
  });

  it("seals all three sources, checks SQL hash parity and key use, and makes trigger retries read-only", async () => {
    Date.now = () => now;
    const root = instanceKeyFromSeed("checkpoint", rootSeed);
    const checkpoint = instanceKeyFromSeed("checkpoint", checkpointSeed);
    const receipt = instanceKeyFromSeed("instance", receiptSeed);
    const nbf = now / 1000 - 3600;
    const exp = nbf + 400 * 86400;
    const entries = [checkpoint, receipt].map((key, index) => {
      const use = index === 0 ? "checkpoint" : "instance";
      const certificate = certifyInstanceKey({ rootSeed, issuer, key: key.key, use, nbf });
      return { ...key.key, kid: key.thumbprint, use, nbf, exp, certificate, retired_at: null };
    });
    vi.stubEnv("PASSCONTROL_ISSUER", issuer);
    vi.stubEnv("CHECKPOINT_SIGNING_KEY", checkpointSeed);
    vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", receiptSeed);
    vi.stubEnv("INSTANCE_ROOT_THUMBPRINT", root.thumbprint);
    mocks.from.mockReturnValue({ select: () => ({ order: () => ({ abortSignal: () => ({
      data: [...entries, { ...root.key, kid: root.thumbprint, use: "root", certificate: null }],
      error: null,
    }) }) }) });

    await db.exec(`
      insert into agent_logs (created_at, receipt) values ('2026-01-01T03:01Z', 'a.b.c'), ('2026-01-01T03:01Z', null);
      insert into standing_things (created_at, ending_receipt) values ('2026-01-01T03:02Z', 'd.é.f');
      insert into mandate_acts (created_at, answer) values ('2026-01-01T03:01Z', '{"receipt":"g.h.i"}');
    `);
    const prepared = (await prepare(h)).rows[0]!.value!;
    const leaves = ["a.b.c", "g.h.i", "d.é.f"].map(merkleLeaf);
    expect(prepared.rows.map(row => row.leaf_hash)).toEqual(leaves.map(hash => Buffer.from(hash).toString("hex")));
    installMocks();

    // Simulate two workers both acquiring the lease and preparing before either commits.
    let arrived = 0;
    let release!: () => void;
    const bothPrepared = new Promise<void>(resolve => { release = resolve; });
    const prepareRpc = mocks.rpc.getMockImplementation()!;
    mocks.rpc.mockImplementation(async (name, args) => {
      const result = await prepareRpc(name, args);
      if (name === "checkpoint_prepare") {
        if (++arrived === 2) release();
        await bothPrepared;
      }
      return result;
    });
    const { POST } = await loadRoute();
    const trigger = () => POST(new Request(issuer + "/api/checkpoints/build", { method: "POST" }));
    const outcomes = await Promise.all([trigger(), trigger()].map(async r => (await (await r).json()).sealed));
    expect(outcomes).toContain(0);
    expect(outcomes).toContain(null);
    const stored = await db.query<{ seq: number; jws: string; root: string }>(
      "select seq::int, jws, encode(root, 'hex') as root from checkpoints");
    expect(stored.rows).toHaveLength(1);
    const [header, payload, signature] = stored.rows[0]!.jws.split(".");
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
    const publicRoot = { ...root.key, kid: root.thumbprint, pc_use: "root" };
    const options = { rootKey: { ...root.key, alg: ROOT_ALG }, rootThumbprint: root.thumbprint, issuer, use: "checkpoint" as const, at: claims.built_at };
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: ROOT_ALG, typ: "passcontrol-checkpoint+jws", kid: checkpoint.thumbprint,
    });
    const expectedRoot = merkleRoot(leaves)!;
    expect(stored.rows[0]!.root).toBe(Buffer.from(expectedRoot).toString("hex"));
    expect(claims).toEqual({ v: 1, iss: issuer, seq: 0, prev: null, tree_size: 3,
      root: bytesToBase64url(expectedRoot), covered_until: Date.parse(h) / 1000, built_at: now / 1000 });
    const signed = Buffer.from(header + "." + payload);
    expect(verifySignature(ROOT_ALG, jwkToPublicKey(checkpoint.key)!, signed, Buffer.from(signature!, "base64url"))).toBe(true);
    expect(verifySignature(ROOT_ALG, jwkToPublicKey(root.key)!, signed, Buffer.from(signature!, "base64url"))).toBe(false);
    expect(verifySignature(receipt.key.alg, jwkToPublicKey(receipt.key)!, signed, Buffer.from(signature!, "base64url"))).toBe(false);
    const jwks = entries.map(({ kid, certificate, kty, alg, pub, use }) => ({
      kid, pc_cert: certificate, kty, alg, pub, use: "sig",
      ...(use === "checkpoint" ? { pc_use: "checkpoint" } : {}),
    }));
    expect(acceptInstanceKey(jwks[0], options).ok).toBe(true);
    expect(acceptInstanceKey(jwks[1], options).ok).toBe(false);
    expect(acceptInstanceKey(publicRoot, options).ok).toBe(false);
    expect(acceptInstanceKey(jwks[0], { ...options, use: "instance" }).ok).toBe(false);

    mocks.rpc.mockClear();
    mocks.eval.mockClear();
    expect(await (await trigger()).json()).toEqual({ sealed: null });
    expect(mocks.eval).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.eval.mockRejectedValueOnce(new Error("Redis unavailable"));
    const refused = await trigger();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ sealed: null });
    mocks.eval.mockResolvedValueOnce("limited");
    expect((await trigger()).status).toBe(429);
    expect(mocks.rpc).not.toHaveBeenCalled();

    // This backdated row becomes visible after H has committed.
    await db.exec("insert into agent_logs (created_at, receipt) values ('2026-01-01T03:01Z', 'late')");
    expect((await prepare(h)).rows[0]!.value).toBeNull();
    installMocks();
    now += 3600_000;
    const { sealPendingHourIfDue } = await loadBuilder();
    expect(await sealPendingHourIfDue()).toBe(1);
    expect((await db.query("select checkpoint_seq::int, count(*)::int from checkpoint_leaves group by checkpoint_seq order by checkpoint_seq")).rows)
      .toEqual([{ checkpoint_seq: 0, count: 3 }, { checkpoint_seq: 1, count: 1 }]);
    const chained = (await db.query<{ jws: string }>("select jws from checkpoints where seq=1")).rows[0]!.jws;
    const digest = await crypto.subtle.digest("SHA-256", Buffer.from(stored.rows[0]!.jws));
    expect(JSON.parse(Buffer.from(chained.split(".")[1]!, "base64url").toString()).prev).toBe(bytesToBase64url(new Uint8Array(digest)));

    now += 3600_000;
    expect(await sealPendingHourIfDue()).toBeNull();
    expect(marks.has("checkpoint:empty:2026-01-01T06:00:00.000Z")).toBe(true);
    expect((await db.query("select seq::int from checkpoints order by seq")).rows).toEqual([{ seq: 0 }, { seq: 1 }]);
  }, 30_000);

  it("rate-limits on the platform IP and shares a fallback bucket for untrusted forwarding", async () => {
    installMocks();
    mocks.eval.mockResolvedValue("limited");
    const { POST } = await loadRoute();
    const headers = { "x-forwarded-for": "198.51.100.55" };
    const request = (extra: Record<string, string> = {}) => new Request(issuer + "/api/checkpoints/build", {
      method: "POST", headers: { ...headers, ...extra },
    });
    vi.stubEnv("PASSCONTROL_TRUST_CF_CONNECTING_IP", "");
    vi.stubEnv("VERCEL", "");
    expect((await POST(request())).status).toBe(429);
    expect(mocks.eval.mock.calls.at(-1)?.[1]).toContain("ratelimit:checkpoint-build:unknown");

    vi.stubEnv("VERCEL", "1");
    expect((await POST(request({ "x-vercel-forwarded-for": "203.0.113.8" }))).status).toBe(429);
    expect(mocks.eval.mock.calls.at(-1)?.[1]).toContain("ratelimit:checkpoint-build:203.0.113.8");
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("rolls back a root mismatch and locks down invoker RPCs and both tables", async () => {
    await db.exec("insert into agent_logs (created_at, receipt) values ('2026-01-01T05:01Z', 'bad-root')");
    const hour = "2026-01-01T07:00:00.000Z";
    const snapshot = (await prepare(hour)).rows[0]!.value!;
    await expect(commit({ p_seq: snapshot.seq, p_covered_until: hour, p_jws: "unused",
      p_root: "00".repeat(32), p_built_at: hour, p_rows: snapshot.rows })).rejects.toThrow(/checkpoint_root_mismatch/);
    expect((await prepare(hour)).rows[0]!.value).toEqual(snapshot);
    await db.exec("reset role");
    try {
      for (const role of ["anon", "authenticated"]) {
        await db.exec(`set role ${role}`);
        await expect(prepare(hour)).rejects.toThrow(/permission denied/);
        await expect(commit({ p_seq: snapshot.seq, p_covered_until: hour, p_jws: "unused",
          p_root: "00".repeat(32), p_built_at: hour, p_rows: snapshot.rows })).rejects.toThrow(/permission denied/);
        await expect(db.query("select * from checkpoints")).rejects.toThrow(/permission denied/);
        await expect(db.query("select * from checkpoint_leaves")).rejects.toThrow(/permission denied/);
        await db.exec("reset role");
      }
      expect((await db.query("select relrowsecurity from pg_class where oid in ('checkpoints'::regclass, 'checkpoint_leaves'::regclass)")).rows)
        .toEqual([{ relrowsecurity: true }, { relrowsecurity: true }]);
      expect((await db.query("select prosecdef from pg_proc where proname in ('checkpoint_prepare', 'checkpoint_commit')")).rows)
        .toEqual([{ prosecdef: false }, { prosecdef: false }]);
    } finally {
      await db.exec("set role service_role");
    }
  });

  it("indexes each eligible source by creation time", async () => {
    const { rows } = await db.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = 'public' and tablename in ('agent_logs', 'mandate_acts', 'standing_things')"
    );
    for (const [table, predicate] of [
      ["agent_logs", "receipt IS NOT NULL"],
      ["standing_things", "ending_receipt IS NOT NULL"],
      ["mandate_acts", "jsonb_typeof"],
    ]) {
      expect(rows.map(row => row.indexdef)).toContainEqual(
        expect.stringMatching(new RegExp(`ON public.${table} USING btree \\(created_at[^)]*\\) WHERE .*?${predicate}`))
      );
    }
  });

  it("rejects a checkpoint built before its coverage boundary", async () => {
    await db.exec("begin");
    try {
      await expect(db.query(
        "insert into checkpoints values (2, $1, 'signed', decode(repeat('ab', 32), 'hex'), 1, $2)",
        ["2026-01-01T07:00:00Z", "2026-01-01T06:59:59Z"]
      )).rejects.toMatchObject({ code: "23514" });
    } finally {
      await db.exec("rollback");
    }
  });

  it("caps the oldest rows across sources and seals overflow in the following hour", async () => {
    await db.exec("begin");
    try {
      await db.exec(`
        insert into agent_logs (created_at, receipt)
          select '2026-01-01T04:05Z', 'a.b.c' from generate_series(1, 4498);
        insert into mandate_acts (id, created_at, answer)
          values ('00000000-0000-4000-8000-000000000001', '2026-01-01T04:05Z', '{"receipt":"d.e.f"}'),
                 ('00000000-0000-4000-8000-000000000002', '2026-01-01T04:05Z', '{"receipt":"d.e.g"}'),
                 ('00000000-0000-4000-8000-000000000003', '2026-01-01T04:05Z', '{"receipt":"d.e.h"}');
        insert into standing_things (created_at, ending_receipt) values ('2026-01-01T04:05Z', 'g.h.i');
      `);
      const firstHour = "2026-01-01T07:00:00Z";
      const first = (await prepare(firstHour)).rows[0]!.value!;
      expect(first.rows).toHaveLength(4500);
      expect(first.rows.slice(-2).map(row => row.row_id)).toEqual([
        "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002",
      ]);
      const root = merkleRoot(first.rows.map(row => Buffer.from(row.leaf_hash, "hex")))!;
      const payload = { p_seq: first.seq, p_covered_until: firstHour, p_built_at: firstHour,
        p_jws: "a".repeat(16_384), p_root: Buffer.from(root).toString("hex"), p_rows: first.rows };
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(1_000_000);
      expect((await commit(payload)).rows[0]!.value).toBe(true);
      expect((await prepare(firstHour)).rows[0]!.value).toBeNull();
      const second = (await prepare("2026-01-01T08:00:00Z")).rows[0]!.value!;
      expect(second.rows.map(row => row.source)).toEqual(["mandate_acts", "standing_things", "agent_logs"]);
      expect(second.rows[0]!.row_id).toBe("00000000-0000-4000-8000-000000000003");
    } finally {
      await db.exec("rollback");
    }
  });

  it("prepares on self-host without the optional receipt ledgers or cron extensions", async () => {
    await db.exec("reset role");
    try {
      await db.exec("drop table standing_things, mandate_acts");
    } finally {
      await db.exec("set role service_role");
    }
    const prepared = (await prepare("2026-01-01T08:00:00.000Z")).rows[0]!.value!;
    expect(prepared.rows.map(row => row.source)).toEqual(["agent_logs"]);
  });

});
