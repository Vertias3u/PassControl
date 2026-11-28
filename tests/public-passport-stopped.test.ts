import { beforeEach, expect, it, vi } from 'vitest';

// Exercise the real stop readers, including their error posture, without Redis/network.
const h = vi.hoisted(() => ({
  mget: vi.fn(), smembers: vi.fn(), exists: vi.fn(), records: vi.fn(),
}));
vi.mock('@upstash/redis', () => ({ Redis: { fromEnv: () => h } }));
vi.mock('@/lib/ratelimit', () => ({ rateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/state/kill-record', () => ({ loadKillRecords: (...a: unknown[]) => h.records(...a) }));
vi.mock('@/lib/observability', () => ({ logFailOpen: vi.fn() }));

import { buildPublicPassportView, lookupPublicPassport, PUBLIC_PASSPORT_FIELDS, resolvePublicPassport } from '@/lib/verify/passport';

const key = 'A'.repeat(43);
const agent = '11111111-1111-4111-8111-111111111111';
const user = '22222222-2222-4222-8222-222222222222';
const row = (over: Record<string, unknown> = {}) => ({
  passport_pubkey: key, status: 'active', agent_id: agent, user_id: user, matched_rows: 1, ...over,
});
const lookup = (over: Record<string, unknown> = {}) => lookupPublicPassport({
  rpc: vi.fn(async () => ({ data: [row(over)], error: null })),
} as never, key, '203.0.113.7');

beforeEach(() => {
  vi.resetAllMocks();
  h.mget.mockResolvedValue([null, null, 'loaded']);
  h.smembers.mockResolvedValue([]);
  h.exists.mockResolvedValue(0);
  h.records.mockResolvedValue([]);
});

it('a clear active passport remains active and keeps both internal IDs private', async () => {
  const result = await lookup();
  expect(result).toMatchObject({ ok: true, passport: { status: 'active' } });
  expect(h.mget).toHaveBeenCalledWith('killswitch:platform', `killswitch:tenant:${user}`, `killswitch:loaded:${user}`);
  expect(h.exists).toHaveBeenCalledWith(`suspended:${agent}`);
  expect(Object.keys(buildPublicPassportView(row())!).sort()).toEqual([...PUBLIC_PASSPORT_FIELDS].sort());
  expect(JSON.stringify(result)).not.toMatch(/agent_id|user_id/);
  expect(JSON.stringify(result)).not.toContain(agent);
  expect(JSON.stringify(result)).not.toContain(user);
});

it.each(['tenant', 'platform', 'denylist', 'suspended'])('active + %s reports stopped', async stop => {
  if (stop === 'tenant') h.mget.mockResolvedValue([null, 1, 'loaded']);
  if (stop === 'platform') h.mget.mockResolvedValue([1, null, 'loaded']);
  if (stop === 'denylist') h.smembers.mockResolvedValue([agent]);
  if (stop === 'suspended') h.exists.mockResolvedValue(1);
  expect(await lookup()).toMatchObject({ ok: true, passport: { status: 'stopped' } });
});

it.each(['kill', 'denylist', 'suspension', 'record'])('an unreadable %s answers unavailable, never valid or stopped', async failure => {
  if (failure === 'kill') h.mget.mockRejectedValue(new Error('down'));
  if (failure === 'denylist') h.smembers.mockRejectedValue(new Error('down'));
  if (failure === 'suspension') h.exists.mockRejectedValue(new Error('down'));
  if (failure === 'record') {
    h.mget.mockResolvedValue([null, null, null]);
    h.records.mockRejectedValue(new Error('down'));
  }
  expect(await lookup()).toEqual({ ok: false, reason: 'unavailable' });
});

it.each(['revoked', 'suspended', 'expired', 'unknown'])('effective %s needs no stop read', async status => {
  const over = status === 'expired' ? { expires_at: '2020-01-01T00:00:00Z' } : { status };
  expect(await lookup(over)).toMatchObject({ ok: true, passport: { status } });
  expect(h.mget).not.toHaveBeenCalled();
  expect(h.exists).not.toHaveBeenCalled();
  expect(h.smembers).not.toHaveBeenCalled();
});

it.each(['agent_id', 'user_id'])('an active row without %s is unavailable (migration before code)', async id => {
  expect(await lookup({ [id]: null })).toEqual({ ok: false, reason: 'unavailable' });
  expect(h.mget).not.toHaveBeenCalled();
  expect(h.exists).not.toHaveBeenCalled();
});

// Claude's review: a profile lists up to 24 agents of ONE owner. Sharing a read map,
// the owner's kill state is read once; each agent's own suspension is still read.
it('agents of one owner sharing a read map cost one kill read, one suspension read each', async () => {
  const db = { rpc: vi.fn(async (_fn: string, args: { p_passport_id: string }) => ({ data: [row({ passport_pubkey: args.p_passport_id })], error: null })) } as never;
  const killReads = new Map();
  const keys = ['A', 'B', 'C'].map(c => c.repeat(43));
  const results = await Promise.all(keys.map(k => resolvePublicPassport(db, k, killReads)));
  expect(results.every(r => r.ok && r.passport.status === 'active')).toBe(true);
  expect(h.mget.mock.calls.filter(c => c[0] === 'killswitch:platform')).toHaveLength(1);
  expect(h.exists).toHaveBeenCalledTimes(3);
});
