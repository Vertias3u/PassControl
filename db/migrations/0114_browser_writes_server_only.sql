-- Core: table writes must pass server validation, ownership, audit and cache paths.
-- Deploy the B4-01 server code BEFORE applying this migration: older dashboard
-- actions still write agents/api_keys with the signed-in user's Postgres role.
-- SELECT grants and tenant RLS policies are unchanged. Service-role authority
-- is unchanged; its callers must explicitly filter by the verified owner.

-- Remove column ACLs explicitly as well as table ACLs. A table-level REVOKE
-- alone must not leave an independently granted column writable.
revoke update (name, allowed_scopes, budget_tokens, budget_cents, fallbacks,
  budget_period, budget_period_cents, pause_percent, pause_action,
  pause_switch_provider, pause_switch_model)
  on public.agents from anon, authenticated;
revoke update (revoked_at) on public.api_keys from anon, authenticated;

revoke insert, update, delete on table public.agents, public.api_keys,
  public.admin_audit, public.agent_logs, public.agent_spend_checkpoint
  from anon, authenticated;

comment on table public.agents is
  'Agent passports. Browser roles may read their own rows through RLS; all table '
  'writes run server-side with explicit ownership, validation, audit and cache handling. See 0114.';
comment on table public.api_keys is
  'Control-plane developer keys. Browser roles may read their own metadata through RLS; '
  'minting and revocation run server-side with explicit ownership. See 0114.';

-- Tables created by later migrations must not arrive writable either (Gemini's
-- independent B4-01 inventory; 0111 did the same for REFERENCES/TRIGGER/TRUNCATE).
alter default privileges for role postgres in schema public
  revoke insert, update, delete on tables from anon, authenticated;
