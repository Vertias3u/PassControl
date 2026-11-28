import { expect } from "vitest";
import { databaseIt, psql } from "./support/tenancy-database";

// B4-01: catalog-only. Do not SET ROLE or invoke denied functions: the local
// Postgres image can crash on that path. On 0113 this fails for agents/api_keys
// column UPDATE and both roles' I/U/D on logs, audit and checkpoint.
databaseIt("browser roles have no table or column write authority on the B4 tables", () => {
  const rows = psql(`
    with targets as (
      select c.oid, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in
        ('agents','api_keys','admin_audit','agent_logs','agent_spend_checkpoint')
    ), roles(role_name) as (values ('anon'), ('authenticated')),
    writes(privilege) as (values ('INSERT'), ('UPDATE'), ('DELETE'))
    select t.relname || ' ' || r.role_name || ' ' || w.privilege
      from targets t cross join roles r cross join writes w
      where has_table_privilege(r.role_name, t.oid, w.privilege)
    union all
    select t.relname || '.' || a.attname || ' ' || r.role_name || ' ' || cw.privilege
      from targets t join pg_attribute a on a.attrelid=t.oid and a.attnum>0 and not a.attisdropped
      cross join roles r cross join (values ('INSERT'), ('UPDATE')) cw(privilege)
      where has_column_privilege(r.role_name,t.oid,a.attnum,cw.privilege)
    order by 1;
  `).trim();
  expect(rows).toBe("");
  // An empty result cannot silently pass if the table inventory was misspelled.
  expect(psql(`select count(*) from information_schema.tables where table_schema='public'
    and table_name in ('agents','api_keys','admin_audit','agent_logs','agent_spend_checkpoint');`).trim()).toBe("5");
});

// Gemini's independent B4-01 inventory: a table added by a later migration must not
// come with browser write grants either (0111 did the same for REFERENCES/TRIGGER/TRUNCATE).
databaseIt("tables created later by the migration owner get no browser write grants", () => {
  const out = psql(`begin;
    create table public._pc_b401_default_acl_probe (id int);
    select count(*) from information_schema.role_table_grants
      where table_schema = 'public' and table_name = '_pc_b401_default_acl_probe'
        and grantee in ('anon', 'authenticated')
        and privilege_type in ('INSERT', 'UPDATE', 'DELETE');
    rollback;`).trim().split("\n").filter(Boolean);
  expect(out.at(-1)).toBe("0");
});
