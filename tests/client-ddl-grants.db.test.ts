import { expect } from "vitest";
import { databaseIt, psql } from "./support/tenancy-database";

// Owner decision 2026-11-25 (review B4-02): browser roles keep the Data API's row
// privileges and nothing that bypasses RLS or reaches the table definition. Read from the
// real catalog of the migrated local stack, not from the migration text.
databaseIt("no public table grants REFERENCES, TRIGGER or TRUNCATE to anon or authenticated", () => {
  const rows = psql(`select table_name || ' ' || grantee || ' ' || privilege_type
    from information_schema.role_table_grants
    where table_schema = 'public' and grantee in ('anon', 'authenticated')
      and privilege_type in ('REFERENCES', 'TRIGGER', 'TRUNCATE')
    order by 1;`).trim();
  expect(rows).toBe("");
});

databaseIt("tables created later by the migration owner do not get them either", () => {
  const out = psql(`begin;
    create table public._pc_default_acl_probe (id int);
    select count(*) from information_schema.role_table_grants
      where table_schema = 'public' and table_name = '_pc_default_acl_probe'
        and grantee in ('anon', 'authenticated')
        and privilege_type in ('REFERENCES', 'TRIGGER', 'TRUNCATE');
    rollback;`).trim().split("\n").filter(Boolean);
  expect(out.at(-1)).toBe("0");
});
