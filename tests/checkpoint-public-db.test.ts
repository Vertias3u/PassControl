import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { merkleLeaf, merkleProof, merkleRoot } from "@/lib/merkle";

it("publishes only committed paths for all sources, including after source deletion", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create table agent_logs (id uuid primary key, created_at timestamptz, receipt text);
      create table standing_things (id uuid primary key, created_at timestamptz, ending_receipt text);
      create table mandate_acts (id uuid primary key, created_at timestamptz, answer jsonb);
      grant select on standing_things, mandate_acts to service_role;
    `);
    await db.exec(readFileSync("db/migrations/0126_checkpoints.sql", "utf8"));
    const ids = Array.from({ length: 6 }, (_, i) => `01234567-89ab-4cde-8fed-0123456789a${i}`);
    const rows = ids.map((_, i) => `ffffffff-ffff-4fff-8fff-fffffffffff${i}`);
    const tokens = ids.map(jti => `e30.${Buffer.from(JSON.stringify({ jti })).toString("base64url")}.AA`);
    const types = ["agent_logs", "standing_things", "mandate_acts", "agent_logs", "mandate_acts", "mandate_acts"];
    for (let i = 0; i < ids.length; ++i) {
      await db.query(`insert into ${types[i]} values ($1,$2,$3)`, [
        rows[i], `2026-01-01T04:0${i}:00Z`,
        types[i] === "mandate_acts" ? JSON.stringify({ receipt: tokens[i] }) : tokens[i],
      ]);
    }
    const leaves = tokens.map(merkleLeaf);
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
    const prepare = async (hour: string) => (await db.query<{ batch: { rows: unknown[] } }>(
      "select checkpoint_prepare($1) batch", [hour])).rows[0]!.batch;
    const commit = async (seq: number, hour: string, root: Uint8Array, batch: { rows: unknown[] }) =>
      db.query("select checkpoint_commit($1,$2,$3,$4,$2,$5)", [seq, hour, "sealed", hex(root), JSON.stringify(batch.rows)]);
    const proof = async (id: string) => (await db.query<{ proof: unknown }>(
      "select checkpoint_public_inclusion($1) proof", [id])).rows[0]!.proof;

    const first = "2026-01-01T04:01:00Z";
    const second = "2026-01-01T05:00:00Z";
    await db.exec("set role service_role");
    await commit(0, first, leaves[0]!, await prepare(first));
    expect(await proof(ids[0]!)).toEqual({ seq: 0, leaf_index: 0, tree_size: 1, proof: [] });
    expect(await proof(ids[1]!)).toBeNull();

    const pending = await prepare(second);
    await db.exec("reset role");
    // The receipt ID remains usable when a source disappears between prepare and commit.
    await db.query("delete from mandate_acts where id=$1", [rows[5]]);
    await db.exec("set role service_role");
    await commit(1, second, merkleRoot(leaves.slice(1))!, pending);
    for (let i = 1; i < ids.length; ++i) {
      expect(await proof(ids[i]!)).toEqual({
        seq: 1, leaf_index: i - 1, tree_size: 5, proof: merkleProof(leaves.slice(1), i - 1).map(step => hex(step.hash)),
      });
      expect(await proof(rows[i]!)).toBeNull();
    }
    expect((await db.query("select checkpoint_public_page(-1) page")).rows[0]).toEqual({
      page: [{ seq: 0, jws: "sealed" }, { seq: 1, jws: "sealed" }],
    });
    await db.exec("reset role; set role anon");
    await expect(proof(ids[0]!)).rejects.toThrow("permission denied");
    await expect(db.query("select * from checkpoint_receipt_ids")).rejects.toThrow("permission denied");
  } finally {
    await db.close();
  }
}, 15_000);
