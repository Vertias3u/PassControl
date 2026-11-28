-- ============================================================================
-- PassControl: permanent identity tombstones.
--
-- A dead passport, a revoked delegation and a released handle are promises to
-- people outside the account, so their record cannot live only in rows that the
-- account's deletion cascades away, or in an audit write that is best-effort.
-- These four tables are that record. Triggers write them in the transaction that
-- causes the death, so every writer and every deletion path is covered.
--
-- Only a passport proved by signature can leave permanent key records.
-- An unproved public-key claim lasts only as long as its account.
--
-- They hold only: the dead passport key and its time, revoked delegation ids and
-- watermark times under their root passport key, and a hash of a deleted
-- account's handle. No account id, agent id, name or email, and no foreign key.
-- The handle hash is pseudonymous, not anonymous: a short handle can be guessed.
--
-- A live passport is NOT retired by deleting its account: export and import move
-- it. Revocations recorded under it follow the key when it is registered again.
--
-- Apply BEFORE deploying the code that reads these tables. The public revocation
-- list answers "unavailable", never a shorter list, if they cannot be read.
-- ============================================================================

lock table public.agents, public.delegation_revocations in share row exclusive mode;

-- Ownership is evidence from a verified proof or successful passport sign-in.
-- Browser roles retain only their existing metadata column grants.
alter table public.agents
  add column passport_owned_at timestamptz,
  add column previous_owned boolean not null default false;

-- Evidence is a logged passport sign-in, or last_seen_at on an agent that never had a
-- Direct Agent Key. last_seen_at ALONE is not: a DAK call stamps it with no passport
-- signature, so an imported, never-proved key used through a DAK would come out owned
-- (round-3 review, 2026-11-24). Revoked DAKs keep their rows, so "never had one" holds.
-- An agent that fails both comes out unproved; 0107 then moves its key to a note and the
-- owner re-attaches it with a signed proof. That is the safe direction.
update public.agents a
   set passport_owned_at = coalesce(a.last_seen_at, now())
 where a.passport_pubkey is not null
   and (exists (
     select 1 from public.agent_logs l
      where l.passport_id = a.passport_pubkey and l.user_id = a.user_id
        and l.auth_method in ('passport', 'passport_proof_per_request')
   ) or (a.last_seen_at is not null and not exists (
     select 1 from public.agent_access_keys k where k.agent_id = a.id
   )));
update public.agents a
   set previous_owned = true
 where a.previous_passport_pubkey is not null
   -- last_seen_at proves the current key only; grace needs its own evidence.
   and exists (
     select 1 from public.agent_logs l
      where l.passport_id = a.previous_passport_pubkey and l.user_id = a.user_id
        and l.auth_method in ('passport', 'passport_proof_per_request')
   );

-- A key change cannot inherit the old key's evidence. A rotation carries the
-- outgoing key's ownership to grace in the same locked row write.
create function public.agents_passport_ownership()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- This branch runs only when the UPDATE explicitly names the evidence
  -- column. Make equal clock ticks distinguishable from inherited evidence
  -- before the key-change trigger runs. Browser roles cannot name this column.
  if tg_nargs > 0 then
    if new.passport_pubkey is distinct from old.passport_pubkey
       and new.passport_owned_at is not null
       and new.passport_owned_at is not distinct from old.passport_owned_at then
      new.passport_owned_at := new.passport_owned_at + interval '1 microsecond';
    end if;
    return new;
  end if;
  if new.passport_pubkey is distinct from old.passport_pubkey then
    if new.passport_owned_at is not distinct from old.passport_owned_at then
      new.passport_owned_at := null;
    end if;
  end if;
  if new.passport_pubkey is null then
    new.passport_owned_at := null;
  end if;
  if new.previous_passport_pubkey is distinct from old.previous_passport_pubkey then
    new.previous_owned := new.previous_passport_pubkey = old.passport_pubkey
                          and old.passport_owned_at is not null;
    new.previous_owned := coalesce(new.previous_owned, false);
  end if;
  if new.previous_passport_pubkey is null then
    new.previous_owned := false;
  end if;
  return new;
end;
$$;
revoke all on function public.agents_passport_ownership() from public, anon, authenticated, service_role;
-- Trigger names order these two BEFORE checks: explicit evidence first.
create trigger agents_passport_evidence
  before update of passport_owned_at on public.agents
  for each row execute function public.agents_passport_ownership('evidence');
create trigger agents_passport_ownership
  before update on public.agents
  for each row execute function public.agents_passport_ownership();

-- Only the verified server-side caller can provide the ownership timestamp.
-- Keep the original three-argument service RPC as an unproved claim.
drop function public.attach_agent_passport(uuid, uuid, text);
create function public.attach_agent_passport(
  p_user_id uuid, p_agent_id uuid, p_passport_pubkey text,
  p_passport_owned_at timestamptz default null
)
returns table (agent_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext(p_passport_pubkey)::bigint);
  if exists (
    select 1 from public.passport_key_namespace n where n.passport_pubkey = p_passport_pubkey
  ) then
    raise exception 'passport_key_in_use' using errcode = 'P0001';
  end if;
  return query update public.agents a
     set passport_pubkey = p_passport_pubkey, passport_owned_at = p_passport_owned_at
   where a.id = p_agent_id and a.user_id = p_user_id
     and a.passport_pubkey is null and a.status <> 'revoked'
  returning a.id;
end;
$$;
revoke all on function public.attach_agent_passport(uuid, uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function public.attach_agent_passport(uuid, uuid, text, timestamptz) to service_role;

-- ── 1. The store ────────────────────────────────────────────────────────────

create table public.passport_tombstones (
  id              uuid primary key default gen_random_uuid(),
  passport_pubkey text not null,
  not_valid_after timestamptz not null,
  -- A death can be found to be earlier (grace cut short), so an earlier instant
  -- is a second row. The earliest one wins; nothing is ever updated.
  unique (passport_pubkey, not_valid_after)
);

create table public.delegation_tombstones (
  id              uuid primary key default gen_random_uuid(),
  passport_pubkey text not null,
  jti             text not null check (jti ~ '^[A-Za-z0-9_-]{16,64}$'),
  revoked_at      timestamptz not null,
  unique (passport_pubkey, jti, revoked_at)
);

create table public.delegation_watermark_tombstones (
  id              uuid primary key default gen_random_uuid(),
  passport_pubkey text not null,
  valid_after     timestamptz not null,
  unique (passport_pubkey, valid_after)
);

-- No time here: an exact deletion time would link the handle to other rows.
create table public.handle_tombstones (
  handle_hash text primary key check (handle_hash ~ '^[0-9a-f]{64}$')
);

alter table public.passport_tombstones enable row level security;
alter table public.delegation_tombstones enable row level security;
alter table public.delegation_watermark_tombstones enable row level security;
alter table public.handle_tombstones enable row level security;

revoke all on public.passport_tombstones, public.delegation_tombstones,
  public.delegation_watermark_tombstones, public.handle_tombstones
  from public, anon, authenticated, service_role;
grant select on public.passport_tombstones, public.delegation_tombstones,
  public.delegation_watermark_tombstones to service_role;

comment on table public.passport_tombstones is
  'Dead passport keys and when they died. Append-only, survives account deletion, written only by triggers.';
comment on table public.delegation_tombstones is
  'Revoked delegation ids under their root passport key. Append-only, survives account deletion.';
comment on table public.delegation_watermark_tombstones is
  'Delegation watermark raises under their root passport key. Append-only, survives account deletion.';
comment on table public.handle_tombstones is
  'SHA-256 of handles whose account was deleted. Never reissued. Pseudonymous, not anonymous.';

-- No trigger-depth exception, unlike 0081: no cascade has business here.
create function public.identity_tombstones_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only: % is not permitted', tg_table_name, tg_op
    using errcode = 'check_violation';
end;
$$;
revoke all on function public.identity_tombstones_immutable() from public, anon, authenticated, service_role;

create trigger passport_tombstone_no_mutate
  before update or delete or truncate on public.passport_tombstones
  for each statement execute function public.identity_tombstones_immutable();
create trigger delegation_tombstone_no_mutate
  before update or delete or truncate on public.delegation_tombstones
  for each statement execute function public.identity_tombstones_immutable();
create trigger delegation_watermark_tombstone_no_mutate
  before update or delete or truncate on public.delegation_watermark_tombstones
  for each statement execute function public.identity_tombstones_immutable();
create trigger handle_tombstone_no_mutate
  before update or delete or truncate on public.handle_tombstones
  for each statement execute function public.identity_tombstones_immutable();

-- ── 2. The namespace keeps a dead key ───────────────────────────────────────
-- 0035's reservation is the arbitration point and what the import dry run reads,
-- so a dead key keeps its reservation instead of growing a second availability rule.

create function public.reserve_tombstoned_passport()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.passport_key_namespace (passport_pubkey)
  values (new.passport_pubkey)
  on conflict do nothing;
  return new;
end;
$$;
revoke all on function public.reserve_tombstoned_passport() from public, anon, authenticated, service_role;

create trigger passport_tombstone_reserve
  after insert on public.passport_tombstones
  for each row execute function public.reserve_tombstoned_passport();

create function public.keep_tombstoned_passport()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.passport_tombstones t where t.passport_pubkey = old.passport_pubkey) then
    return null;
  end if;
  return old;
end;
$$;
revoke all on function public.keep_tombstoned_passport() from public, anon, authenticated, service_role;

create trigger passport_key_namespace_keep_tombstone
  before delete on public.passport_key_namespace
  for each row execute function public.keep_tombstoned_passport();

-- ── 3. Passport deaths, and the refusal to undo one ─────────────────────────
-- AFTER, never BEFORE: an insert that is refused or ignored by ON CONFLICT must
-- not be able to leave a tombstone for a key it did not get. The trigger's name
-- sorts after agents_passport_key_namespace_sync, which must claim first.

create function public.agents_passport_tombstone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_claimed  boolean;
  v_revoked  boolean;
begin
  if tg_op = 'INSERT' then
    v_claimed := new.passport_pubkey is not null;
    v_revoked := new.status = 'revoked';
  else
    v_claimed := new.passport_pubkey is not null
      and (new.passport_pubkey is distinct from old.passport_pubkey
           or (old.status = 'revoked' and new.status <> 'revoked'));
    -- Also a key that lands on a row already revoked: a rotation that read the
    -- agent before the revocation committed writes exactly that.
    v_revoked := new.status = 'revoked'
      and (old.status <> 'revoked' or new.passport_pubkey is distinct from old.passport_pubkey);

    -- Revoked is terminal for an agent that holds a passport, whatever else the
    -- same write changes (found by independent review: un-revoke plus a new key).
    if old.status = 'revoked' and new.status <> 'revoked'
       and (old.passport_pubkey is not null or new.passport_pubkey is not null
            or old.previous_passport_pubkey is not null or new.previous_passport_pubkey is not null) then
      raise exception 'passport_key_in_use' using errcode = 'P0001';
    end if;

    -- A dead key newly placed as a live agent's grace key would sign in again.
    -- Defense in depth: 0035's namespace already refuses this, because section 2
    -- keeps a dead key reserved. No test can tell the two apart; keep both.
    if new.previous_passport_pubkey is not null
       and new.previous_passport_pubkey is distinct from old.previous_passport_pubkey
       and new.status <> 'revoked'
       and exists (select 1 from public.passport_tombstones t
                    where t.passport_pubkey = new.previous_passport_pubkey) then
      raise exception 'passport_key_in_use' using errcode = 'P0001';
    end if;

    -- The same retired key, given a later deadline or none at all.
    if new.previous_passport_pubkey is not null
       and new.previous_passport_pubkey = old.previous_passport_pubkey
       and new.previous_valid_until is distinct from old.previous_valid_until
       and exists (
         select 1 from public.passport_tombstones t
          where t.passport_pubkey = new.previous_passport_pubkey
            and (new.previous_valid_until is null or t.not_valid_after < new.previous_valid_until)
       ) then
      raise exception 'passport_key_in_use' using errcode = 'P0001';
    end if;
  end if;

  -- The same error as a key in use, so callers map it alike and it is no oracle.
  if v_claimed and exists (
    select 1 from public.passport_tombstones t where t.passport_pubkey = new.passport_pubkey
  ) then
    raise exception 'passport_key_in_use' using errcode = 'P0001';
  end if;

  -- A current key that left the row. With a grace window it dies at the deadline.
  if tg_op = 'UPDATE' then
    if old.passport_pubkey is not null and old.passport_owned_at is not null
       and old.passport_pubkey is distinct from new.passport_pubkey
       and old.passport_pubkey is distinct from new.previous_passport_pubkey then
      insert into public.passport_tombstones (passport_pubkey, not_valid_after)
      values (old.passport_pubkey, now())
      on conflict do nothing;
    end if;

    -- A retired key dropped before its deadline stopped signing in just now.
    if old.previous_passport_pubkey is not null and old.previous_owned
       and old.previous_passport_pubkey is distinct from new.previous_passport_pubkey then
      insert into public.passport_tombstones (passport_pubkey, not_valid_after)
      select old.previous_passport_pubkey, now()
       where not exists (
         select 1 from public.passport_tombstones t
          where t.passport_pubkey = old.previous_passport_pubkey
            and t.not_valid_after <= now()
       )
      on conflict do nothing;
    end if;
  end if;

  if new.previous_passport_pubkey is not null and new.previous_owned then
    if v_revoked then
      insert into public.passport_tombstones (passport_pubkey, not_valid_after)
      values (new.previous_passport_pubkey, least(coalesce(new.previous_valid_until, now()), now()))
      on conflict do nothing;
    else
      insert into public.passport_tombstones (passport_pubkey, not_valid_after)
      select new.previous_passport_pubkey, coalesce(new.previous_valid_until, now())
       where not exists (
         select 1 from public.passport_tombstones t
          where t.passport_pubkey = new.previous_passport_pubkey
            and t.not_valid_after <= coalesce(new.previous_valid_until, now())
       )
      on conflict do nothing;
    end if;
  end if;

  if v_revoked and new.passport_pubkey is not null and new.passport_owned_at is not null then
    insert into public.passport_tombstones (passport_pubkey, not_valid_after)
    values (new.passport_pubkey, now())
    on conflict do nothing;
  end if;

  -- A live key that returns (export, delete, import) brings its revocations.
  if v_claimed then
    insert into public.delegation_revocations (user_id, agent_id, jti, revoked_at)
    select new.user_id, new.id, t.jti, min(t.revoked_at)
      from public.delegation_tombstones t
     where t.passport_pubkey = new.passport_pubkey
     group by t.jti
    on conflict (agent_id, jti) do nothing;

    update public.agents a
       set delegations_valid_after = w.valid_after
      from (
        select max(t.valid_after) as valid_after
          from public.delegation_watermark_tombstones t
         where t.passport_pubkey = new.passport_pubkey
      ) w
     where a.id = new.id
       and w.valid_after is not null
       and (a.delegations_valid_after is null or a.delegations_valid_after < w.valid_after);
  end if;

  return new;
end;
$$;
revoke all on function public.agents_passport_tombstone() from public, anon, authenticated, service_role;

create trigger agents_passport_tombstone
  after insert or update of passport_pubkey, previous_passport_pubkey, previous_valid_until, status, passport_owned_at, previous_owned
  on public.agents
  for each row execute function public.agents_passport_tombstone();

-- ── 4. Delegation deaths ────────────────────────────────────────────────────
-- Under the passports the agent held then, as lib/delegation/manage.ts records
-- them: reading its keys later would let a rotation rewrite a published entry.

create function public.delegation_revocation_tombstone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.delegation_tombstones (passport_pubkey, jti, revoked_at)
  select k.passport_pubkey, new.jti, new.revoked_at
    from public.agents a
   cross join lateral (values (a.passport_pubkey, a.passport_owned_at is not null), (a.previous_passport_pubkey, a.previous_owned)) as k(passport_pubkey, owned)
   where a.id = new.agent_id
     and k.passport_pubkey is not null and k.owned
     and not exists (
       select 1 from public.delegation_tombstones t
        where t.passport_pubkey = k.passport_pubkey
          and t.jti = new.jti
          and t.revoked_at <= new.revoked_at
     )
  on conflict do nothing;
  return new;
end;
$$;
revoke all on function public.delegation_revocation_tombstone() from public, anon, authenticated, service_role;

create trigger delegation_revocation_tombstone
  after insert on public.delegation_revocations
  for each row execute function public.delegation_revocation_tombstone();

create function public.delegation_watermark_tombstone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.delegations_valid_after is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.delegations_valid_after is not distinct from old.delegations_valid_after then
      return new;
    end if;
  end if;
  insert into public.delegation_watermark_tombstones (passport_pubkey, valid_after)
  select k.passport_pubkey, new.delegations_valid_after
    from (values (new.passport_pubkey, new.passport_owned_at is not null), (new.previous_passport_pubkey, new.previous_owned)) as k(passport_pubkey, owned)
   where k.passport_pubkey is not null and k.owned
  on conflict do nothing;
  return new;
end;
$$;
revoke all on function public.delegation_watermark_tombstone() from public, anon, authenticated, service_role;

create trigger agents_delegation_watermark_tombstone
  after insert or update of delegations_valid_after on public.agents
  for each row execute function public.delegation_watermark_tombstone();

-- A first successful sign-in can prove an imported key after delegations were
-- revoked. Preserve those enforced deaths once their root is known to be owned.
create function public.agents_owned_delegations()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.delegation_tombstones (passport_pubkey, jti, revoked_at)
  select k.passport_pubkey, r.jti, r.revoked_at
    from public.delegation_revocations r
   cross join lateral (values
     (new.passport_pubkey, new.passport_owned_at is not null),
     (new.previous_passport_pubkey, new.previous_owned)
   ) k(passport_pubkey, owned)
   where r.agent_id = new.id and k.passport_pubkey is not null and k.owned
  on conflict do nothing;
  if new.delegations_valid_after is not null then
    insert into public.delegation_watermark_tombstones (passport_pubkey, valid_after)
    select k.passport_pubkey, new.delegations_valid_after
      from (values (new.passport_pubkey, new.passport_owned_at is not null),
                   (new.previous_passport_pubkey, new.previous_owned)) k(passport_pubkey, owned)
     where k.passport_pubkey is not null and k.owned
    on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.agents_owned_delegations() from public, anon, authenticated, service_role;
create trigger agents_owned_delegations
  after update of passport_owned_at, previous_owned on public.agents
  for each row when (old.passport_owned_at is distinct from new.passport_owned_at
                  or old.previous_owned is distinct from new.previous_owned)
  execute function public.agents_owned_delegations();

-- ── 5. Handles ──────────────────────────────────────────────────────────────

create function public.users_handle_tombstone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.username is not null then
    insert into public.handle_tombstones (handle_hash)
    values (encode(sha256(convert_to(old.username, 'UTF8')), 'hex'))
    on conflict do nothing;
  end if;
  return old;
end;
$$;
revoke all on function public.users_handle_tombstone() from public, anon, authenticated, service_role;

create trigger users_handle_tombstone
  before delete on public.users
  for each row execute function public.users_handle_tombstone();

-- AFTER the unique index has been waited on. A claim that waited for the holder's
-- deletion or rename to commit must see what that transaction retired; 0033's
-- BEFORE check runs ahead of the wait and cannot.
create function public.reject_tombstoned_username()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.username is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.username is not distinct from old.username then
      return new;
    end if;
  end if;
  if exists (
       select 1 from public.handle_tombstones t
        where t.handle_hash = encode(sha256(convert_to(new.username, 'UTF8')), 'hex')
     ) or exists (
       select 1 from public.retired_usernames r where r.username = new.username
     ) then
    raise exception 'handle is retired' using errcode = 'unique_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.reject_tombstoned_username() from public, anon, authenticated, service_role;

create trigger users_reject_tombstoned_username
  after insert or update of username on public.users
  for each row execute function public.reject_tombstoned_username();

-- ── 6. Carry over what is still known ───────────────────────────────────────
-- Everything the list can publish today, plus deaths the rows prove. What an
-- earlier deletion already erased cannot be recovered, and is not guessed.

create function pg_temp.identity_instant(p text)
returns timestamptz
language plpgsql
set search_path = ''
as $$
begin
  if p !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}' then
    return null;
  end if;
  return p::timestamptz;
exception when others then
  return null;
end;
$$;

-- Evidence for historical audit keys can also come from passport call records.
create function pg_temp.identity_owned(p text, p_user_id uuid)
returns boolean
language sql
set search_path = ''
as $$
  select exists (select 1 from public.agents a
    where a.user_id = p_user_id
      and ((a.passport_pubkey = p and a.passport_owned_at is not null)
        or (a.previous_passport_pubkey = p and a.previous_owned)))
    or exists (select 1 from public.agent_logs l where l.passport_id = p and l.user_id = p_user_id
      and l.auth_method in ('passport', 'passport_proof_per_request'));
$$;

-- Revoked agents: when the owner acted, or now where no record of that survives.
insert into public.passport_tombstones (passport_pubkey, not_valid_after)
select k.passport_pubkey,
       case when k.deadline is null then death.at else least(k.deadline, death.at) end
  from public.agents a
 cross join lateral (
   select coalesce(min(l.created_at), now()) as at
     from public.admin_audit l
    where l.action = 'agent.revoke' and l.target_type = 'agent' and l.target_id::text = a.id::text
 ) death
 cross join lateral (values
   (a.passport_pubkey, null::timestamptz, a.passport_owned_at is not null),
   (a.previous_passport_pubkey, a.previous_valid_until, a.previous_owned)
 ) as k(passport_pubkey, deadline, owned)
 where a.status = 'revoked' and k.passport_pubkey is not null and k.owned
on conflict do nothing;

insert into public.passport_tombstones (passport_pubkey, not_valid_after)
select a.previous_passport_pubkey, coalesce(a.previous_valid_until, now())
  from public.agents a
 where a.previous_passport_pubkey is not null and a.previous_owned
on conflict do nothing;

insert into public.passport_tombstones (passport_pubkey, not_valid_after)
select l.metadata ->> 'from', d.at
  from public.admin_audit l
 cross join lateral (select pg_temp.identity_instant(l.metadata ->> 'previous_valid_until') as at) d
 where l.action = 'agent.update'
   and l.metadata -> 'rotated' = 'true'::jsonb
   and jsonb_typeof(l.metadata -> 'from') = 'string'
   and length(l.metadata ->> 'from') between 1 and 128
   and pg_temp.identity_owned(l.metadata ->> 'from', l.user_id)
   and d.at is not null
on conflict do nothing;

with recorded as (
  select l.metadata, l.created_at, p.value #>> '{}' as passport_pubkey
    from public.admin_audit l
   cross join lateral jsonb_array_elements(
     case when jsonb_typeof(l.metadata -> 'passports') = 'array'
          then l.metadata -> 'passports' else '[]'::jsonb end
   ) as p(value)
   where l.action = 'agent.delegation_revoke'
     and l.target_type = 'agent'
     and jsonb_typeof(p.value) = 'string'
     and length(p.value #>> '{}') between 1 and 128
     and pg_temp.identity_owned(p.value #>> '{}', l.user_id)
), jtis as (
  insert into public.delegation_tombstones (passport_pubkey, jti, revoked_at)
  select r.passport_pubkey, r.metadata ->> 'jti', r.created_at
    from recorded r
   where r.metadata -> 'all' = 'false'::jsonb
     and r.metadata ->> 'jti' ~ '^[A-Za-z0-9_-]{16,64}$'
  on conflict do nothing
)
insert into public.delegation_watermark_tombstones (passport_pubkey, valid_after)
select r.passport_pubkey, d.at
  from recorded r
 cross join lateral (select pg_temp.identity_instant(r.metadata ->> 'valid_after') as at) d
 where r.metadata -> 'all' = 'true'::jsonb
   and d.at is not null
on conflict do nothing;

-- A revocation or watermark whose audit write was lost: the gateway enforces it
-- for the agent's present key, so that is the one key it can be truly said of.
insert into public.delegation_tombstones (passport_pubkey, jti, revoked_at)
select a.passport_pubkey, r.jti, r.revoked_at
  from public.delegation_revocations r
  join public.agents a on a.id = r.agent_id
 where a.passport_pubkey is not null and a.passport_owned_at is not null
   and not exists (
     select 1 from public.admin_audit l
      where l.action = 'agent.delegation_revoke'
        and l.target_id::text = a.id::text
        and l.metadata ->> 'jti' = r.jti
   )
on conflict do nothing;

insert into public.delegation_watermark_tombstones (passport_pubkey, valid_after)
select a.passport_pubkey, a.delegations_valid_after
  from public.agents a
 where a.passport_pubkey is not null and a.passport_owned_at is not null
   and a.delegations_valid_after is not null
   and not exists (
     select 1 from public.admin_audit l
      where l.action = 'agent.delegation_revoke'
        and l.target_id::text = a.id::text
        and l.metadata -> 'all' = 'true'::jsonb
        -- This raise, not just any: an earlier one does not stand in for it.
        and pg_temp.identity_instant(l.metadata ->> 'valid_after') = a.delegations_valid_after
   )
on conflict do nothing;

drop function pg_temp.identity_instant(text);
drop function pg_temp.identity_owned(text, uuid);

-- An agent already running on a key this instance published as dead is left
-- alone: switching it off is the operator's decision. It can rotate away.
do $$
declare
  v_count bigint;
begin
  select count(*) into v_count
    from public.agents a
   where a.status <> 'revoked'
     and exists (select 1 from public.passport_tombstones t where t.passport_pubkey = a.passport_pubkey);
  if v_count > 0 then
    raise warning 'identity_tombstones: % agent(s) hold a passport this instance lists as dead; rotate them', v_count;
  end if;
end;
$$;
