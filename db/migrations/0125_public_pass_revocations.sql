-- Lead with the passport so another account's revocations do not grow the
-- expiry range scanned for this document. 0124 already indexes tombstones by
-- passport for the separate historical existence lookup.
create index pass_revocations_passport_exp_idx on public.pass_revocations (passport_pubkey, pass_exp);
create index pass_tombstones_passport_revoked_exp_idx on public.pass_tombstones (passport_pubkey, exp)
  where revoked_at is not null;

-- A scalar JSON result avoids PostgREST row pagination. The stable SELECT
-- observes a single MVCC snapshot, including concurrent account deletion.
create function public.public_pass_revocations(p_passport text, p_cutoff timestamptz) returns jsonb
language sql stable
security invoker
set search_path = ''
as $$
  with evidence as (
    select r.pid, r.revoked_at, r.pass_exp as exp
    from public.pass_revocations r
    where r.passport_pubkey = p_passport and r.pass_exp > p_cutoff
    union all
    select t.pid, t.revoked_at, t.exp
    from public.pass_tombstones t
    where t.passport_pubkey = p_passport and t.revoked_at is not null and t.exp > p_cutoff
  ), revocations as (
    -- The durable tombstone and live row can describe the same revocation.
    select distinct on (pid) pid, revoked_at, exp
    from evidence
    order by pid, revoked_at, exp
  )
  select case when count(*) > 0 then
    jsonb_agg(jsonb_build_object('pid', pid, 'revoked_at', revoked_at, 'exp', exp) order by pid collate "C")
  when exists (
    select 1 from public.agents a
    where a.passport_pubkey = p_passport or a.previous_passport_pubkey = p_passport
  ) or exists (
    select 1 from public.passport_tombstones t where t.passport_pubkey = p_passport
  ) or exists (
    select 1 from public.pass_tombstones t where t.passport_pubkey = p_passport
  ) then '[]'::jsonb
  else null end
  from revocations;
$$;
revoke all on function public.public_pass_revocations(text, timestamptz) from public, anon, authenticated;
grant execute on function public.public_pass_revocations(text, timestamptz) to service_role;
