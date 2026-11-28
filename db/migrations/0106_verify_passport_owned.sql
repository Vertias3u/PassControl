-- 0106: the public passport check vouches only for a PROVED key.
--
-- Security review 2026-11-24 (Gemini, finding 5). Workspace import restores agents
-- with passport_owned_at null on purpose (a file never proves key possession; the
-- first verified challenge establishes it), but verify_passport v4 matched any row
-- with the key, so /verify and /api/public/v1/passports vouched for an unproved key
-- under the importer's verified owner. /agents/{id}/keys and the live mandate check
-- already require the evidence; this brings the public check in line.
--
-- verify_passport v5 = v4 (0052) with one change, the WHERE clause. Same columns,
-- SECURITY DEFINER, search_path '', service_role execute only. matched_rows still
-- counts every agent answering to the key, so a collision is still refused.
-- Effect on existing data: an agent that has never completed a signed challenge
-- (0101 backfilled evidence from last_seen_at and passport logs) reads as unknown
-- to the public until it does.

drop function if exists public.verify_passport(text);

create function public.verify_passport(p_passport_id text)
returns table (
  passport_pubkey      text,
  status               text,
  created_at           timestamptz,
  expires_at           timestamptz,
  previous_valid_until timestamptz,
  matched_current      boolean,
  matched_rows         bigint,
  owner_kind           text,
  owner_subject        text,
  owner_tier           text,
  owner_verified_at    timestamptz,
  owner_company_id     text,
  owner_company_source text,
  owner_company_name   text,
  owner_company_active boolean,
  owner_company_at     timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    a.passport_pubkey,
    a.status::text,
    a.created_at,
    a.expires_at,
    a.previous_valid_until,
    (a.passport_pubkey = p_passport_id) as matched_current,
    -- How many agents answer to this key at all. The reader refuses when it is
    -- more than one; it never learns which agents, because it has no business
    -- knowing and this RPC is unauthenticated.
    (
      select count(*)
      from public.agents b
      where b.passport_pubkey = p_passport_id
         or b.previous_passport_pubkey = p_passport_id
    ) as matched_rows,
    o.kind,
    o.subject,
    o.tier,
    o.verified_at,
    o.company_id,
    o.company_source,
    o.company_name,
    o.company_active,
    o.company_checked_at
  from public.agents a
  -- `and o.published` stays part of the JOIN, not a WHERE: an unpublished owner
  -- must yield NULL owner columns, not suppress the passport row entirely.
  left join public.agent_owners o
    on o.user_id = a.user_id and o.published
  -- 0106: only a key whose holder has PROVED it (0101's evidence columns): a current
  -- key with passport_owned_at, or a retired key whose ownership carried into grace.
  -- An imported or never-used key is not vouched for until its first signed challenge.
  where (a.passport_pubkey = p_passport_id and a.passport_owned_at is not null)
     or (a.previous_passport_pubkey = p_passport_id and a.previous_owned)
  -- The CURRENT-key match first, so a single row describes the live key when one
  -- agent's own rotation is mid-flight. `matched_rows` above, not the row count
  -- here, is what tells the caller a collision exists — so this stays at one row
  -- and no second tenant's lifecycle state is ever returned.
  order by matched_current desc
  limit 1
$$;

comment on function public.verify_passport(text) is
  'Public passport verification (PAVP). Returns the lifecycle state of one '
  'passport by its public key — matching either the current key or a key still '
  'inside its rotation grace window — plus the expiry and rotation deadlines a '
  'caller needs to judge validity, a published owner assertion with its tier, '
  'and an asserted company register line. matched_current says which column was '
  'matched; matched_rows says how many agents answer to this key, so the caller '
  'can refuse a cross-tenant collision rather than guess an identity — it is a '
  'count, never the identities. Never returns user_id, agent id, name, scopes, '
  'budgets, traffic, or a postal address. SECURITY DEFINER, service_role '
  'execute only. Since 0106: answers only for a key with ownership evidence.';

revoke all on function public.verify_passport(text) from public, anon, authenticated;
grant execute on function public.verify_passport(text) to service_role;
