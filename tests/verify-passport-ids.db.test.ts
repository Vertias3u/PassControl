import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { databaseIt, psql } from './support/tenancy-database';

// No live project: shared registered local DB gate; every write rolls back.
databaseIt('0113 returns internal stop-check IDs for current and previous proved keys, service-only', () => {
  const migration = readFileSync(new URL('../db/migrations/0113_verify_passport_ids.sql', import.meta.url), 'utf8');
  const user = randomUUID(), agent = randomUUID();
  const current = randomBytes(32).toString('base64url'), previous = randomBytes(32).toString('base64url');
  const output = psql(`begin;
    ${migration}
    insert into auth.users(id,email) values('${user}','${user}@test.example');
    insert into public.users(id,email) values('${user}','${user}@test.example');
    insert into public.agents(id,user_id,name,passport_pubkey,passport_owned_at,
      previous_passport_pubkey,previous_valid_until,previous_owned)
    values('${agent}','${user}','stop-check','${current}',now(),'${previous}',now()+interval '1 hour',true);
    select 'current='||agent_id||'/'||user_id||'/'||matched_current from public.verify_passport('${current}');
    select 'previous='||agent_id||'/'||user_id||'/'||matched_current from public.verify_passport('${previous}');
    select 'anon='||has_function_privilege('anon','public.verify_passport(text)','execute');
    select 'authenticated='||has_function_privilege('authenticated','public.verify_passport(text)','execute');
    select 'service='||has_function_privilege('service_role','public.verify_passport(text)','execute');
    select 'public='||exists(select 1 from pg_proc p, lateral aclexplode(p.proacl) acl
      where p.oid='public.verify_passport(text)'::regprocedure and acl.grantee=0 and acl.privilege_type='EXECUTE');
    select 'definer='||prosecdef||' path='||array_to_string(proconfig,',')
      from pg_proc where oid='public.verify_passport(text)'::regprocedure;
    rollback;`);
  expect(output).toContain(`current=${agent}/${user}/true`);
  expect(output).toContain(`previous=${agent}/${user}/false`);
  expect(output).toContain('anon=false');
  expect(output).toContain('authenticated=false');
  expect(output).toContain('public=false');
  expect(output).toContain('service=true');
  expect(output).toContain('definer=true path=search_path=""');
});
