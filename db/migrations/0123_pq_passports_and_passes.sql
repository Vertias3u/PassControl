-- Keep legacy IDs readable while admitting typed root passport IDs.
alter table public.agents
  add constraint agents_passport_pubkey_format check (passport_pubkey ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$'),
  add constraint agents_previous_passport_pubkey_format check (previous_passport_pubkey ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$'),
  add constraint agents_restored_passport_pubkey_format check (restored_passport_pubkey ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$'),
  add column passport_alg text generated always as (
    case
      when passport_pubkey is null then null
      when passport_pubkey like 'slh1.%' then 'SLH-DSA-SHA2-128s'
      else 'Ed25519'
    end
  ) stored;

alter table public.passport_key_namespace
  add constraint passport_key_namespace_passport_pubkey_format check (passport_pubkey ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$');

alter table public.delegation_exchanges
  drop constraint delegation_exchanges_worker_key_check,
  add constraint delegation_exchanges_worker_key_check check (worker_key ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$');

-- Historical audit rows and backfilled tombstones need no format scan.
alter table public.agent_logs
  add constraint agent_logs_passport_id_format check (passport_id ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$') not valid,
  add constraint agent_logs_delegation_actor_format check (delegation_actor ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$') not valid;

alter table public.passport_tombstones
  add constraint passport_tombstones_passport_pubkey_format check (passport_pubkey ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$') not valid;
alter table public.delegation_tombstones
  add constraint delegation_tombstones_passport_pubkey_format check (passport_pubkey ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$') not valid;
alter table public.delegation_watermark_tombstones
  add constraint delegation_watermark_tombstones_passport_pubkey_format check (passport_pubkey ~ '^(slh1\.)?[A-Za-z0-9_-]{43}$') not valid;

create table public.agent_passes (
  pid text primary key check (pid ~ '^pass1\.[A-Za-z0-9_-]{43}$'),
  user_id uuid not null,
  agent_id uuid not null,
  passport_pubkey text not null check (passport_pubkey ~ '^slh1\.[A-Za-z0-9_-]{43}$'),
  alg text not null check (alg = 'ML-DSA-44'),
  pub text not null check (char_length(pub) = 1750 and pub ~ '^[A-Za-z0-9_-]+$'),
  certificate text not null check (char_length(certificate) between 1 and 16384),
  nbf timestamptz not null,
  exp timestamptz not null,
  created_at timestamptz not null default now(),
  constraint agent_passes_window check (exp > nbf and exp - nbf <= interval '25 hours'),
  foreign key (agent_id, user_id) references public.agents (id, user_id) on delete cascade,
  unique (pid, agent_id, user_id)
);

create index agent_passes_agent_exp_idx on public.agent_passes (agent_id, user_id, exp);
create index agent_passes_owner_idx on public.agent_passes (user_id);

alter table public.agent_passes enable row level security;
revoke all on public.agent_passes from public, anon, authenticated, service_role;
grant select on public.agent_passes to authenticated;
grant select, insert on public.agent_passes to service_role;

create policy agent_passes_owner_read on public.agent_passes
  for select to authenticated using (user_id = (select auth.uid()));

create table public.pass_revocations (
  pid text primary key check (pid ~ '^pass1\.[A-Za-z0-9_-]{43}$'),
  user_id uuid not null,
  agent_id uuid not null,
  passport_pubkey text not null check (passport_pubkey ~ '^slh1\.[A-Za-z0-9_-]{43}$'),
  pass_exp timestamptz not null,
  revoked_at timestamptz not null default now(),
  reason text,
  foreign key (agent_id, user_id) references public.agents (id, user_id) on delete cascade,
  foreign key (pid, agent_id, user_id) references public.agent_passes (pid, agent_id, user_id) on delete cascade
);

create index pass_revocations_agent_idx on public.pass_revocations (agent_id, user_id);
create index pass_revocations_pass_idx on public.pass_revocations (pid, agent_id, user_id);
create index pass_revocations_owner_idx on public.pass_revocations (user_id);

alter table public.pass_revocations enable row level security;
revoke all on public.pass_revocations from public, anon, authenticated, service_role;
grant select on public.pass_revocations to authenticated;
grant select, insert on public.pass_revocations to service_role;

create policy pass_revocations_owner_read on public.pass_revocations
  for select to authenticated using (user_id = (select auth.uid()));

create table public.pass_tombstones (
  id bigint generated always as identity primary key,
  pid text not null check (pid ~ '^pass1\.[A-Za-z0-9_-]{43}$'),
  passport_pubkey text not null check (passport_pubkey ~ '^slh1\.[A-Za-z0-9_-]{43}$'),
  certificate text not null check (char_length(certificate) between 1 and 16384),
  nbf timestamptz not null,
  exp timestamptz not null,
  revoked_at timestamptz,
  tombstoned_at timestamptz not null default now()
);

create unique index pass_tombstones_unrevoked_pid_idx on public.pass_tombstones (pid) where revoked_at is null;
create unique index pass_tombstones_revoked_pid_idx on public.pass_tombstones (pid) where revoked_at is not null;

alter table public.pass_tombstones enable row level security;
revoke all on public.pass_tombstones from public, anon, authenticated, service_role;
grant select on public.pass_tombstones to service_role;

create trigger pass_tombstone_no_mutate
  before update or delete or truncate on public.pass_tombstones
  for each statement execute function public.identity_tombstones_immutable();

create function public.enforce_agent_pass_limit()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_agent record;
begin
  -- Lock the agent row so a concurrent revocation or rotation orders strictly
  -- before (and this insert sees it) or after (and its trigger sees this pass).
  -- Status is not a key column, so the FK's KEY SHARE lock alone would not wait.
  select a.status, a.passport_pubkey, a.previous_passport_pubkey, a.previous_valid_until
    into v_agent
    from public.agents a
   where a.id = new.agent_id and a.user_id = new.user_id
     for share;
  -- Written so that any NULL (no current key, no previous key, no grace end) refuses.
  if found and (
       v_agent.status = 'revoked'
       or (new.passport_pubkey is distinct from v_agent.passport_pubkey
           and (new.passport_pubkey is distinct from v_agent.previous_passport_pubkey
                or coalesce(v_agent.previous_valid_until <= now(), true)))
     ) then
    raise exception 'agent_pass_root_not_current' using errcode = 'check_violation';
  end if;
  -- An unknown agent falls through to the composite FK, which rejects it.

  if new.exp <= now() then
    return new;
  end if;

  -- Serialize registrations for the agent, including passes with a future nbf.
  perform pg_advisory_xact_lock(hashtextextended('agent_pass_limit:' || new.agent_id::text, 0));
  if (
    select count(*) from public.agent_passes p
     where p.agent_id = new.agent_id and p.user_id = new.user_id and p.exp > now()
       and not exists (select 1 from public.pass_revocations r where r.pid = p.pid)
  ) >= 50 then
    raise exception 'agent_pass_limit_reached' using errcode = 'check_violation';
  end if;

  return new;
end;
$$;
revoke all on function public.enforce_agent_pass_limit() from public, anon, authenticated, service_role;

create trigger agent_passes_enforce_limit
  before insert on public.agent_passes
  for each row execute function public.enforce_agent_pass_limit();

create function public.pass_revocations_immutable()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'pass_revocations is append-only: % is not permitted', tg_op
    using errcode = 'check_violation';
end;
$$;
revoke all on function public.pass_revocations_immutable() from public, anon, authenticated, service_role;

create trigger pass_revocations_no_mutate
  before update or delete on public.pass_revocations
  for each row execute function public.pass_revocations_immutable();
create trigger pass_revocations_no_truncate
  before truncate on public.pass_revocations
  for each statement execute function public.pass_revocations_immutable();

create function public.revoke_retired_agent_passes()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_agent_revoked boolean := new.status = 'revoked' and old.status <> 'revoked';
  v_current_retired boolean := old.passport_pubkey is distinct from new.passport_pubkey
    and (old.passport_pubkey is distinct from new.previous_passport_pubkey
         or new.previous_valid_until is null or new.previous_valid_until <= now());
  v_previous_retired boolean := old.previous_passport_pubkey is distinct from new.previous_passport_pubkey
    or coalesce(new.previous_valid_until <= now(), false);
begin
  if not (v_agent_revoked or v_current_retired or v_previous_retired) then
    return new;
  end if;

  insert into public.pass_revocations (pid, user_id, agent_id, passport_pubkey, pass_exp, revoked_at)
  select p.pid, p.user_id, p.agent_id, p.passport_pubkey, p.exp,
         case when p.passport_pubkey = old.previous_passport_pubkey then
           least(now(), old.previous_valid_until,
                 case when old.previous_passport_pubkey = new.previous_passport_pubkey
                      then new.previous_valid_until end)
         else now() end
    from public.agent_passes p
   where p.agent_id = new.id and p.user_id = new.user_id and p.exp > now()
     and (v_agent_revoked
          or (v_current_retired and p.passport_pubkey = old.passport_pubkey)
          or (v_previous_retired and p.passport_pubkey = old.previous_passport_pubkey))
  on conflict (pid) do nothing;

  return new;
end;
$$;
revoke all on function public.revoke_retired_agent_passes() from public, anon, authenticated, service_role;

create trigger agents_revoke_retired_passes
  after update of status, passport_pubkey, previous_passport_pubkey, previous_valid_until on public.agents
  for each row execute function public.revoke_retired_agent_passes();

-- Record revocation while its source pass exists. A later cascade can delete
-- the live revocation in either order without losing its public record.
-- Deletion of an unexpired pass also counts as its revocation.
create function public.record_pass_tombstone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.pass_tombstones (pid, passport_pubkey, certificate, nbf, exp, revoked_at)
    select p.pid, p.passport_pubkey, p.certificate, p.nbf, p.exp, new.revoked_at
      from public.agent_passes p
     where p.pid = new.pid and p.agent_id = new.agent_id and p.user_id = new.user_id
    on conflict (pid) where revoked_at is not null do nothing;
    return new;
  end if;

  -- Deleting a pass's agent or account revokes it from that moment: signatures
  -- made before still verify (spec section 3), later ones from a stolen pass do not.
  -- A pass that had already expired was never revoked and is recorded as such.
  insert into public.pass_tombstones (pid, passport_pubkey, certificate, nbf, exp, revoked_at)
  select old.pid, old.passport_pubkey, old.certificate, old.nbf, old.exp,
         case when old.exp > now() then now() end
   where not exists (select 1 from public.pass_tombstones t where t.pid = old.pid)
  on conflict do nothing;
  return old;
end;
$$;
alter function public.record_pass_tombstone() owner to postgres;
revoke all on function public.record_pass_tombstone() from public, anon, authenticated, service_role;

create trigger pass_revocations_record_tombstone
  after insert on public.pass_revocations
  for each row execute function public.record_pass_tombstone();
create trigger agent_passes_record_tombstone
  before delete on public.agent_passes
  for each row execute function public.record_pass_tombstone();
