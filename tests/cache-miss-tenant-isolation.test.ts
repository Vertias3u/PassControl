import { beforeEach, describe, expect, it, vi } from 'vitest';
import { predicateDatabase } from './support/predicate-database';

const h = vi.hoisted(() => ({ fallbacks: vi.fn(), owner: vi.fn(), providers: vi.fn(),
  setFallbacks: vi.fn(), setOwner: vi.fn(), setProviders: vi.fn() }));
vi.mock('@vercel/functions', () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock('@/lib/state/redis', () => ({
  getCachedAgentFallbacks: h.fallbacks, getCachedOwner: h.owner, getCachedProviderKeys: h.providers,
  readFallbacksFence: async () => null, readOwnerFence: async () => null, readProviderKeysFence: async () => null,
  setCachedAgentFallbacks: h.setFallbacks, setCachedOwner: h.setOwner, setCachedProviderKeys: h.setProviders,
}));
import { readCurrentAgentFallbacks } from '@/lib/state/fallbacks';
import { readCurrentOwner } from '@/lib/owner/current';
import { readProvidersWithKeys } from '@/lib/providers/available';

beforeEach(() => {
  vi.clearAllMocks();
  for (const get of [h.fallbacks, h.owner, h.providers]) get.mockResolvedValue(null);
  for (const set of [h.setFallbacks, h.setOwner, h.setProviders]) set.mockResolvedValue(undefined);
});

for (const cache of ['miss', 'unavailable'] as const) {
  describe(`tenant-scoped reads with cache ${cache}`, () => {
    beforeEach(() => {
      if (cache === 'unavailable') for (const get of [h.fallbacks, h.owner, h.providers]) get.mockRejectedValue(new Error('cache unavailable'));
    });
    it("a cache miss cannot read another tenant's fallback list", async () => {
      const a = [{ provider: 'openai', model: 'gpt-4o' }], b = [{ provider: 'anthropic', model: 'claude-sonnet-4-5' }];
      const { db, queries } = predicateDatabase({ agents: [
        { id: 'agent-b', user_id: 'b', fallbacks: b },
        { id: 'agent-a', user_id: 'a', fallbacks: a },
        { id: 'agent-a2', user_id: 'a', fallbacks: b },
      ] });
      expect(await readCurrentAgentFallbacks(db, 'a', 'agent-a')).toEqual(a);
      expect(await readCurrentAgentFallbacks(db, 'b', 'agent-b')).toEqual(b);
      expect(await readCurrentAgentFallbacks(db, 'a', 'agent-b')).toEqual([]);
      expect(await readCurrentAgentFallbacks(db, 'b', 'agent-a')).toEqual([]);
      expect(queries.map(query => query.predicates)).toEqual([
        [['user_id', 'a'], ['id', 'agent-a']], [['user_id', 'b'], ['id', 'agent-b']],
        [['user_id', 'a'], ['id', 'agent-b']], [['user_id', 'b'], ['id', 'agent-a']],
      ]);
      expect(h.setFallbacks.mock.calls.map(call => call.slice(0, 3))).toEqual([
        ['a', 'agent-a', JSON.stringify(a)], ['b', 'agent-b', JSON.stringify(b)],
      ]);
    });
    it("a cache miss cannot read another tenant's owner claim", async () => {
      const { db, queries } = predicateDatabase({ agent_owners: [
        { user_id: 'b', published: true, kind: 'github', subject: 'owner-b', tier: 'github', verified_at: '2026-01-01' },
        { user_id: 'a', published: true, kind: 'domain', subject: 'a.example', tier: 'domain', verified_at: '2026-02-01' },
        { user_id: 'private', published: false, kind: 'domain', subject: 'private.example', tier: 'domain' },
      ] });
      expect(await readCurrentOwner(db, 'a')).toEqual({ kind: 'domain', sub: 'a.example', tier: 'domain', vat: '2026-02-01' });
      expect(await readCurrentOwner(db, 'b')).toEqual({ kind: 'github', sub: 'owner-b', tier: 'github', vat: '2026-01-01' });
      expect(await readCurrentOwner(db, 'private')).toBeNull();
      expect(await readCurrentOwner(db, 'missing')).toBeNull();
      expect(queries.map(query => query.predicates)).toEqual(['a', 'b', 'private', 'missing'].map(user => [['user_id', user], ['published', true]]));
      expect(h.setOwner.mock.calls.map(call => [call[0], JSON.parse(call[1])])).toEqual([
        ['a', { kind: 'domain', subject: 'a.example', tier: 'domain', verified_at: '2026-02-01' }],
        ['b', { kind: 'github', subject: 'owner-b', tier: 'github', verified_at: '2026-01-01' }],
        ['private', {}], ['missing', {}],
      ]);
    });
    it("a cache miss cannot read another tenant's provider list", async () => {
      const { db, queries } = predicateDatabase({ provider_credentials: [
        { user_id: 'b', provider: 'anthropic' }, { user_id: 'a', provider: 'openai' },
        { user_id: 'a', provider: 'openai' }, { user_id: 'a', provider: 'svc:github' },
      ] });
      expect(await readProvidersWithKeys(db, 'a')).toEqual(['openai']);
      expect(await readProvidersWithKeys(db, 'b')).toEqual(['anthropic']);
      expect(await readProvidersWithKeys(db, 'missing')).toEqual([]);
      expect(queries.map(query => query.predicates)).toEqual(['a', 'b', 'missing'].map(user => [['user_id', user]]));
      expect(queries.every(query => query.columns === 'provider')).toBe(true);
      expect(h.setProviders.mock.calls.map(call => call.slice(0, 2))).toEqual([
        ['a', '["openai"]'], ['b', '["anthropic"]'], ['missing', '[]'],
      ]);
    });
  });
}
