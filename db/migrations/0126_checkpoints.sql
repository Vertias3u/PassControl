-- Hourly receipt commitments. Evidence survives deletion of a source row.
create table public.checkpoints (
  seq bigint primary key check (seq >= 0),
  covered_until timestamptz not null unique,
  jws text not null,
  root bytea not null check (octet_length(root) = 32),
  tree_size integer not null check (tree_size > 0),
  built_at timestamptz not null check (built_at >= covered_until)
);

create table public.checkpoint_leaves (
  source text not null check (source in ('agent_logs', 'standing_things', 'mandate_acts')),
  row_id uuid not null,
  checkpoint_seq bigint not null references public.checkpoints(seq),
  leaf_index integer not null check (leaf_index >= 0),
  leaf_hash bytea not null check (octet_length(leaf_hash) = 32),
  primary key (source, row_id),
  unique (checkpoint_seq, leaf_index)
);

-- Proof reads perform indexed lookups. Build the public receipt ID directory and
-- Merkle levels in the same transaction that commits the checkpoint.
create table public.checkpoint_receipt_ids (
  receipt_id uuid primary key,
  seq bigint not null,
  leaf_index integer not null,
  foreign key (seq, leaf_index) references public.checkpoint_leaves(checkpoint_seq, leaf_index)
);
create table public.checkpoint_nodes (
  seq bigint not null references public.checkpoints(seq),
  depth integer not null,
  node_index integer not null,
  hash bytea not null check (octet_length(hash) = 32),
  primary key (seq, depth, node_index)
);

alter table public.checkpoints enable row level security;
alter table public.checkpoint_leaves enable row level security;
alter table public.checkpoint_receipt_ids enable row level security;
alter table public.checkpoint_nodes enable row level security;
revoke all on public.checkpoints, public.checkpoint_leaves, public.checkpoint_receipt_ids, public.checkpoint_nodes
  from public, anon, authenticated, service_role;
grant select, insert on public.checkpoints, public.checkpoint_leaves, public.checkpoint_receipt_ids, public.checkpoint_nodes
  to service_role;
grant select on public.agent_logs to service_role;

-- The public address is the signed jti, which differs from the row ID used by
-- some ledgers. Extract it from the same receipt bytes used to hash the leaf.
create function public.checkpoint_receipt_id(p_jws text) returns uuid
language plpgsql immutable strict security invoker set search_path = ''
as $$
declare
  payload text := split_part(p_jws, '.', 2);
  receipt_id text;
begin
  receipt_id := convert_from(decode(translate(payload, '-_', '+/') ||
    repeat('=', (4 - length(payload) % 4) % 4), 'base64'), 'utf8')::jsonb->>'jti';
  if length(receipt_id) = 36 and receipt_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    return receipt_id::uuid;
  end if;
  return null;
exception when data_exception then
  return null;
end;
$$;

-- The public self-host mirror may omit the two Cloud ledgers.
create index agent_logs_checkpoint_created_at_idx on public.agent_logs (created_at, id)
  where receipt is not null;
do $$
begin
  if to_regclass('public.standing_things') is not null then
    create index standing_things_checkpoint_created_at_idx on public.standing_things (created_at, id)
      where ending_receipt is not null;
  end if;
  if to_regclass('public.mandate_acts') is not null then
    create index mandate_acts_checkpoint_created_at_idx on public.mandate_acts (created_at, id)
      where jsonb_typeof(answer->'receipt') = 'string';
  end if;
end;
$$;

-- A stable function keeps the chain head and source rows in the same snapshot.
-- At 208 bytes per row including its separator, 4500 rows leave room for the
-- checkpoint JWS in a sub-1 MB commit request. Overflow stays eligible.
create function public.checkpoint_prepare(p_hour timestamptz) returns jsonb
language plpgsql stable security invoker
set search_path = ''
as $$
declare
  head public.checkpoints%rowtype;
  leaves jsonb;
  batch_cap constant integer := 4500;
  ledger record;
  sources text;
begin
  if p_hour <= (select max(covered_until) from public.checkpoints) then
    return null;
  end if;
  select * into head from public.checkpoints order by seq desc limit 1;

  -- Each ordered source can stop at the cap before the global merge.
  for ledger in
    select * from (values
      ('agent_logs', 'receipt', 'receipt is not null'),
      ('standing_things', 'ending_receipt', 'ending_receipt is not null'),
      ('mandate_acts', $expr$answer->>'receipt'$expr$, $expr$jsonb_typeof(answer->'receipt') = 'string'$expr$)
    ) ledgers(name, receipt, predicate)
  loop
    if to_regclass(format('public.%I', ledger.name)) is not null then
      sources := concat_ws(' union all ', sources, format($source$
        (select %L::text as source, s.id as row_id, s.created_at, %s as receipt
          from public.%I s where %s and s.created_at < $1
          and not exists (select 1 from public.checkpoint_leaves l
            where l.source = %L and l.row_id = s.id)
          order by s.created_at, s.id limit $2)
      $source$, ledger.name, ledger.receipt, ledger.name, ledger.predicate, ledger.name));
    end if;
  end loop;

  execute $query$
    select coalesce(jsonb_agg(jsonb_build_object(
      'source', s.source, 'row_id', s.row_id,
      'receipt_id', public.checkpoint_receipt_id(s.receipt),
      'leaf_hash', encode(sha256('\x00'::bytea || convert_to(s.receipt, 'utf8')), 'hex'))
      order by s.created_at, s.source collate "C", s.row_id), '[]'::jsonb)
    from (
      select * from ($query$ || sources || $query$) candidates
      order by created_at, source collate "C", row_id limit $2
    ) s
  $query$ into leaves using p_hour, batch_cap;

  return jsonb_build_object('seq', coalesce(head.seq + 1, 0), 'prev_jws', head.jws, 'rows', leaves);
end;
$$;

create function public.checkpoint_commit(
  p_seq bigint, p_covered_until timestamptz, p_jws text, p_root text, p_built_at timestamptz, p_rows jsonb
) returns boolean
language plpgsql security invoker
set search_path = ''
as $$
declare
  next_seq bigint;
  latest_hour timestamptz;
  tree_size integer;
  tree_depth integer := 0;
  level bytea[];
  expected_root bytea := decode(p_root, 'hex');
begin
  perform pg_advisory_xact_lock(hashtextextended('checkpoint_commit', 0));

  select coalesce(max(seq) + 1, 0), max(covered_until)
    into next_seq, latest_hour from public.checkpoints;
  if p_seq is distinct from next_seq or p_covered_until <= latest_hour then
    return false;
  end if;
  tree_size := jsonb_array_length(p_rows);

  insert into public.checkpoints (seq, covered_until, jws, root, tree_size, built_at)
  values (p_seq, p_covered_until, p_jws, expected_root, tree_size, p_built_at);

  insert into public.checkpoint_leaves (source, row_id, checkpoint_seq, leaf_index, leaf_hash)
  select item->>'source', (item->>'row_id')::uuid, p_seq, ordinality - 1, decode(item->>'leaf_hash', 'hex')
  from jsonb_array_elements(p_rows) with ordinality as rows(item, ordinality);

  insert into public.checkpoint_receipt_ids (receipt_id, seq, leaf_index)
  select (item->>'receipt_id')::uuid, p_seq, ordinality - 1
  from jsonb_array_elements(p_rows) with ordinality as rows(item, ordinality)
  where item->>'receipt_id' is not null
  order by ordinality
  on conflict (receipt_id) do nothing;

  select array_agg(leaf_hash order by leaf_index) into level
    from public.checkpoint_leaves where checkpoint_seq = p_seq;
  -- Match merkleRoot: prefix each pair with 0x01 and promote odd nodes unchanged.
  while cardinality(level) > 1 loop
    select array_agg(
      case when sibling is null then hash
        else sha256('\x01'::bytea || hash || sibling) end order by i
    ) into level
    from (
      select hash, lead(hash) over (order by i) as sibling, i
      from unnest(level) with ordinality as hashes(hash, i)
    ) pairs
    where i % 2 = 1;
    tree_depth := tree_depth + 1;
    -- The root is stored in checkpoints. Proofs only need levels below it.
    if cardinality(level) > 1 then
      insert into public.checkpoint_nodes (seq, depth, node_index, hash)
      select p_seq, tree_depth, i - 1, hash from unnest(level) with ordinality as hashes(hash, i);
    end if;
  end loop;
  if level[1] is distinct from expected_root then
    raise exception 'checkpoint_root_mismatch' using errcode = 'check_violation';
  end if;
  return true;
end;
$$;

create function public.checkpoint_public_page(p_after bigint) returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('seq', seq, 'jws', jws) order by seq), '[]'::jsonb)
    from (select seq, jws from public.checkpoints where seq > p_after order by seq limit 101) page;
$$;

create function public.checkpoint_public_one(p_seq bigint) returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select jsonb_build_object('seq', seq, 'jws', jws) from public.checkpoints where seq = p_seq;
$$;

create function public.checkpoint_public_inclusion(p_receipt_id uuid) returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare
  target record;
  idx bigint;
  width bigint;
  sibling bigint;
  path_depth integer := 0;
  sibling_hash bytea;
  proof text[] := '{}';
begin
  select c.seq, c.tree_size, r.leaf_index into target
    from public.checkpoint_receipt_ids r join public.checkpoints c on c.seq = r.seq
    where r.receipt_id = p_receipt_id;
  if not found then return null; end if;
  idx := target.leaf_index;
  width := target.tree_size;
  while width > 1 loop
    sibling := case when idx % 2 = 1 then idx - 1 else idx + 1 end;
    if sibling < width then
      if path_depth = 0 then
        select leaf_hash into strict sibling_hash from public.checkpoint_leaves
          where checkpoint_seq = target.seq and leaf_index = sibling;
      else
        select n.hash into strict sibling_hash from public.checkpoint_nodes n
          where n.seq = target.seq and n.depth = path_depth and n.node_index = sibling;
      end if;
      proof := array_append(proof, encode(sibling_hash, 'hex'));
    end if;
    idx := idx / 2;
    width := (width + 1) / 2;
    path_depth := path_depth + 1;
  end loop;
  return jsonb_build_object('seq', target.seq, 'leaf_index', target.leaf_index,
    'tree_size', target.tree_size, 'proof', to_jsonb(proof));
end;
$$;

revoke all on function public.checkpoint_receipt_id(text), public.checkpoint_prepare(timestamptz),
  public.checkpoint_commit(bigint, timestamptz, text, text, timestamptz, jsonb),
  public.checkpoint_public_page(bigint), public.checkpoint_public_one(bigint),
  public.checkpoint_public_inclusion(uuid) from public, anon, authenticated;
grant execute on function public.checkpoint_receipt_id(text), public.checkpoint_prepare(timestamptz),
  public.checkpoint_commit(bigint, timestamptz, text, text, timestamptz, jsonb),
  public.checkpoint_public_page(bigint), public.checkpoint_public_one(bigint),
  public.checkpoint_public_inclusion(uuid) to service_role;

-- Enable the extensions before applying the migration on a hosted scheduler.
-- The extension-free self-host schema uses the lazy trigger or the CLI.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net') then
    perform cron.schedule('passcontrol-checkpoint-build', '3 * * * *', $job$
      select net.http_post(url := config.url, timeout_milliseconds := 120000)
      from (select nullif(current_setting('passcontrol.checkpoint_build_url', true), '') as url) config
      where config.url is not null;
    $job$);
  end if;
end;
$$;
