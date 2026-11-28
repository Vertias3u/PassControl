import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { databaseGate } from './support/database-gate';
import { BEFORE_0107 } from './support/before-0107';
// Owner decision 2026-11-24 (round-3 review): a passport key is in the login lookup ONLY
// when its holder proved it. Three review rounds found ways for an unproved key (a workspace
// file, or a pre-0101 row) to block, or be adopted from, its real holder. So 0107 makes
// "proved" a database rule instead of something each code path must remember:
//   * existing unproved keys move to restored_passport_pubkey, a note that logs nothing in
//     and reserves nothing; unproved grace keys are cleared;
//   * a CHECK refuses any later write that would put an unproved key back;
//   * a proved key written to the agent clears its note.
// No tombstone is written for any of it: those are only for keys that were proved.
const container = process.env.TEST_DB_CONTAINER ?? 'supabase_db_PassControl';
function psql(sql: string) { return execFileSync('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tA'], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }); }
let reachable = false;
try { psql('select 1 from public.agents limit 1'); reachable = true; } catch { }
const up = databaseGate({ reachable, target: `${container}/postgres` });
const when = up ? it : it.skip;
const MIGRATION = new URL('../db/migrations/0107_proved_passport_keys_only.sql', import.meta.url);

when('0107: only a proved passport key can sit in the login lookup (rolled back)', () => {
    const migration = existsSync(MIGRATION) ? readFileSync(MIGRATION, 'utf8') : '';
    const owner = randomUUID(), other = randomUUID(), key = () => randomBytes(32).toString('base64url');
    const seenOnly = key(), seenRevoked = key(), legacy = key(), legacyRevoked = key(), graceUnproved = key(), cur = key(), proved = key(), fresh = key(), later = key(), attachKey = key();
    // Each attempt runs in its own subtransaction; its outcome lands in a temp table, because
    // psql prints notices to stderr, which this helper never reads.
    const tryIt = (label: string, sql: string) => ` do $$begin ${sql}; insert into pg_temp.r values('${label}=ok'); exception when others then insert into pg_temp.r values('${label}=refused'); end$$;`;
    const out = psql(`begin;
 ${BEFORE_0107}
 insert into auth.users(id,email) values('${owner}','${owner}@t.example'),('${other}','${other}@t.example');
 insert into public.users(id,email) values('${owner}','${owner}@t.example'),('${other}','${other}@t.example');
 -- State BEFORE 0107: unproved rows as a workspace import or a pre-0101 agent left them.
 insert into public.agents(user_id,name,passport_pubkey) values('${other}','legacy','${legacy}');
 insert into public.agents(user_id,name,passport_pubkey) values('${other}','legacy-revoked','${legacyRevoked}');
 update public.agents set status='revoked' where name='legacy-revoked' and user_id='${other}';
 insert into public.agents(user_id,name,passport_pubkey,passport_owned_at,previous_passport_pubkey,previous_valid_until,previous_owned)
   values('${other}','grace','${cur}',now(),'${graceUnproved}',now()+interval '1 hour',false);
 insert into public.agents(user_id,name,passport_pubkey,passport_owned_at) values('${other}','proved','${proved}',now());
 -- Proved by a logged sign-in with the key itself.
 insert into public.agent_logs(user_id,passport_id,auth_method,status,jti)
   values('${other}','${proved}','passport','ok','jti-proved'),('${other}','${cur}','passport','ok','jti-cur');
 -- Owned by 0101's last_seen_at rule only, no sign-in by the key (round 4: a pre-2.0
 -- rotation onto someone else's key looks exactly like this).
 insert into public.agents(user_id,name,passport_pubkey,passport_owned_at) values('${other}','seen-only','${seenOnly}',now());
 insert into public.agents(user_id,name,passport_pubkey,passport_owned_at) values('${other}','seen-revoked','${seenRevoked}',now());
 update public.agents set status='revoked' where name='seen-revoked';
 ${migration}
 create temp table r(l text) on commit drop;
 select 'legacy='||coalesce(passport_pubkey,'-')||':'||coalesce(restored_passport_pubkey,'-') from public.agents where name='legacy' and user_id='${other}';
 select 'legacy_revoked='||coalesce(passport_pubkey,'-')||':'||(restored_passport_pubkey='${legacyRevoked}') from public.agents where name='legacy-revoked';
 select 'grace='||coalesce(previous_passport_pubkey,'-')||':'||(previous_valid_until is null) from public.agents where name='grace';
 select 'proved_kept='||(passport_pubkey='${proved}') from public.agents where name='proved';
 select 'legacy_reserved='||count(*) from public.passport_key_namespace where passport_pubkey in ('${legacy}','${legacyRevoked}','${graceUnproved}');
 select 'tombstones='||count(*) from public.passport_tombstones where passport_pubkey in ('${legacy}','${legacyRevoked}','${graceUnproved}','${seenOnly}');
 select 'seen_only='||coalesce(passport_pubkey,'-')||':'||(restored_passport_pubkey='${seenOnly}') from public.agents where name='seen-only';
 select 'seen_revoked_dead='||exists(select 1 from public.passport_tombstones where passport_pubkey='${seenRevoked}');
 -- After 0107: unproved writes are refused, proved ones work, and the real holder wins.
 ${tryIt('unproved_insert', `insert into public.agents(user_id,name,passport_pubkey) values('${owner}','u','${fresh}')`)}
 ${tryIt('unproved_attach', `if (select count(*) from public.attach_agent_passport('${other}',(select id from public.agents where name='legacy' and user_id='${other}'),'${fresh}')) <> 1 then raise exception 'no row'; end if`)}
 ${tryIt('key_change_without_proof', `update public.agents set passport_pubkey='${fresh}' where name='proved'`)}
 ${tryIt('unproved_grace', `update public.agents set previous_passport_pubkey='${fresh}', previous_valid_until=now()+interval '1 hour', previous_owned=false where name='proved'`)}
 ${tryIt('holder_claims_legacy_key', `insert into public.agents(user_id,name,passport_pubkey,passport_owned_at) values('${owner}','mine','${legacy}',now())`)}
 ${tryIt('proved_attach', `if (select count(*) from public.attach_agent_passport('${other}',(select id from public.agents where name='legacy' and user_id='${other}'),'${attachKey}',now())) <> 1 then raise exception 'x'; end if`)}
 ${tryIt('proved_rotate', `update public.agents set passport_pubkey='${later}', passport_owned_at=now(), previous_passport_pubkey='${proved}', previous_valid_until=now()+interval '1 hour' where name='proved'`)}
 select string_agg(l, ' ') from pg_temp.r;
 select 'note_cleared='||(restored_passport_pubkey is null) from public.agents where name='legacy' and user_id='${other}';
 select 'rotated_grace_owned='||previous_owned from public.agents where name='proved';
 select 'check_constraints='||count(*) from pg_constraint where conrelid='public.agents'::regclass and conname in ('agents_passport_proved','agents_previous_proved') and convalidated;
 rollback;`);
    for (const line of ['legacy=-:' + legacy, 'legacy_revoked=-:true', 'grace=-:true', 'proved_kept=true', 'legacy_reserved=0', 'tombstones=0', 'seen_only=-:true', 'seen_revoked_dead=true',
        'unproved_insert=refused', 'unproved_attach=refused', 'key_change_without_proof=refused', 'unproved_grace=refused',
        'holder_claims_legacy_key=ok', 'proved_attach=ok', 'proved_rotate=ok', 'note_cleared=true', 'rotated_grace_owned=true', 'check_constraints=2'])
        expect(out, line).toContain(line);
});
