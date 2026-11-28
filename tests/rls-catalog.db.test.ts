import { expect } from 'vitest';
import { databaseIt, jsonRows } from './support/tenancy-database';

databaseIt('every product table in the migrated catalog has RLS enabled', () => {
  // Product migrations use public. Include ordinary/partitioned tables and the
  // migration ledger; exclude only extension-owned objects, never a name list.
  const rows = jsonRows<{ table: string; rls: boolean }>(`
    select json_build_object('table', n.nspname || '.' || c.relname, 'rls', c.relrowsecurity)
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind in ('r','p')
      and not exists (select 1 from pg_depend d where d.classid='pg_class'::regclass
        and d.objid=c.oid and d.deptype='e')
    order by c.relname;`);
  expect(rows.length, 'must inspect a migrated product catalog').toBeGreaterThan(20);
  expect(rows.map(row => row.table)).toEqual(expect.arrayContaining([
    'public.users', 'public.agents', 'public.provider_credentials', 'public.agent_logs',
  ]));
  expect(rows.filter(row => !row.rls), 'tables without RLS').toEqual([]);
});
