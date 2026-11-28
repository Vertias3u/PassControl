-- Browser roles keep the Data API's row privileges (select/insert/update/delete,
-- each still bounded by RLS) and lose the three that are not: REFERENCES and TRIGGER
-- reach the table definition, and TRUNCATE empties a table without consulting RLS.
-- None is reachable through PostgREST (it needs direct SQL as anon/authenticated), so
-- this is defence in depth. Whole-repo review B4-02; owner decision 2026-11-25.
-- Core + Cloud. The Cloud-only tables are handled by 0112 (curated out with them).
-- Order-free with the code: nothing in the app uses these privileges.

revoke references, trigger, truncate on table public.agent_logs from anon, authenticated;
revoke references, trigger, truncate on table public.agents from anon, authenticated;
revoke references, trigger, truncate on table public.api_keys from anon, authenticated;
revoke references, trigger, truncate on table public.delegation_exchanges from anon, authenticated;
revoke references, trigger, truncate on table public.delegation_revocations from anon, authenticated;
revoke references, trigger, truncate on table public.mfa_recovery_codes from anon, authenticated;
revoke references, trigger, truncate on table public.provider_credentials from anon, authenticated;
revoke references, trigger, truncate on table public.users from anon, authenticated;

-- Tables a later migration creates (migrations run as postgres) do not get them either.
-- Supabase's own default grant from supabase_admin is not ours to change; it covers
-- objects supabase_admin creates, which no migration here does.
alter default privileges for role postgres in schema public
  revoke references, trigger, truncate on tables from anon, authenticated;
