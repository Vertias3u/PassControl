import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { databaseIt, jsonRows } from './support/tenancy-database';

for (const fn of ['get_provider_key', 'get_provider_key_for_credential'] as const) {
  databaseIt(`${fn}: existing agent A decrypts A's credential, never existing B's credential`, () => {
    const a = randomUUID(), b = randomUUID(), agentA = randomUUID(), agentB = randomUUID();
    const c1 = randomUUID(), c2 = randomUUID(), cb = randomUUID();
    const s1 = `fixture-a-first-${randomUUID()}`, s2 = `fixture-a-second-${randomUUID()}`, sb = `fixture-b-${randomUUID()}`;
    const decrypt = (agent: string, credential: string, provider = 'openai') =>
      `public.${fn}('${agent}', '${provider}'${fn.endsWith('_for_credential') ? `, '${credential}'` : ''})`;
    const check = (name: string, expression: string) =>
      `select json_build_object('checkpoint', '${name}', 'ok', (${expression}));`;
    const ownAndForeign = (credential: string, secret: string) => [
      check('A owns selected secret', `${decrypt(agentA, credential)} = '${secret}'`),
      check('B still owns distinct secret', `${decrypt(agentB, cb)} = '${sb}'`),
      check('A cannot decrypt existing B credential', fn.endsWith('_for_credential')
        ? `${decrypt(agentA, cb)} is null`
        : `${decrypt(agentA, cb)} is distinct from '${sb}'`),
      check('B cannot decrypt existing A credential', fn.endsWith('_for_credential')
        ? `${decrypt(agentB, credential)} is null`
        : `${decrypt(agentB, credential)} is distinct from '${secret}'`),
      check('provider must match', `${decrypt(agentA, credential, 'anthropic')} is null`),
    ].join('\n');
    const rows = jsonRows<{ checkpoint: string; ok: boolean }>(`begin;
      insert into auth.users(id,email) values ('${a}','${a}@t.example'),('${b}','${b}@t.example');
      insert into public.users(id,email) values ('${a}','${a}@t.example'),('${b}','${b}@t.example');
      -- Keyless direct agents avoid inventing passport ownership evidence.
      insert into public.agents(id,user_id,name) values ('${agentA}','${a}','tenant A'),('${agentB}','${b}','tenant B');
      insert into public.provider_credentials(id,user_id,provider,label,vault_secret_id,is_active,created_at) values
        ('${c1}','${a}','openai','first',vault.create_secret('${s1}'),true,now()-interval '2 hours'),
        ('${c2}','${a}','openai','second',vault.create_secret('${s2}'),false,now()-interval '1 hour'),
        ('${cb}','${b}','openai','foreign',vault.create_secret('${sb}'),true,now()-interval '3 hours');
      set local role service_role;
      ${ownAndForeign(c1, s1)}
      ${fn.endsWith('_for_credential') ? check('unselected own credential refused', `${decrypt(agentA, c2)} is null`) : ''}
      reset role;
      update public.provider_credentials set is_active=false where id='${c1}';
      update public.provider_credentials set is_active=true where id='${c2}';
      set local role service_role;
      ${ownAndForeign(c2, s2)}
      ${fn.endsWith('_for_credential') ? check('stale selected credential refused', `${decrypt(agentA, c1)} is null`) : ''}
      reset role;
      -- Legacy selection: with no active row, choose A's oldest, even though B's is older.
      update public.provider_credentials set is_active=false where id='${c2}';
      set local role service_role;
      ${ownAndForeign(c1, s1)}
      reset role;
      update public.agents set status='suspended' where id='${agentA}';
      set local role service_role;
      ${check('suspended A gets no secret', `${decrypt(agentA, c1)} is null`)}
      ${check('suspended A cannot name B credential', `${decrypt(agentA, cb)} is null`)}
      ${check('suspending A preserves B', `${decrypt(agentB, cb)} = '${sb}'`)}
      reset role;
      update public.agents set status='revoked' where id='${agentA}';
      set local role service_role;
      ${check('revoked A gets no secret', `${decrypt(agentA, c1)} is null`)}
      ${check('revoked A cannot name B credential', `${decrypt(agentA, cb)} is null`)}
      ${check('revoking A preserves B', `${decrypt(agentB, cb)} = '${sb}'`)}
      reset role;
      rollback;`);
    expect(rows).toHaveLength(fn.endsWith('_for_credential') ? 23 : 21);
    for (const row of rows) expect(row.ok, row.checkpoint).toBe(true);
  });
}
