import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { databaseGate } from './support/database-gate';
import { BEFORE_0107 } from './support/before-0107';
// Security review 2026-11-24 (Gemini, finding 5): workspace import restores agents with
// no ownership evidence (by design: a file never proves key possession), but the public
// verify_passport still vouched for that key, under the importer's verified owner. The
// public check must answer only for a key whose holder has proved it, as /agents/{id}/keys
// and the live mandate check already do.
const container = process.env.TEST_DB_CONTAINER ?? 'supabase_db_PassControl';
function psql(sql: string) { return execFileSync('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tA'], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }); }
let reachable = false;
try { psql('select 1 from public.agents limit 1'); reachable = true; } catch { }
const up = databaseGate({ reachable, target: `${container}/postgres` });
const when = up ? it : it.skip;
const MIGRATION = new URL('../db/migrations/0106_verify_passport_owned.sql', import.meta.url);

when('0106: verify_passport answers only for a proved key (rolled back)', () => {
    const migration = existsSync(MIGRATION) ? readFileSync(MIGRATION, 'utf8') : '';
    const uid = randomUUID(), key = () => randomBytes(32).toString('base64url');
    const owned = key(), unowned = key(), cur1 = key(), prevUnproved = key(), cur2 = key(), prevProved = key();
    const future = "now() + interval '1 hour'";
    const out = psql(`begin;
 ${BEFORE_0107}
 ${migration}
 insert into auth.users(id,email) values('${uid}','${uid}@test.example');
 insert into public.users(id,email) values('${uid}','${uid}@test.example');
 insert into public.agents(user_id,name,passport_pubkey,passport_owned_at) values('${uid}','owned','${owned}',now());
 insert into public.agents(user_id,name,passport_pubkey) values('${uid}','imported','${unowned}');
 insert into public.agents(user_id,name,passport_pubkey,passport_owned_at,previous_passport_pubkey,previous_valid_until,previous_owned)
   values('${uid}','rotated-unproved','${cur1}',now(),'${prevUnproved}',${future},false);
 insert into public.agents(user_id,name,passport_pubkey,passport_owned_at,previous_passport_pubkey,previous_valid_until,previous_owned)
   values('${uid}','rotated-proved','${cur2}',now(),'${prevProved}',${future},true);
 select 'owned='||count(*) from public.verify_passport('${owned}');
 select 'unowned='||count(*) from public.verify_passport('${unowned}');
 select 'prev_unproved='||count(*) from public.verify_passport('${prevUnproved}');
 select 'prev_proved='||count(*) from public.verify_passport('${prevProved}');
 select 'grant='||has_function_privilege('anon','public.verify_passport(text)','execute');
 select 'definer='||prosecdef||' path='||array_to_string(proconfig,',') from pg_proc where oid='public.verify_passport(text)'::regprocedure;
 rollback;`);
    expect(out).toContain('owned=1');
    expect(out).toContain('unowned=0');
    expect(out).toContain('prev_unproved=0');
    expect(out).toContain('prev_proved=1');
    expect(out).toContain('grant=false');
    expect(out).toContain('definer=true path=search_path=""');
});
