#!/usr/bin/env node
// Run from the database operator's machine. psql connects with DATABASE_URL when
// it is set (the same variable as `npm run migrate`), otherwise with the standard
// PG* settings (including PGSERVICE / PGPASSFILE). The URL's password goes to psql
// through PGPASSWORD, never through its arguments.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, linkSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { splitDatabaseUrl } from "./pg-url.mjs";

const role = "set local role service_role";
const frozen = `select jsonb_build_object('root', translate(rtrim(encode(root, 'base64'), '='), '+/', '-_'),
  'leaf_count', leaf_count, 'cutover', cutover) from public.archive_freeze_state`;

function psql(sql, output = "pipe") {
  const connection = process.env.DATABASE_URL ? splitDatabaseUrl(process.env.DATABASE_URL) : null;
  const target = connection ? [connection.url] : [];
  const env = connection?.password ? { ...process.env, PGPASSWORD: connection.password } : process.env;
  const result = spawnSync("psql", ["-X", "-w", "-Atq", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-c", role, "-c", sql, ...target], {
    encoding: "utf8", stdio: ["ignore", output, "inherit"], env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Archive database operation failed.");
  return result.stdout;
}

function exportLeaves(file) {
  // Stage beside the destination so link publishes the complete CSV without
  // overwriting an existing file or leaving a partial public artifact.
  const staging = mkdtempSync(join(dirname(file), ".archive-export-"));
  const csv = join(staging, "leaves.csv");
  try {
    const fd = openSync(csv, "wx", 0o644);
    try {
      psql(`copy (select jws_sha256, encode(leaf_hash, 'hex') as leaf_hash, leaf_index
        from public.archive_leaves order by leaf_index) to stdout with (format csv, header true)`, fd);
    } finally {
      closeSync(fd);
    }
    linkSync(csv, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function main() {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean" }, export: { type: "boolean" }, out: { type: "string" },
  } });
  const dryRun = values["dry-run"];
  if ((dryRun && (values.export || values.out !== undefined)) || (!dryRun && !values.out)) {
    throw new Error("Usage: node scripts/archive-freeze.mjs --dry-run | [--export] --out <new CSV file>");
  }
  const file = dryRun ? null : resolve(values.out);
  if (file && (!existsSync(dirname(file)) || existsSync(file))) {
    throw new Error("Output must be a new file in an existing directory.");
  }
  const summary = psql(values.export ? frozen : `select public.archive_freeze(${dryRun ? "true" : "false"})`).trim();
  if (!summary) throw new Error("Archive has not been frozen.");
  process.stdout.write(JSON.stringify(JSON.parse(summary)) + "\n");
  if (file) exportLeaves(file);
}

try {
  main();
} catch (error) {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
}
