import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { databaseIt, psql } from "./support/tenancy-database";

// Local Docker/psql only, through the shared registered database gate. All
// migration and fixture writes roll back, even on a stack already at 0110.
databaseIt("0110: spend mirrors deduplicate atomically, prune old attempts and stay service-only", () => {
  const migration = readFileSync(new URL("../db/migrations/0110_agent_spend_mirror_once.sql", import.meta.url), "utf8");
  const owner = randomUUID(), agent = randomUUID(), attempt = randomUUID(), next = randomUUID();
  const old = randomUUID(), recent = randomUUID(), failed = randomUUID();
  const out = psql(`begin;
    create temp table old_mirror as select pg_get_functiondef('public.increment_agent_spend(uuid,bigint,bigint)'::regprocedure) as body;
    ${migration}
    -- Isolate bounded pruning from expired rows already present on the local stack.
    truncate public.agent_spend_mirror_attempts;
    insert into auth.users(id,email) values('${owner}','${owner}@t.example');
    insert into public.users(id,email) values('${owner}','${owner}@t.example');
    insert into public.agents(id,user_id,name,spent_tokens,spent_microcents)
      values('${agent}','${owner}','mirror-once-fixture',0,0);
    insert into public.agent_spend_mirror_attempts(attempt_id,agent_id,created_at)
      values('${old}','${agent}',now()-interval '2 days'),('${recent}','${agent}',now()-interval '1 hour');
    set local role service_role;
    select public.increment_agent_spend_once('${attempt}','${agent}',10,100);
    select public.increment_agent_spend_once('${attempt}','${agent}',10,100);
    reset role;
    select 'once='||spent_tokens||':'||spent_microcents from public.agents where id='${agent}';
    set local role service_role;
    select public.increment_agent_spend_once('${next}','${agent}',10,100);
    reset role;
    select 'twice='||spent_tokens||':'||spent_microcents from public.agents where id='${agent}';
    select 'attempts='||count(*) from public.agent_spend_mirror_attempts where attempt_id in ('${attempt}','${next}');
    select 'old='||count(*) from public.agent_spend_mirror_attempts where attempt_id='${old}';
    select 'recent='||count(*) from public.agent_spend_mirror_attempts where attempt_id='${recent}';
    -- An update error must roll back the dedup marker too, so a later retry can apply.
    do $$begin
      perform public.increment_agent_spend_once('${failed}','${agent}',9223372036854775807,100);
      raise exception 'expected overflow';
    exception when numeric_value_out_of_range then null;
    end$$;
    select 'failed_marker='||count(*) from public.agent_spend_mirror_attempts where attempt_id='${failed}';
    select public.increment_agent_spend_once('${failed}','${agent}',10,100);
    select 'after_retry='||spent_tokens||':'||spent_microcents from public.agents where id='${agent}';
    select 'legacy_unchanged='||(body=pg_get_functiondef('public.increment_agent_spend(uuid,bigint,bigint)'::regprocedure)) from old_mirror;
    select 'execute='||r||':'||has_function_privilege(r,'public.increment_agent_spend_once(uuid,uuid,bigint,bigint)','EXECUTE')
      from unnest(array['anon','authenticated','service_role']) r;
    select 'table_access='||r||':'||has_table_privilege(r,'public.agent_spend_mirror_attempts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      from unnest(array['anon','authenticated']) r;
    select 'rls='||relrowsecurity from pg_class where oid='public.agent_spend_mirror_attempts'::regclass;
    select 'policies='||count(*) from pg_policy where polrelid='public.agent_spend_mirror_attempts'::regclass;
    select 'definer='||prosecdef||':'||(proconfig=array['search_path=""']) from pg_proc
      where oid='public.increment_agent_spend_once(uuid,uuid,bigint,bigint)'::regprocedure;
    rollback;`);
  for (const line of ["once=10:100", "twice=20:200", "attempts=2", "old=0", "recent=1",
    "failed_marker=0", "after_retry=30:300", "legacy_unchanged=true", "execute=anon:false",
    "execute=authenticated:false", "execute=service_role:true", "table_access=anon:false",
    "table_access=authenticated:false", "rls=true", "policies=0", "definer=true:true"]) {
    expect(out.trim().split("\n")).toContain(line);
  }
});
