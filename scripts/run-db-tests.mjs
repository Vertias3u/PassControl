#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

export function databaseEnvironment(containers, base) {
  const selected = base.TEST_DB_CONTAINER ?? (containers.length === 1 ? containers[0] : undefined);
  if (!selected) throw new Error(containers.length ?
    'Multiple Supabase database containers; set TEST_DB_CONTAINER explicitly.' :
    'No Supabase database container. Start and migrate the local stack; database gate FAILED.');
  if (!containers.includes(selected)) throw new Error(`Database container ${selected} is not running.`);
  return { ...base, TEST_DB_CONTAINER: selected,
    TEST_REST_CONTAINER: base.TEST_REST_CONTAINER ?? selected.replace(/^supabase_db_/, 'supabase_rest_'),
    // The lane is serial: global delta assertions cannot race tenant fixtures.
    // Each suite uses the *migrated* database, not undocumented scratch templates.
    SCRATCH_DB: 'postgres', SCRATCH_SPINE_DB: 'postgres', SCRATCH_WORKSPACES_DB: 'postgres',
    KEYS_DB: 'postgres', LIMITS_DB: 'postgres',
    PASSCONTROL_TEST_LANE: 'database', PASSCONTROL_RELEASE_GATE: '1' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    function command(exe, args, opts = {}) {
      const result = spawnSync(exe, args, { cwd: root, encoding: 'utf8', timeout: 30_000, ...opts });
      if (result.error || result.status !== 0) throw new Error(`${exe} failed: ${result.error?.message ?? result.stderr ?? result.status}`);
      return result.stdout.trim();
    }
    const names = command('docker', ['ps', '--filter', 'name=^supabase_db_', '--format', '{{.Names}}']).split('\n').filter(Boolean);
    const env = databaseEnvironment(names, process.env);
    const psql = (sql) => command('docker', ['exec', '-i', env.TEST_DB_CONTAINER,
      'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qtA'], { input: sql });
    // This checks migration provenance without reading connection credentials.
    if (!psql('select count(*) from public.schema_migrations;').match(/^[1-9][0-9]*$/))
      throw new Error('Database gate FAILED: migration ledger is empty.');
    if (process.argv.includes('--prepare-ci')) {
      if (!process.env.CI || process.env.CI === 'false') throw new Error('--prepare-ci is only for the disposable CI stack.');
      // Several historical DB suites select the first existing agent. Give the
      // fresh migrated CI database a nonsecret fixture; never seed a developer DB.
      psql(`begin;
        insert into auth.users (id, email) values ('00000000-0000-4000-8000-000000000001', 'db-gate@example.test');
        insert into public.users (id, email) values ('00000000-0000-4000-8000-000000000001', 'db-gate@example.test') on conflict (id) do nothing;
        insert into public.agents (id, user_id, name) values
          ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'db-gate-fixture');
        commit;`);
    }
    console.log(`Database lane: ${env.TEST_DB_CONTAINER}/postgres (migrated, serial; no skips accepted)`);
    const result = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'),
      'run', '--maxWorkers=1', '--no-file-parallelism'], { cwd: root, env, stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(`Database gate FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}
