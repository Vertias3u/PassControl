-- Publish only pass evidence. These indexes also bound the two CRL windows.
create index agent_passes_agent_created_idx on public.agent_passes (agent_id, user_id, created_at);
create index agent_passes_passport_created_idx on public.agent_passes (passport_pubkey, created_at desc, pid desc);
create index pass_tombstones_passport_nbf_idx on public.pass_tombstones (passport_pubkey, nbf desc, pid desc);
create index pass_revocations_exp_idx on public.pass_revocations (pass_exp);
create index pass_tombstones_revoked_exp_idx on public.pass_tombstones (exp) where revoked_at is not null;

create function public.register_agent_pass(
  p_user_id uuid, p_agent_id uuid, p_passport text, p_pid text,
  p_pub text, p_certificate text, p_nbf timestamptz, p_exp timestamptz
) returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  existing public.agent_passes%rowtype;
  registered_at timestamptz;
  last_hour bigint;
  last_day bigint;
begin
  -- Serialize conflicting registrations for this PID even across tenants.
  perform pg_advisory_xact_lock(hashtextextended('agent_pass_pid:' || p_pid, 0));
  -- Serialize registrations for this agent and conflict with passport/status
  -- updates and deletes. A later agent transition sees and revokes this row.
  perform 1 from public.agents a
    where a.id = p_agent_id and a.user_id = p_user_id
      and a.passport_pubkey = p_passport and a.passport_owned_at is not null
      and a.status = 'active' and (a.expires_at is null or a.expires_at > clock_timestamp())
    for no key update;
  if not found or p_exp <= clock_timestamp() then
    raise exception 'pass_registration_ineligible' using errcode = 'check_violation';
  end if;

  select * into existing from public.agent_passes p where p.pid = p_pid;
  if found then
    if existing.agent_id = p_agent_id and existing.user_id = p_user_id
      and existing.passport_pubkey = p_passport and existing.certificate = p_certificate then
      return 'exists';
    end if;
    return 'conflict';
  end if;
  -- Certificates remain public after deletion. Reusing the PID would make
  -- permanent URLs and a cached revocation disagree about the same key.
  if exists (select 1 from public.pass_tombstones t where t.pid = p_pid) then
    return 'conflict';
  end if;

  -- Count only distinct committed registrations. A replay racing the first
  -- write is recognized above, even if it arrived at a full quota.
  registered_at := clock_timestamp();
  select count(*) filter (where p.created_at > registered_at - interval '1 hour'), count(*)
    into last_hour, last_day
    from public.agent_passes p
    where p.agent_id = p_agent_id and p.user_id = p_user_id
      and p.created_at > registered_at - interval '24 hours';
  if last_hour >= 12 then return 'rate_hour'; end if;
  if last_day >= 100 then return 'rate_day'; end if;

  insert into public.agent_passes (pid, user_id, agent_id, passport_pubkey, alg, pub, certificate, nbf, exp, created_at)
    values (p_pid, p_user_id, p_agent_id, p_passport, 'ML-DSA-44', p_pub, p_certificate, p_nbf, p_exp, registered_at);
  return 'created';
end;
$$;
revoke all on function public.register_agent_pass(uuid, uuid, text, text, text, text, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.register_agent_pass(uuid, uuid, text, text, text, text, timestamptz, timestamptz)
  to service_role;

-- Resolve the entire public view in one MVCC snapshot. In particular a
-- delete cannot make a live pass appear to have lost its revocation.
create function public.public_pass_directory(p_passport text) returns jsonb
language sql stable
security invoker
set search_path = ''
as $$
  with live as (
    select p.pid, p.nbf, p.exp, p.created_at as sort_at, r.revoked_at
    from public.agent_passes p
    left join public.pass_revocations r using (pid, agent_id, user_id)
    where p.passport_pubkey = p_passport
    order by p.created_at desc, p.pid desc limit 50
  ), retained as (
    -- The signed nbf is the only retained issuance time. Select one retained
    -- row per PID. Revoked evidence supersedes unrevoked evidence.
    select t.pid, t.nbf, t.exp, t.nbf as sort_at, t.revoked_at
    from public.pass_tombstones t
    where t.passport_pubkey = p_passport
      and not exists (select 1 from public.agent_passes p where p.pid = t.pid)
      and (t.revoked_at is not null or not exists (
        select 1 from public.pass_tombstones r where r.pid = t.pid and r.revoked_at is not null
      ))
    order by t.nbf desc, t.pid desc limit 50
  ), latest as (
    select * from live
    union all
    select * from retained
    order by sort_at desc, pid desc limit 50
  )
  select case when count(*) > 0 then
    jsonb_agg(jsonb_build_object('pid', pid, 'nbf', nbf, 'exp', exp, 'revoked_at', revoked_at)
      order by sort_at desc, pid desc)
  when exists (
    select 1 from public.agents a
    where a.status = 'active' and (a.expires_at is null or a.expires_at > now())
      and ((a.passport_pubkey = p_passport and a.passport_owned_at is not null)
        or (a.previous_passport_pubkey = p_passport and a.previous_owned and a.previous_valid_until > now()))
  ) then '[]'::jsonb
  else null end
  from latest;
$$;
revoke all on function public.public_pass_directory(text) from public, anon, authenticated;
grant execute on function public.public_pass_directory(text) to service_role;

create function public.public_pass_certificate(p_passport text, p_pid text) returns jsonb
language sql stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object('certificate', evidence.certificate, 'revoked_at', evidence.revoked_at)
  from (
    select p.certificate, r.revoked_at, 0 as priority
    from public.agent_passes p
    left join public.pass_revocations r using (pid, agent_id, user_id)
    where p.passport_pubkey = p_passport and p.pid = p_pid
    union all
    select t.certificate, t.revoked_at, 1 as priority
    from public.pass_tombstones t
    where t.passport_pubkey = p_passport and t.pid = p_pid
  ) evidence
  order by evidence.priority, evidence.revoked_at asc nulls last limit 1;
$$;
revoke all on function public.public_pass_certificate(text, text) from public, anon, authenticated;
grant execute on function public.public_pass_certificate(text, text) to service_role;
