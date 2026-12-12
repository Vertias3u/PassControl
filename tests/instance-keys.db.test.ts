import { expect } from "vitest";
import { databaseIt, psql } from "./support/tenancy-database";

databaseIt("0120 exposes instance keys only to the service reader and constrains their purpose", () => {
  const result = psql(`
    begin;
    insert into public.instance_keys (kid, alg, use, pub, certificate, nbf, exp)
    values ('fixture-root-0120', 'SLH-DSA-SHA2-128s', 'root', 'public', null, 0, 0),
           ('fixture-instance-0120', 'ML-DSA-44', 'instance', 'public', 'certificate', 1, 2),
           ('fixture-checkpoint-0120', 'SLH-DSA-SHA2-128s', 'checkpoint', 'public', 'certificate', 1, 2);
    do $$
    declare
      principal name;
      invalid record;
    begin
      if not (select relrowsecurity from pg_class where oid = 'public.instance_keys'::regclass)
         or exists (select from pg_policy where polrelid = 'public.instance_keys'::regclass)
      then raise exception 'expected RLS with no policies'; end if;

      foreach principal in array array['anon', 'authenticated']::name[] loop
        execute format('set local role %I', principal);
        begin
          perform kid from public.instance_keys;
          raise exception 'unexpected access for %', principal;
        exception when insufficient_privilege then null;
        end;
        reset role;
      end loop;

      for invalid in select * from (values
        ('unknown', 'instance', 'certificate'),
        ('ML-DSA-44', 'unknown', 'certificate'),
        ('ML-DSA-44', 'checkpoint', 'certificate'),
        ('ML-DSA-44', 'root', null),
        ('SLH-DSA-SHA2-128s', 'root', 'certificate'),
        ('ML-DSA-44', 'instance', null),
        ('SLH-DSA-SHA2-128s', 'checkpoint', null)
      ) as bad(alg, purpose, cert) loop
        begin
          insert into public.instance_keys (kid, alg, use, pub, certificate, nbf, exp)
          values ('fixture-invalid-0120', invalid.alg, invalid.purpose, 'public', invalid.cert, 1, 2);
          raise exception 'invalid row was accepted: %', invalid;
        exception when check_violation then null;
        end;
      end loop;
    end $$;
    set local role service_role;
    select count(*) from public.instance_keys where kid like 'fixture-%-0120';
    rollback;
  `);
  expect(result.trim()).toBe("3");
});
