import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const migration = new URL('../db/migrations/0123_pq_passports_and_passes.sql', import.meta.url);

it('checks new passport writes and preserves unvalidated log and tombstone history', () => {
  const sql = readFileSync(migration, 'utf8');
  for (const column of ['passport_pubkey', 'previous_passport_pubkey', 'restored_passport_pubkey']) {
    expect(sql).toContain(`constraint agents_${column}_format check (${column} ~ '^(slh1\\.)?[A-Za-z0-9_-]{43}$')`);
  }
  for (const [table, column] of [
    ['agent_logs', 'passport_id'], ['agent_logs', 'delegation_actor'],
    ['passport_tombstones', 'passport_pubkey'], ['delegation_tombstones', 'passport_pubkey'],
    ['delegation_watermark_tombstones', 'passport_pubkey'],
  ]) {
    expect(sql).toContain(`constraint ${table}_${column}_format check (${column} ~ '^(slh1\\.)?[A-Za-z0-9_-]{43}$') not valid`);
  }
});

it('declares RLS for each pass table with no account link on the retained certificates', () => {
  const sql = readFileSync(migration, 'utf8');
  for (const table of ['agent_passes', 'pass_revocations', 'pass_tombstones']) {
    expect(sql).toContain(`alter table public.${table} enable row level security`);
  }
  const definition = sql.match(/create table public\.pass_tombstones \(([\s\S]*?)\n\);/)?.[1];
  expect(definition).toBeDefined();
  expect(definition).not.toMatch(/\b(user_id|agent_id|references)\b/);
});
