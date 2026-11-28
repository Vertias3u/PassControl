-- Best-effort agent spend mirrors must survive a committed RPC whose reply was
-- lost: an immediate retry carries the same settlement attempt UUID.
-- Core + Cloud. Apply BEFORE the code that calls increment_agent_spend_once.
-- Keep increment_agent_spend(uuid,bigint,bigint) intact for rolling deploys.

create table if not exists public.agent_spend_mirror_attempts (
  attempt_id uuid primary key,
  agent_id uuid not null references public.agents(id) on delete cascade,
  created_at timestamptz not null default pg_catalog.now()
);
create index if not exists agent_spend_mirror_attempts_agent_idx
  on public.agent_spend_mirror_attempts (agent_id);
create index if not exists agent_spend_mirror_attempts_created_idx
  on public.agent_spend_mirror_attempts (created_at);

alter table public.agent_spend_mirror_attempts enable row level security;
-- No browser policies or grants; only the server calls this function.
revoke all on table public.agent_spend_mirror_attempts from public, anon, authenticated;
grant all on table public.agent_spend_mirror_attempts to service_role;
comment on table public.agent_spend_mirror_attempts is
  'Short-lived spend-mirror deduplication keys; service-role only, pruned after one day.';

create or replace function public.increment_agent_spend_once(
  p_attempt_id uuid,
  p_agent_id uuid,
  p_tokens bigint,
  p_microcents bigint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Each call contributes one key and removes up to 128 expired keys globally,
  -- including inactive agents. The timestamp index bounds the lookup; skip
  -- locked avoids waiting on another call's cleanup. A day comfortably outlives
  -- the immediate retry. This is not a permanent replay ledger.
  delete from public.agent_spend_mirror_attempts a
   where a.attempt_id in (
     select old.attempt_id from public.agent_spend_mirror_attempts old
      where old.created_at < pg_catalog.now() - interval '1 day'
      order by old.created_at
      limit 128
      for update skip locked
   );

  -- The unique insert arbitrates concurrent retries. The marker and increment
  -- share the transaction: neither can commit without the other.
  with inserted as (
    insert into public.agent_spend_mirror_attempts (attempt_id, agent_id)
    values (p_attempt_id, p_agent_id)
    on conflict (attempt_id) do nothing
    returning agent_id
  )
  update public.agents a
     set spent_tokens = a.spent_tokens + coalesce(p_tokens, 0),
         spent_microcents = a.spent_microcents + coalesce(p_microcents, 0)
    from inserted i
   where a.id = i.agent_id;
end;
$$;

revoke all on function public.increment_agent_spend_once(uuid, uuid, bigint, bigint) from public, anon, authenticated;
grant execute on function public.increment_agent_spend_once(uuid, uuid, bigint, bigint) to service_role;
comment on function public.increment_agent_spend_once(uuid, uuid, bigint, bigint) is
  'Mirror a settlement once per attempt UUID within the one-day retry window; duplicate attempts succeed without incrementing.';
