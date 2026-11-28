// Owner decision 2026-11-24: an unproved key can never block or be adopted from its real
// holder. Since 0107 (round 3 of the review) no unproved key exists at all: the database
// refuses one, and an import keeps the key only as a note. So the server makes no separate
// release call; what it must do is write the proof marker (passport_owned_at) only when the
// proof verified, which every claim below checks.
import { describe, it, expect, vi } from 'vitest';
import { testPassport } from './support/passport-proof';
vi.mock('@/lib/state/redis', () => ({ suspendAgent: vi.fn(), unsuspendAgent: vi.fn(), purgeAgentCaches: vi.fn(async () => true), purgeAgentPolicy: vi.fn(async () => true) }));
vi.mock('@/lib/state/killswitch', () => ({ setTenantKillDurably: vi.fn(), bumpKillGeneration: vi.fn() }));
vi.mock('@/lib/state/kill-record', () => ({ saveKillRecord: vi.fn(async () => true), deleteKillRecord: vi.fn(async () => true) }));
import { createAgent, attachAgentPassport, rotatePassport } from '@/lib/fleet';

function fakeDb(selectRow: unknown = null) {
  const log: string[] = [];
  const b: any = {
    insert: () => { log.push('claim:insert'); return b; },
    update: () => { log.push('claim:update'); b.mut = true; return b; },
    select: () => b, eq: () => b, neq: () => b, is: () => b, in: () => b, order: () => b, limit: () => b,
    single: async () => ({ data: { id: 'a1', created_at: new Date().toISOString() }, error: null }),
    maybeSingle: async () => ({ data: b.mut ? { id: 'a1' } : selectRow, error: null }),
    then: (res: any) => res({ data: [], error: null }),
  };
  const db: any = {
    from: () => { b.mut = false; return b; },
    rpc: async (name: string, args: Record<string, unknown>) => {
      log.push(`rpc:${name}:${String(args.p_passport_pubkey ?? '')}`);
      return name === 'attach_agent_passport' ? { data: [{ agent_id: 'a1' }], error: null } : { data: 0, error: null };
    },
  };
  return { db, log };
}
const proved = testPassport('u1', 5), other = testPassport('u2', 5);

describe('a proved registration takes a key back from an unproved holder', () => {
  it('createAgent claims in one write, only with a valid proof', async () => {
    const { db, log } = fakeDb();
    await createAgent(db, 'u1', { name: 'bot', passportPubkey: proved.passportPubkey, passportProof: proved.passportProof, scopes: [{ provider: 'anthropic', models: ['claude-*'] }] });
    expect(log).toEqual(['claim:insert']);
    const bad = fakeDb();
    await createAgent(bad.db, 'u1', { name: 'bot', passportPubkey: proved.passportPubkey, passportProof: other.passportProof, scopes: [{ provider: 'anthropic', models: ['claude-*'] }] });
    expect(bad.log).toEqual([]);
  });
  it('attachAgentPassport claims in one call, only with a valid proof', async () => {
    const { db, log } = fakeDb();
    await attachAgentPassport(db, 'u1', 'a1', proved.passportPubkey, proved.passportProof);
    expect(log).toEqual([`rpc:attach_agent_passport:${proved.passportPubkey}`]);
    const bad = fakeDb();
    await attachAgentPassport(bad.db, 'u1', 'a1', proved.passportPubkey, other.passportProof);
    expect(bad.log).toEqual([]);
  });
  it('rotatePassport claims in one write, only with a valid proof', async () => {
    const agent = { id: 'a1', status: 'active', passport_pubkey: testPassport('u1', 2).passportPubkey, previous_passport_pubkey: null, previous_valid_until: null };
    const { db, log } = fakeDb(agent);
    await rotatePassport(db, 'u1', 'a1', proved.passportPubkey, 60, undefined, proved.passportProof);
    expect(log).toContain('claim:update');
    expect(log.filter(l => l.startsWith('rpc:release'))).toEqual([]);
    const bad = fakeDb(agent);
    await rotatePassport(bad.db, 'u1', 'a1', proved.passportPubkey, 60, undefined, other.passportProof);
    expect(bad.log.filter(l => l.startsWith('rpc:release'))).toEqual([]);
  });
  it('makes no separate release call: the release lives in the claiming transaction', async () => {
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(new URL('../lib/fleet.ts', import.meta.url), 'utf8')).not.toContain('release_unproven_passport_key');
  });
});
