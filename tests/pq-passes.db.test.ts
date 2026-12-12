import { randomBytes, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { databaseIt, jsonRows } from './support/tenancy-database';

const legacyKey = () => randomBytes(32).toString('base64url');
const rootKey = () => `slh1.${legacyKey()}`;
const passId = () => `pass1.${legacyKey()}`;

function fixture() {
  const owner = randomUUID(), outsider = randomUUID();
  const agent = randomUUID(), otherAgent = randomUUID();
  const root = rootKey(), otherRoot = rootKey();
  const seed = `
    insert into auth.users(id,email) values
      ('${owner}','${owner}@pq.example'), ('${outsider}','${outsider}@pq.example');
    insert into public.users(id,email) values
      ('${owner}','${owner}@pq.example'), ('${outsider}','${outsider}@pq.example')
      on conflict (id) do nothing;
    insert into public.agents(id,user_id,name,passport_pubkey,passport_owned_at) values
      ('${agent}','${owner}','first','${root}',now()),
      ('${otherAgent}','${outsider}','second','${otherRoot}',now());

    create function pg_temp.expect_error(stmt text, state text, detail text)
    returns void language plpgsql as $$
    declare violated text;
    begin
      execute stmt;
      raise exception 'expected error % for %', detail, stmt;
    exception when others then
      get stacked diagnostics violated = constraint_name;
      if sqlstate <> state or (violated <> detail and position(detail in sqlerrm) = 0) then raise; end if;
    end $$;`;
  return { owner, outsider, agent, otherAgent, root, otherRoot, seed };
}

type Fixture = ReturnType<typeof fixture>;
function insertPass(f: Fixture, pid: string, values: Partial<Record<
  'user_id' | 'agent_id' | 'passport_pubkey' | 'alg' | 'pub' | 'certificate' | 'nbf' | 'exp', string
>> = {}) {
  const fields = {
    user_id: `'${f.owner}'`, agent_id: `'${f.agent}'`, passport_pubkey: `'${f.root}'`,
    alg: "'ML-DSA-44'", pub: "repeat('A', 1750)", certificate: "'test-certificate'",
    nbf: 'now()', exp: "now() + interval '1 hour'", ...values,
  };
  return `insert into public.agent_passes (pid, ${Object.keys(fields).join(', ')})
    values ('${pid}', ${Object.values(fields).join(', ')})`;
}

const reject = (statement: string, state: string, detail: string) =>
  `select pg_temp.expect_error($stmt$${statement}$stmt$, '${state}', '${detail}');`;
const revoke = (pid: string) => `insert into public.pass_revocations (pid,user_id,agent_id,passport_pubkey,pass_exp)
  select pid,user_id,agent_id,passport_pubkey,exp from public.agent_passes where pid='${pid}'`;

databaseIt('passport columns accept legacy and typed keys and derive the algorithm', async () => {
  const f = fixture(), legacy = legacyKey();
  const log = (passport: string, actor: string) => `
    insert into public.agent_logs (user_id,agent_id,passport_id,jti,status,auth_method,
      delegation_jti,delegation_actor,delegation_chain_hash,delegation_links)
    values ('${f.owner}','${f.agent}','${passport}','visa-id','ok','delegated',
      repeat('A', 16),'${actor}',repeat('A', 43),array[]::text[])`;
  const exchange = (key: string, jti: string) => `
    insert into public.delegation_exchanges (user_id,agent_id,jti,depth,worker_key,cap_microcents,scope,issued_at,expires_at)
    values ('${f.owner}','${f.agent}','${jti.repeat(16)}',1,'${key}',1,'[]',now(),now()+interval '1 hour')`;
  const rows = await jsonRows<{ name: string; passport_alg: string | null }>(`begin;
    ${f.seed}
    insert into public.agents (user_id,name,passport_pubkey,passport_owned_at)
    values ('${f.owner}','legacy','${legacy}',now());
    insert into public.agents (user_id,name,restored_passport_pubkey)
    values ('${f.owner}','restored','${rootKey()}');
    ${reject(`insert into public.agents (user_id,name,passport_pubkey,passport_owned_at)
      values ('${f.owner}','bad','junk',now())`, '23514', 'agents_passport_pubkey_format')}
    ${exchange(legacy, 'L')}; ${exchange(f.otherRoot, 'P')};
    ${reject(exchange('junk', 'J'), '23514', 'delegation_exchanges_worker_key_check')}
    ${log(legacy, f.otherRoot)}; ${log(f.root, legacy)};
    ${reject(log('junk', f.otherRoot), '23514', 'agent_logs_passport_id_format')}
    ${reject(log(f.root, 'junk'), '23514', 'agent_logs_delegation_actor_format')}
    select json_build_object('name',name,'passport_alg',passport_alg)
    from public.agents where user_id='${f.owner}' order by name;
    rollback;`);
  expect(rows).toEqual([
    { name: 'first', passport_alg: 'SLH-DSA-SHA2-128s' },
    { name: 'legacy', passport_alg: 'Ed25519' },
    { name: 'restored', passport_alg: null },
  ]);
});

databaseIt('pass registration enforces format, exact FK ownership and the validity window', async () => {
  const f = fixture(), pid = passId(), legacyAgent = randomUUID(), legacy = legacyKey();
  const invalid = (values: Parameters<typeof insertPass>[2], constraint: string) =>
    reject(insertPass(f, passId(), values), '23514', `agent_passes_${constraint}`);
  const rows = await jsonRows<{ count: number }>(`begin;
    ${f.seed}
    insert into public.agents(id,user_id,name,passport_pubkey,passport_owned_at)
      values ('${legacyAgent}','${f.owner}','legacy','${legacy}',now());
    ${insertPass(f, pid, { certificate: "repeat('A', 16384)", exp: "now() + interval '25 hours'" })};
    ${reject(insertPass(f, pid), '23505', 'agent_passes_pkey')}
    ${reject(insertPass(f, 'pass1.short'), '23514', 'agent_passes_pid_check')}
    ${invalid({ agent_id: `'${legacyAgent}'`, passport_pubkey: `'${legacy}'` }, 'passport_pubkey_check')}
    ${invalid({ alg: "'Ed25519'" }, 'alg_check')}
    ${invalid({ pub: "repeat('A', 1749)" }, 'pub_check')}
    ${invalid({ pub: "repeat('A', 1749) || '='" }, 'pub_check')}
    ${invalid({ certificate: "repeat('A', 16385)" }, 'certificate_check')}
    ${invalid({ certificate: "''" }, 'certificate_check')}
    ${invalid({ exp: 'now()' }, 'window')}
    ${invalid({ exp: "now() + interval '25 hours 1 second'" }, 'window')}
    ${reject(insertPass(f, passId(), { user_id: `'${f.outsider}'` }), '23503', 'agent_passes_agent_id_user_id_fkey')}
    ${reject(`insert into public.pass_revocations (pid,user_id,agent_id,passport_pubkey,pass_exp)
      values ('${pid}','${f.outsider}','${f.otherAgent}','${f.otherRoot}',now())`, '23503',
      'pass_revocations_pid_agent_id_user_id_fkey')}
    select json_build_object('count',count(*)) from public.agent_passes where user_id='${f.owner}';
    rollback;`);
  expect(rows).toEqual([{ count: 1 }]);
});

databaseIt('counts future-nbf passes toward 50 and releases slots on expiration and revocation', async () => {
  const f = fixture();
  const pids = Array.from({ length: 49 }, passId);
  const replacement = passId();
  const rows = await jsonRows<{ count: number }>(`begin;
    ${f.seed}
    ${pids.map(pid => insertPass(f, pid, { nbf: "now() + interval '4 minutes'" }) + ';').join('\n')}
    ${insertPass(f, passId(), { nbf: "now() - interval '1 hour'", exp: 'now()' })};
    ${insertPass(f, replacement)};
    ${reject(insertPass(f, passId()), '23514', 'agent_pass_limit_reached')}
    ${insertPass(f, passId(), { nbf: "now() - interval '2 hours'", exp: "now() - interval '1 hour'" })};
    ${revoke(replacement)};
    ${insertPass(f, passId())};
    ${reject(insertPass(f, passId()), '23514', 'agent_pass_limit_reached')}
    select json_build_object('count',count(*)) from public.agent_passes p
    where p.agent_id='${f.agent}' and p.exp > now()
      and not exists (select 1 from public.pass_revocations r where r.pid=p.pid);
    rollback;`);
  expect(rows).toEqual([{ count: 50 }]);
});

databaseIt('suspension, grace sweep, immediate rotation, clearing and revocation retire the right passes', async () => {
  const f = fixture();
  const nextRoot = rootKey(), thirdRoot = rootKey(), finalRoot = rootKey();
  const grace = passId(), next = passId(), third = passId(), last = passId(), manual = passId(), expired = passId();
  const agent = `where id='${f.agent}';`;
  const check = (phase: string) => `select json_build_object('phase','${phase}',
    'pids',coalesce(json_agg(pid order by pid collate "C"),'[]')) from public.pass_revocations where agent_id='${f.agent}';`;
  const rows = await jsonRows<{ phase: string; pids: string[] }>(`begin;
    ${f.seed}
    ${insertPass(f, grace)};
    set local role service_role;
    update public.agents set status='suspended' ${agent}
    ${check('suspended')}
    update public.agents set status='active', passport_pubkey='${nextRoot}', passport_owned_at=now(),
      previous_passport_pubkey='${f.root}', previous_valid_until=now()+interval '1 hour' ${agent}
    ${check('rotated with grace')}
    ${insertPass(f, next, { passport_pubkey: `'${nextRoot}'` })};
    update public.agents set previous_passport_pubkey=null, previous_valid_until=null ${agent}
    ${check('swept')}
    update public.agents set passport_pubkey='${thirdRoot}', passport_owned_at=now() ${agent}
    ${check('rotated without grace')}
    ${insertPass(f, third, { passport_pubkey: `'${thirdRoot}'` })};
    update public.agents set passport_pubkey=null ${agent}
    ${check('cleared')}
    update public.agents set passport_pubkey='${finalRoot}', passport_owned_at=now() ${agent}
    ${insertPass(f, last, { passport_pubkey: `'${finalRoot}'` })};
    ${insertPass(f, manual, { passport_pubkey: `'${finalRoot}'` })};
    ${insertPass(f, expired, { passport_pubkey: `'${finalRoot}'`, nbf: "now()-interval '2 hours'", exp: "now()-interval '1 hour'" })};
    ${revoke(manual)};
    update public.agents set status='revoked' ${agent}
    ${check('revoked')}
    reset role;
    rollback;`);
  expect(rows).toEqual([
    { phase: 'suspended', pids: [] }, { phase: 'rotated with grace', pids: [] },
    { phase: 'swept', pids: [grace] }, { phase: 'rotated without grace', pids: [grace, next].sort() },
    { phase: 'cleared', pids: [grace, next, third].sort() },
    { phase: 'revoked', pids: [grace, next, third, last, manual].sort() },
  ]);
});

databaseIt('only the tenant reads live passes and revocations, and deletion retains their certificates', async () => {
  const f = fixture(), revoked = passId(), live = passId(), outside = passId(), lapsed = passId();
  const visible = (phase: string) => `select json_build_object('phase','${phase}',
    'passes',(select count(*) from public.agent_passes where user_id='${f.owner}'),
    'revocations',(select count(*) from public.pass_revocations where user_id='${f.owner}'));`;
  const rows = await jsonRows<Record<string, unknown>>(`begin;
    ${f.seed}
    ${insertPass(f, revoked)}; ${insertPass(f, live)};
    ${insertPass(f, lapsed, { nbf: "now() - interval '2 hours'", exp: "now() - interval '1 hour'" })};
    ${insertPass({ ...f, agent: f.otherAgent, owner: f.outsider, root: f.otherRoot }, outside)};
    ${revoke(revoked)};
    ${reject(`update public.pass_revocations set reason='changed' where pid='${revoked}'`, '23514', 'append-only')}
    ${reject(`delete from public.pass_revocations where pid='${revoked}'`, '23514', 'append-only')}
    ${reject('truncate public.pass_revocations', '23514', 'append-only')}
    ${reject('update public.pass_tombstones set pid=pid', '23514', 'append-only')}
    ${reject('delete from public.pass_tombstones', '23514', 'append-only')}
    ${reject('truncate public.pass_tombstones', '23514', 'append-only')}
    select json_build_object('browser hidden',not has_table_privilege('authenticated','public.pass_tombstones','SELECT')
        and not has_table_privilege('anon','public.pass_tombstones','SELECT'),
      'browser read-only', not has_table_privilege('authenticated','public.agent_passes','INSERT,UPDATE,DELETE,TRUNCATE')
        and not has_table_privilege('authenticated','public.pass_revocations','INSERT,UPDATE,DELETE,TRUNCATE'));
    set local role authenticated;
    set local request.jwt.claim.sub = '${f.owner}';
    ${visible('owner')}
    set local request.jwt.claim.sub = '${f.outsider}';
    ${visible('outsider')}
    reset role;
    set local role service_role;
    do $$ begin perform public.delete_account_data('${f.owner}'); end $$;
    ${visible('deleted')}
    select json_build_object('other preserved',exists(select 1 from public.agent_passes where pid='${outside}'));
    select json_build_object('revoked retained',certificate='test-certificate' and passport_pubkey='${f.root}'
      and nbf=now() and exp=now()+interval '1 hour' and revoked_at=now())
      from public.pass_tombstones where pid='${revoked}';
    select json_build_object('live revoked at deletion',certificate='test-certificate' and passport_pubkey='${f.root}'
      and nbf=now() and exp=now()+interval '1 hour' and revoked_at=now())
      from public.pass_tombstones where pid='${live}';
    select json_build_object('lapsed not revoked',revoked_at is null)
      from public.pass_tombstones where pid='${lapsed}';
    rollback;`);
  expect(rows).toEqual([
    { 'browser hidden': true, 'browser read-only': true },
    { phase: 'owner', passes: 3, revocations: 1 },
    { phase: 'outsider', passes: 0, revocations: 0 },
    { phase: 'deleted', passes: 0, revocations: 0 },
    { 'other preserved': true }, { 'revoked retained': true },
    { 'live revoked at deletion': true }, { 'lapsed not revoked': true },
  ]);
});

databaseIt('a pass registers only under the current root or a previous root still in grace', async () => {
  const f = fixture(), nextRoot = rootKey(), lastRoot = rootKey();
  const agent = `where id='${f.agent}';`;
  const refused = (root: string) =>
    reject(insertPass(f, passId(), { passport_pubkey: `'${root}'` }), '23514', 'agent_pass_root_not_current');
  const rows = await jsonRows<{ count: number }>(`begin;
    ${f.seed}
    ${refused(rootKey())}
    ${refused(f.otherRoot)}
    update public.agents set passport_pubkey='${nextRoot}', passport_owned_at=now(),
      previous_passport_pubkey='${f.root}', previous_valid_until=now()+interval '1 hour' ${agent}
    ${insertPass(f, passId(), { passport_pubkey: `'${nextRoot}'` })};
    ${insertPass(f, passId())};
    update public.agents set previous_valid_until=now()-interval '1 second' ${agent}
    ${refused(f.root)}
    update public.agents set passport_pubkey='${lastRoot}', passport_owned_at=now(),
      previous_passport_pubkey=null, previous_valid_until=null ${agent}
    ${refused(nextRoot)}
    update public.agents set status='revoked' ${agent}
    ${refused(lastRoot)}
    select json_build_object('count',count(*)) from public.agent_passes where agent_id='${f.agent}';
    rollback;`);
  expect(rows).toEqual([{ count: 2 }]);
});
