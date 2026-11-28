import { execFileSync } from 'node:child_process';
import { it } from 'vitest';
import { databaseGate } from './database-gate';

const container = process.env.TEST_DB_CONTAINER ?? 'supabase_db_PassControl';

// Same local Docker/psql boundary as proved-keys-only.db.test.ts. Never connects
// to a hosted project. Fixture callers put all writes inside BEGIN/ROLLBACK.
export function psql(sql: string): string {
  return execFileSync('docker', ['exec', '-i', container, 'psql', '-U', 'postgres',
    '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qtA'], {
    input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 15_000,
  });
}

let reachable = false;
try { psql('select 1'); reachable = true; } catch { /* databaseGate reports absence */ }
export const databaseIt = databaseGate({ reachable, target: `${container}/postgres` }) ? it : it.skip;

export function jsonRows<T>(sql: string): T[] {
  return psql(sql).trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as T);
}
