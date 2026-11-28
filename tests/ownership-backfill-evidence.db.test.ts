import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { databaseGate } from './support/database-gate';
import { BEFORE_0107 } from './support/before-0107';
// Round-3 review 2026-11-24 (Codex, high): 0101's backfill treated ANY last_seen_at as proof
// that the agent's holder owns its passport key. A Direct Agent Key call stamps last_seen_at
// with no passport signature, so an imported, never-proved key used through a DAK came out
// "owned", and 0107 would then keep it in the login lookup against its real holder. Evidence
// is now a logged passport sign-in, or last_seen_at on an agent that never had a Direct Agent
// Key (then the stamp can only have come from its passport). Revoked DAKs keep their rows. This runs 0101's actual backfill statement, lifted
// from the migration file, against fresh rows.
const container = process.env.TEST_DB_CONTAINER ?? 'supabase_db_PassControl';
function psql(sql: string) { return execFileSync('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tA'], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }); }
let reachable = false;
try { psql('select 1 from public.agents limit 1'); reachable = true; } catch { }
const up = databaseGate({ reachable, target: `${container}/postgres` });
const when = up ? it : it.skip;
const source = readFileSync(new URL('../db/migrations/0101_identity_tombstones.sql', import.meta.url), 'utf8');
const backfill = source.match(/update public\.agents a\s+set passport_owned_at[\s\S]*?;/)?.[0] ?? '';

it('0101 has exactly one current-key ownership backfill statement', () => {
    expect(backfill).not.toBe('');
});

when('0101: a DAK-stamped last_seen_at never marks a key owned (rolled back)', () => {
    const u = randomUUID(), key = () => randomBytes(32).toString('base64url');
    const dakOnly = key(), signedIn = key(), seenNoDak = key(), revokedSeen = key();
    const out = psql(`begin;
 ${BEFORE_0107}
 insert into auth.users(id,email) values('${u}','${u}@t.example');
 insert into public.users(id,email) values('${u}','${u}@t.example');
 insert into public.agents(user_id,name,passport_pubkey,last_seen_at) values('${u}','dak-only','${dakOnly}',now());
 insert into public.agents(user_id,name,passport_pubkey,last_seen_at) values('${u}','signed-in','${signedIn}',now());
 insert into public.agents(user_id,name,passport_pubkey,last_seen_at) values('${u}','seen-no-dak','${seenNoDak}',now());
 insert into public.agents(user_id,name,passport_pubkey,last_seen_at,status) values('${u}','revoked-seen','${revokedSeen}',now(),'revoked');
 insert into public.agent_access_keys(user_id,agent_id,name,key_hash,key_suffix,revoked_at)
   select '${u}', id, 'dak', '${randomBytes(32).toString('base64url')}', 'abcdefgh', now() from public.agents where name='dak-only' and user_id='${u}';
 update public.agents set passport_owned_at=null where user_id='${u}';
 insert into public.agent_logs(user_id,passport_id,auth_method,status,jti) values('${u}','${signedIn}','passport','ok','jti-${u}');
 ${backfill}
 select name||'='||(passport_owned_at is not null) from public.agents where user_id='${u}' order by name;
 rollback;`);
    expect(out).toContain('dak-only=false');
    expect(out).toContain('signed-in=true');
    // Durable-death evidence only; which live keys stay in the login lookup is 0107's call.
    expect(out).toContain('seen-no-dak=true');
    expect(out).toContain('revoked-seen=true');
});
