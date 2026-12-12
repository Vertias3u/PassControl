#!/usr/bin/env node
// Split a postgres connection URL into the URL without its password and the
// password itself, so psql gets the password through PGPASSWORD (its own
// environment) instead of its arguments, which every local process can read.
//   node scripts/pg-url.mjs url       -> prints $DATABASE_URL without the password
//   node scripts/pg-url.mjs password  -> prints the decoded password (for $(...))
import { fileURLToPath } from "node:url";

export function splitDatabaseUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("DATABASE_URL is not a postgres connection URL."); }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error("DATABASE_URL is not a postgres connection URL.");
  }
  const password = decodeURIComponent(parsed.password);
  parsed.password = "";
  return { url: parsed.href, password };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const part = process.argv[2];
  try {
    if (part !== "url" && part !== "password") throw new Error("Usage: node scripts/pg-url.mjs url|password");
    process.stdout.write(splitDatabaseUrl(process.env.DATABASE_URL ?? "")[part]);
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  }
}
