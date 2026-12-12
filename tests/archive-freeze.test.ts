import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { merkleLeaf, merkleRoot, merkleProof } from "@/lib/merkle";

const sources = [
  ["agent_logs", "receipt"],
  ["mandate_acts", "answer"],
  ["receipt_statements", "statement"],
  ["session_seals", "seal"],
  ["standing_things", "ending_receipt"],
] as const;
const artifact = (body: string, alg = "EdDSA") =>
  Buffer.from(JSON.stringify({ alg })).toString("base64url") + "." + Buffer.from(body).toString("base64url") + ".c2ln";
const ordered = ["first", "tie", ...sources.map(([name]) => name)].map(name => artifact(name));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

it("dry runs the five ledgers, freezes once, and serves the same proof after owner deletion", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create table owners (id int primary key);
      insert into owners values (1), (2);
      ${sources.map(([table, col]) => `create table ${table} (
        id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(),
        owner_id int references owners on delete cascade, ${col} ${col === "answer" ? "jsonb" : "text"});
        grant select on ${table} to service_role;`).join("\n")}
    `);
    for (const [table, col] of [...sources].reverse()) {
      const token = artifact(table);
      await db.query(`insert into ${table} (owner_id, ${col}) values ($1,$2)`,
        [table === "mandate_acts" ? 2 : 1, col === "answer" ? JSON.stringify({ receipt: token }) : token]);
    }
    await db.query(`insert into agent_logs (id, created_at, receipt) values
      ('00000000-0000-0000-0000-000000000002', '2000-01-01', $2),
      ('00000000-0000-0000-0000-000000000001', '2000-01-01', $1),
      ('00000000-0000-0000-0000-000000000003', '2000-01-02', $1),
      ('00000000-0000-0000-0000-000000000004', '2000-01-02', $3)`, [...ordered.slice(0, 2), artifact("pq", "ML-DSA-44")]);

    await db.exec(readFileSync("db/migrations/0127_archive_seal.sql", "utf8"));
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      for (const name of ["archive_leaves", "archive_nodes", "archive_freeze_state"]) {
        await expect(db.query(`select * from ${name}`)).rejects.toThrow(/permission denied/);
      }
      await expect(db.query("select archive_freeze(true)")).rejects.toThrow(/permission denied/);
      await expect(db.query("select archive_public_inclusion($1)", [digest(ordered[0]!)])).rejects.toThrow(/permission denied/);
      await db.exec("reset role");
    }
    const leaves = ordered.map(merkleLeaf);
    const root = Buffer.from(merkleRoot(leaves)!).toString("base64url");
    await db.exec("set role service_role");
    const metadata = async (dry: boolean) => (await db.query("select archive_freeze($1) as info", [dry])).rows[0];
    const expected = { info: { root, leaf_count: ordered.length, cutover: expect.any(Number) } };
    expect(await metadata(true)).toMatchObject(expected);
    expect((await db.query("select count(*)::int as n from archive_leaves")).rows).toEqual([{ n: 0 }]);
    expect((await db.query("select archive_public_inclusion($1) as p", [digest(ordered[0]!)])).rows).toEqual([{ p: null }]);
    expect(await metadata(false)).toMatchObject(expected);
    expect((await db.query("select jws_sha256, encode(leaf_hash, 'hex') as leaf_hash, leaf_index::int from archive_leaves order by leaf_index")).rows)
      .toEqual(ordered.map((token, index) => ({ jws_sha256: digest(token), leaf_hash: hex(leaves[index]!), leaf_index: index })));
    await expect(metadata(false)).rejects.toThrow(/already frozen/);
    await expect(metadata(true)).rejects.toThrow(/already frozen/);

    await db.exec("reset role; delete from owners where id = 2; set role service_role");
    for (const [index, token] of ordered.entries()) {
      expect((await db.query("select archive_public_inclusion($1) as p", [digest(token)])).rows).toEqual([{
        p: { leaf_index: index, leaf_count: ordered.length, proof: merkleProof(leaves, index).map(step => hex(step.hash)) },
      }]);
    }
    expect((await db.query("select archive_public_inclusion($1) as p", [digest("absent")])).rows).toEqual([{ p: null }]);
  } finally {
    await db.close();
  }
}, 15_000);

it("freezes an empty Core archive once with a null root", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create table agent_logs (id uuid primary key, created_at timestamptz not null, receipt text);
    `);
    await db.exec(readFileSync("db/migrations/0127_archive_seal.sql", "utf8"));
    await db.exec("set role service_role");
    const result = await db.query("select archive_freeze(false) as info");
    expect(result.rows).toEqual([{ info: { root: null, leaf_count: 0, cutover: expect.any(Number) } }]);
    await expect(db.query("delete from archive_freeze_state")).rejects.toThrow(/permission denied/);
    await expect(db.query("select archive_freeze(false)")).rejects.toThrow(/already frozen/);
    expect((await db.query("select archive_public_inclusion($1) as proof", [digest("absent")])).rows)
      .toEqual([{ proof: null }]);
  } finally {
    await db.close();
  }
}, 15_000);
