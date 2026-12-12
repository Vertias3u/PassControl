-- Permanent commitment to the Ed25519 artifacts visible at cutover.
-- Archive tables carry hashes and positions only, with no source-row foreign keys.
create table public.archive_freeze_state (
  singleton boolean primary key default true check (singleton),
  leaf_count bigint not null check (leaf_count between 0 and 9007199254740991),
  root bytea check (octet_length(root) = 32),
  cutover bigint not null check (cutover >= 0),
  check ((leaf_count = 0) = (root is null))
);
create table public.archive_leaves (
  jws_sha256 text primary key check (length(jws_sha256) = 64 and jws_sha256 ~ '^[0-9a-f]{64}$'),
  leaf_hash bytea not null check (octet_length(leaf_hash) = 32),
  leaf_index bigint not null unique check (leaf_index >= 0)
);
create table public.archive_nodes (
  depth integer not null check (depth > 0),
  node_index bigint not null check (node_index >= 0),
  hash bytea not null check (octet_length(hash) = 32),
  primary key (depth, node_index)
);

alter table public.archive_freeze_state enable row level security;
alter table public.archive_leaves enable row level security;
alter table public.archive_nodes enable row level security;
revoke all on public.archive_freeze_state, public.archive_leaves, public.archive_nodes
  from public, anon, authenticated, service_role;
grant select, insert on public.archive_freeze_state, public.archive_leaves, public.archive_nodes to service_role;
grant select on public.agent_logs to service_role;
do $$
begin
  if to_regclass('public.receipt_statements') is not null then
    grant select on public.receipt_statements to service_role;
  end if;
  if to_regclass('public.session_seals') is not null then
    grant select on public.session_seals to service_role;
  end if;
end;
$$;

create function public.archive_freeze(p_dry_run boolean) returns jsonb
language plpgsql strict security invoker set search_path = ''
as $$
declare
  sources text := $source$
    select 'agent_logs'::text as source, id as row_id, created_at, receipt as jws
      from public.agent_logs where receipt is not null
  $source$;
  frozen_at bigint;
  total bigint;
  width bigint;
  level integer := 0;
  tree_root bytea;
begin
  if not p_dry_run then
    -- Serialize concurrent commits. The singleton also prevents a second
    -- freeze under an older transaction snapshot and records an empty freeze.
    perform pg_advisory_xact_lock(127, 1);
  end if;
  if exists (select 1 from public.archive_freeze_state) then
    raise exception 'Ed25519 archive is already frozen';
  end if;

  -- The hosted ledgers may be absent from the self-host mirror.
  if to_regclass('public.receipt_statements') is not null then
    sources := sources || $source$
      union all
      select 'receipt_statements', id, created_at, statement from public.receipt_statements
    $source$;
  end if;
  if to_regclass('public.session_seals') is not null then
    sources := sources || $source$
      union all
      select 'session_seals', id, created_at, seal from public.session_seals
    $source$;
  end if;
  if to_regclass('public.mandate_acts') is not null then
    sources := sources || $source$
      union all
      select 'mandate_acts', id, created_at, answer->>'receipt'
        from public.mandate_acts where jsonb_typeof(answer->'receipt') = 'string'
    $source$;
  end if;
  if to_regclass('public.standing_things') is not null then
    sources := sources || $source$
      union all
      select 'standing_things', id, created_at, ending_receipt
        from public.standing_things where ending_receipt is not null
    $source$;
  end if;

  -- One statement reads all sources. Cutover operations must pause legacy
  -- writers and drain in-flight transactions before taking this snapshot.
  frozen_at := floor(extract(epoch from clock_timestamp()))::bigint;
  execute $query$
    create temporary table archive_work_leaves on commit drop as
    with candidates as (
      select *, split_part(jws, '.', 1) as protected from ($query$ || sources || $query$) s
    ), hashes as (
      select source, created_at, row_id, encode(sha256(convert_to(jws, 'utf8')), 'hex') as jws_sha256,
        sha256('\x00'::bytea || convert_to(jws, 'utf8')) as leaf_hash
      from candidates
      where (convert_from(decode(translate(protected, '-_', '+/') ||
        repeat('=', (4 - length(protected) % 4) % 4), 'base64'), 'utf8')::jsonb->>'alg') = 'EdDSA'
    ), unique_artifacts as (
      select distinct on (jws_sha256) * from hashes
        order by jws_sha256, source collate "C", created_at, row_id
    )
    select jws_sha256, leaf_hash, row_number() over (order by source collate "C", created_at, row_id) - 1 as leaf_index
      from unique_artifacts
  $query$;

  select count(*) into total from pg_temp.archive_work_leaves;
  create temporary table archive_work_nodes (
    depth integer, node_index bigint, hash bytea not null, primary key (depth, node_index)
  ) on commit drop;
  insert into pg_temp.archive_work_nodes select 0, leaf_index, leaf_hash from pg_temp.archive_work_leaves;
  width := total;
  while width > 1 loop
    insert into pg_temp.archive_work_nodes
      select level + 1, l.node_index / 2,
        case when r.hash is null then l.hash else sha256('\x01'::bytea || l.hash || r.hash) end
      from pg_temp.archive_work_nodes l
      left join pg_temp.archive_work_nodes r on r.depth = level and r.node_index = l.node_index + 1
      where l.depth = level and l.node_index % 2 = 0;
    width := (width + 1) / 2;
    level := level + 1;
  end loop;
  select hash into tree_root from pg_temp.archive_work_nodes where depth = level and node_index = 0;

  if not p_dry_run then
    insert into public.archive_freeze_state (root, leaf_count, cutover) values (tree_root, total, frozen_at);
    insert into public.archive_leaves select jws_sha256, leaf_hash, leaf_index from pg_temp.archive_work_leaves;
    insert into public.archive_nodes select depth, node_index, hash from pg_temp.archive_work_nodes where depth > 0;
  end if;
  drop table pg_temp.archive_work_nodes, pg_temp.archive_work_leaves;
  return jsonb_build_object('root', translate(rtrim(encode(tree_root, 'base64'), '='), '+/', '-_'),
    'leaf_count', total, 'cutover', frozen_at);
end;
$$;

create function public.archive_public_inclusion(p_jws_sha256 text) returns jsonb
language plpgsql stable strict security invoker set search_path = ''
as $$
declare
  target record;
  idx bigint;
  width bigint;
  sibling bigint;
  level integer := 0;
  sibling_hash bytea;
  proof text[] := '{}';
begin
  select a.leaf_index, f.leaf_count into target
    from public.archive_leaves a cross join public.archive_freeze_state f
    where a.jws_sha256 = p_jws_sha256;
  if not found then return null; end if;
  idx := target.leaf_index;
  width := target.leaf_count;
  while width > 1 loop
    sibling := case when idx % 2 = 1 then idx - 1 else idx + 1 end;
    if sibling < width then
      if level = 0 then
        select leaf_hash into strict sibling_hash from public.archive_leaves where leaf_index = sibling;
      else
        select hash into strict sibling_hash from public.archive_nodes where depth = level and node_index = sibling;
      end if;
      proof := array_append(proof, encode(sibling_hash, 'hex'));
    end if;
    idx := idx / 2;
    width := (width + 1) / 2;
    level := level + 1;
  end loop;
  return jsonb_build_object('leaf_index', target.leaf_index, 'leaf_count', target.leaf_count, 'proof', to_jsonb(proof));
end;
$$;

revoke all on function public.archive_freeze(boolean), public.archive_public_inclusion(text)
  from public, anon, authenticated;
grant execute on function public.archive_freeze(boolean), public.archive_public_inclusion(text)
  to service_role;
