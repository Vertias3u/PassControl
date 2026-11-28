-- 0107: a passport key sits in the login lookup ONLY when its holder proved it.
--
-- Owner decision 2026-11-24, after three rounds of security review. Workspace import put
-- each agent's passport key back on the row even though a file proves nothing about who
-- holds the key, and pre-0101 rows carry keys nobody ever proved. Each round found another
-- way to abuse such an unproved key: block its real holder's registration (finding 5),
-- re-squat it between a release and a claim, keep it by revoking the agent, or - worst -
-- have the real holder's own agent sign in and so mark the SQUATTER's row as proved, after
-- which the squatter could revoke it and tombstone the victim's key for good. A first
-- version of this migration released unproved holders when a proved claim arrived; the
-- third review showed that patching each path does not end the class.
--
-- So "proved" becomes a database rule instead of something every code path must remember:
--   1. restored_passport_pubkey: a NOTE of the key an agent had in a file or before this
--      migration. It logs nothing in, appears in no auth lookup and reserves nothing
--      (0035's namespace never reads it). Import writes every restored agent keyless with
--      this note; the owner re-attaches the key with a signed proof (CLI or dashboard), and
--      the note then clears. Export carries it, so an export/import round trip still works.
--   2. Existing unproved current keys move to the note; unproved grace keys are cleared.
--      0101 writes tombstones only for keys that HAD ownership evidence, and 0035 frees the
--      namespace rows, so these keys are genuinely free for their real holders. The agents
--      keep everything else (Direct Agent Keys included).
--   3. Two CHECKs refuse any later write that would put an unproved key back, on any path:
--      the three-argument attach RPC, a key change that does not name passport_owned_at
--      (0101's trigger clears it first), or an unproved grace key.
--
-- The sign-in challenge still marks ownership on first passport sign-in (0101), but after
-- this migration a row can hold a current key only if it is already proved, so that path
-- can no longer adopt someone else's unproved row.
--
-- Apply after 0101 (it reads passport_owned_at / previous_owned and relies on 0101's
-- ownership trigger). On the live database this MOVES the passport key of every agent
-- whose key was never proved by a signature into the note; their owners re-attach it.

alter table public.agents add column restored_passport_pubkey text;
comment on column public.agents.restored_passport_pubkey is
  'A passport key this agent had in a workspace file or before 0107, never proved here. '
  'A note only: not an identity, not in any auth lookup, reserves nothing. Cleared when a '
  'proved key is written. Owner re-attaches the key with a signed proof (0107).';

-- A live agent stays in the login lookup only on a sign-in logged BY ITS CURRENT KEY.
-- 0101 also counts last_seen_at (that decides which deaths are durable, and keeps the public
-- revocation list whole), but last_seen_at belongs to the agent, not the key: before 2.0 a
-- rotation needed no proof, so an agent could sign in with its own key and then rotate onto
-- someone else's (round 4, 2026-11-24). Clearing the evidence first means the move below
-- tombstones nothing (0101 tombstones only an owned key that changes). A revoked agent keeps
-- its evidence, so a key the list already called dead stays dead. (A revoked agent whose key
-- was never proved at all still loses it to the note below, like any unproved key: such a key
-- was never tombstoned, reserves nothing, and the agent stays revoked.)
update public.agents a
   set passport_owned_at = null
 where a.passport_pubkey is not null
   and a.passport_owned_at is not null
   and a.status <> 'revoked'
   and not exists (
     select 1 from public.agent_logs l
      where l.passport_id = a.passport_pubkey and l.user_id = a.user_id
        and l.auth_method in ('passport', 'passport_proof_per_request')
   );

update public.agents a
   set restored_passport_pubkey = a.passport_pubkey, passport_pubkey = null
 where a.passport_pubkey is not null
   and a.passport_owned_at is null;

update public.agents a
   set previous_passport_pubkey = null, previous_valid_until = null
 where a.previous_passport_pubkey is not null
   and not a.previous_owned;

alter table public.agents
  add constraint agents_passport_proved
    check (passport_pubkey is null or passport_owned_at is not null),
  add constraint agents_previous_proved
    check (previous_passport_pubkey is null or previous_owned);

-- A note and a live key never sit on one row (the trigger below clears the note when a key
-- is written; this makes it a rule, not a habit). One workspace holds a given key at most
-- once, as a key OR as a note, so two imports racing each other create one agent, not two
-- (round 4), and that still holds after one of them re-attaches the key (round 4b: a stale
-- import could otherwise add a note for a key the workspace had just put back). Exact
-- because of the CHECK: a row has at most one of the two. Per workspace, because a note
-- reserves nothing across workspaces; live keys are already unique everywhere (0035).
alter table public.agents
  add constraint agents_key_or_note
    check (passport_pubkey is null or restored_passport_pubkey is null);
create unique index agents_user_passport_or_note_unique
  on public.agents (user_id, (coalesce(passport_pubkey, restored_passport_pubkey)))
  where passport_pubkey is not null or restored_passport_pubkey is not null;

-- A proved key written to the agent replaces whatever the note said. Name order puts this
-- after 0101's agents_passport_evidence / agents_passport_ownership, so it sees the final
-- row; a write the CHECKs then refuse rolls this back with it.
create function public.agents_clear_restored_passport()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.passport_pubkey is not null then
    new.restored_passport_pubkey := null;
  end if;
  return new;
end;
$$;
revoke all on function public.agents_clear_restored_passport() from public, anon, authenticated, service_role;

create trigger agents_zz_clear_restored_passport
  before insert or update of passport_pubkey on public.agents
  for each row execute function public.agents_clear_restored_passport();
