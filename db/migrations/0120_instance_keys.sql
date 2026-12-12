-- Deployment-wide public keys. Private seeds are never written to this table.
create table public.instance_keys (
  kid text primary key,
  alg text not null check (alg in ('ML-DSA-44', 'SLH-DSA-SHA2-128s')),
  use text not null check (use in ('instance', 'checkpoint', 'root')),
  pub text not null,
  certificate text,
  nbf bigint not null,
  exp bigint not null,
  retired_at timestamptz,
  created_at timestamptz not null default now(),
  constraint instance_keys_algorithm_by_use check (use = 'instance' or alg = 'SLH-DSA-SHA2-128s'),
  constraint instance_keys_certificate_by_use check ((use = 'root') = (certificate is null)),
  constraint instance_keys_certificate_window check (use = 'root' or nbf < exp)
);

alter table public.instance_keys enable row level security;
revoke all on table public.instance_keys from public, anon, authenticated, service_role;
grant select on table public.instance_keys to service_role;
