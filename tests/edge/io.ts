import { vi } from 'vitest';

export const USER = '11111111-1111-4111-8111-111111111111';
export const AGENT = '22222222-2222-4222-8222-222222222222';
export const FOREIGN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const OTHER_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const KEY = `pc_${'k'.repeat(43)}`;
export const DIRECT = `pc_agent_${'d'.repeat(43)}`;
export const PROVIDER_KEY = 'sk-proj-EdgeSuitePlantedProviderSecret0123456789abcdef';
export const PRIVATE_MARKER = 'FOREIGN_TENANT_PRIVATE_DATA';

// Only transport boundaries are replaced. In particular no auth, body reader,
// signature verifier, gate, redactor, store, or rate-limit helper is mocked.
const io = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, any>[]>,
  calls: [] as { table: string; filters: [string, unknown][]; columns: string; operation: string }[],
  cache: new Map<string, unknown>(),
  dbError: null as null | { message: string; code: string },
  redisError: false,
  revoked: false,
  rpc: vi.fn(),
  fetch: vi.fn(),
  redisCommands: [] as { via: 'direct' | 'pipeline' | 'multi'; command: string; args: unknown[] }[],
  redis: {} as Record<string, any>,
  db: {} as Record<string, any>,
}));
export { io };
// Next build-time marker has no runtime logic or I/O.
vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase', () => ({ serviceClient: () => io.db }));
vi.mock('@upstash/redis', () => ({ Redis: class { static fromEnv() { return io.redis; } } }));

function query(table: string) {
  const call = { table, filters: [] as [string, unknown][], columns: '*', operation: 'select' };
  io.calls.push(call);
  let singular = false;
  let limit = Infinity;
  let values: any;
  const result = () => {
    // Transport fixture for the real column types in 0001_init.sql:
    // budget_tokens bigint, budget_cents integer. PostgreSQL returns 22003
    // when a JSON number cannot fit; this must not become a fake successful write.
    if (table === 'agents' && values && (Math.abs(values.budget_tokens ?? 0) > 9223372036854775807 || Math.abs(values.budget_cents ?? 0) > 2147483647)) {
      return { data: null, error: { code: '22003', message: `integer out of range; SELECT key FROM vault: ${PROVIDER_KEY}` }, count: 0 };
    }
    const rows = (io.rows[table] ?? []).filter(row => call.filters.every(([k, v]) => row[k] === v)).slice(0, limit);
    const selected = rows.map(row => {
      if (call.columns === '*') return { ...row };
      return Object.fromEntries(call.columns.split(',').map(s => s.trim().split('(')[0]!).filter(k => k in row).map(k => [k, row[k]]));
    });
    // Auth lookup returns a real key record; revoked state is tested through
    // authenticateApiKey rather than replacing its verdict.
    const data = call.operation === 'select' ? (singular ? selected[0] ?? null : selected) : null;
    return { data, error: io.dbError, count: rows.length };
  };
  const q: any = {
    select: (columns = '*') => { call.columns = columns; return q; },
    eq: (k: string, v: unknown) => { call.filters.push([k, v]); return q; },
    in: (k: string, vs: unknown[]) => { const row = io.rows[table]?.find(r => vs.includes(r[k])); call.filters.push([k, row?.[k]]); return q; },
    maybeSingle: () => { singular = true; return q; },
    single: () => { singular = true; return q; },
    limit: (n: number) => { limit = n; return q; },
    insert: (v: unknown) => { call.operation = 'insert'; values = v; return q; },
    upsert: (v: unknown) => { call.operation = 'upsert'; values = v; return q; },
    update: (v: unknown) => { call.operation = 'update'; values = v; return q; },
    delete: () => { call.operation = 'delete'; return q; },
    then: (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject),
  };
  for (const name of ['order', 'range', 'gte', 'gt', 'lte', 'lt', 'is', 'not', 'or', 'contains', 'neq', 'match', 'throwOnError']) q[name] = () => q;
  return q;
}

export async function resetIo() {
  io.rows = {};
  io.calls = [];
  io.cache.clear();
  io.redisCommands.length = 0;
  io.dbError = null;
  io.redisError = false;
  io.revoked = false;
  io.rpc.mockReset().mockImplementation(async (name: string, args: Record<string, any> = {}, options?: { count?: string }) => {
    if (name === 'get_provider_key' || name === 'get_provider_key_for_credential') return { data: PROVIDER_KEY, error: io.dbError };
    return { data: null, error: io.dbError };
  });
  io.fetch.mockReset().mockImplementation(async () => Response.json({ error: { message: PROVIDER_KEY } }, { status: 400, headers: { 'x-upstream-secret': PROVIDER_KEY } }));
  vi.stubGlobal('fetch', io.fetch);
  const read = (key: string) => {
    if (io.redisError) throw new Error(`Redis offline ${PROVIDER_KEY}`);
    return io.cache.get(key) ?? (key.startsWith('killswitch:loaded:') ? 1 : null);
  };
  const r: any = {
    get: async (key: string) => read(key),
    mget: async (...keys: string[]) => keys.map(read),
    set: async (key: string, value: unknown, opts?: { nx?: boolean }) => {
      if (io.redisError) throw new Error(`Redis offline ${PROVIDER_KEY}`);
      if (opts?.nx && io.cache.has(key)) return null;
      io.cache.set(key, value); return 'OK';
    },
    del: async (...keys: string[]) => { for (const key of keys) io.cache.delete(key); return keys.length; },
    getdel: async (key: string) => { const value = read(key); io.cache.delete(key); return value; },
    smembers: async () => [],
    eval: async () => { if (io.redisError) throw new Error(`Redis offline ${PROVIDER_KEY}`); return 1; },
    hgetall: async () => null,
    zrange: async () => [],
    zcard: async () => 0,
    zrem: async () => 0,
    scan: async () => ['0', []],
    incr: async () => 1,
    ttl: async () => 600,
    expire: async () => 1,
    exists: async (key: string) => Number(io.cache.has(key)),
  };
  const commands = Object.keys(r);
  function run(via: 'direct' | 'pipeline' | 'multi', command: string, args: unknown[]) {
    io.redisCommands.push({ via, command, args });
    return r[command](...args);
  }
  for (const command of commands) io.redis[command] = (...args: unknown[]) => run('direct', command, args);
  for (const via of ['pipeline', 'multi'] as const) {
    io.redis[via] = () => {
      const pending: { command: string; args: unknown[] }[] = [];
      const batch = { exec: async () => Promise.all(pending.map(({ command, args }) => run(via, command, args))) };
      for (const command of commands) Object.assign(batch, { [command]: (...args: unknown[]) => {
        pending.push({ command, args });
        return batch;
      } });
      return batch;
    };
  }
  Object.assign(io.db, {
    from: query,
    rpc: (...args: unknown[]) => io.rpc(...args),
    auth: { admin: { getUserById: async (id: string) => ({ data: { user: { id, email: 'edge@example.test', factors: [] } }, error: null }) } },
  });
  const { hashApiKey } = await import('@/lib/apikeys');
  io.rows.api_keys = [{ id: '33333333-3333-4333-8333-333333333333', user_id: USER, key_hash: await hashApiKey(KEY), scope: 'write', revoked_at: null, created_at: new Date().toISOString(), expires_at: null }];
}
