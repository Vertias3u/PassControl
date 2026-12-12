import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { databaseIt, jsonRows, psql } from './support/tenancy-database';

// Two real sessions race a pass registration against a key rotation. This test
// must COMMIT, because the race only exists between committed transactions. It
// removes its account afterwards; one anonymised pass tombstone (fake data)
// stays behind, as tombstones are immutable by design.
const container = process.env.TEST_DB_CONTAINER ?? 'supabase_db_PassControl';
const key = () => randomBytes(32).toString('base64url');

function session(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1', '-qtA'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => (code === 0 ? resolve(out) : reject(new Error(err || `psql exit ${code}`))));
    child.stdin.end(sql);
  });
}

// Key rotations already queue behind an open registration: the pass FK takes a
// KEY SHARE lock and passport_pubkey is unique-indexed. Revoking the agent
// changes no key column, so only an explicit lock orders it after registration.
databaseIt('a pass registered while its agent is revoked does not outlive the revocation', async () => {
  const owner = randomUUID(), agent = randomUUID();
  const oldRoot = `slh1.${key()}`, pid = `pass1.${key()}`;
  psql(`begin;
    insert into auth.users(id,email) values ('${owner}','${owner}@race.example');
    insert into public.users(id,email) values ('${owner}','${owner}@race.example') on conflict (id) do nothing;
    insert into public.agents(id,user_id,name,passport_pubkey,passport_owned_at)
      values ('${agent}','${owner}','race','${oldRoot}',now());
    commit;`);
  try {
    // Registration checks out the root, then lingers before committing.
    const register = session(`begin;
      insert into public.agent_passes (pid,user_id,agent_id,passport_pubkey,alg,pub,certificate,nbf,exp)
        values ('${pid}','${owner}','${agent}','${oldRoot}','ML-DSA-44',repeat('A',1750),'race-cert',now(),now()+interval '1 hour');
      select pg_sleep(1.5);
      commit;`);
    await new Promise(r => setTimeout(r, 500));
    // The owner revokes the agent while the registration is still open.
    const revoke = session(`update public.agents set status='revoked' where id='${agent}';`);
    await Promise.allSettled([register, revoke]);
    const rows = jsonRows<{ live: boolean }>(`select json_build_object('live',
      exists(select 1 from public.agent_passes p where p.pid='${pid}'
        and not exists (select 1 from public.pass_revocations r where r.pid=p.pid)));`);
    expect(rows).toEqual([{ live: false }]);
  } finally {
    psql(`select public.delete_account_data('${owner}'); delete from auth.users where id='${owner}';`);
  }
});
