// Real route handlers, Ed25519 signatures, delegation chains and Redis nonce helper.
// Only I/O boundaries are replaced, following auth-delegated-route/agent-token tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToBase64url, utf8ToBytes } from '@/lib/encoding';
import { createDelegationLink } from '../cli/delegation.mjs';
import type { ProofPurpose } from '@/lib/auth/proof-purpose';

const h = vi.hoisted(() => ({
  values: new Map<string, number>(), set: vi.fn(), find: vi.fn(),
  kill: vi.fn(), suspended: vi.fn(), owner: vi.fn(), record: vi.fn(),
}));
vi.mock('@upstash/redis', () => ({ Redis: { fromEnv: () => ({ set: h.set }) } }));
vi.mock('@vercel/functions', () => ({ waitUntil: () => undefined }));
vi.mock('@/lib/observability', () => ({ captureError: async () => {}, captureSecurityEvent: async () => {}, logFailOpen: () => {} }));
vi.mock('@/lib/ratelimit', () => ({ rateLimit: async () => ({ success: true, remaining: 20 }) }));
vi.mock('@/lib/supabase', () => ({ serviceClient: () => ({}) }));
vi.mock('@/lib/auth/passport', () => ({ findAuthenticatablePassport: (...args: unknown[]) => h.find(...args) }));
vi.mock('@/lib/state/redis', async (original) => ({
  ...await original<typeof import('@/lib/state/redis')>(),
  touchLastSeen: async () => {}, isSuspended: (...args: unknown[]) => h.suspended(...args),
}));
vi.mock('@/lib/state/killswitch', async (original) => ({
  ...await original<typeof import('@/lib/state/killswitch')>(), readKillState: (...args: unknown[]) => h.kill(...args),
}));
vi.mock('@/lib/owner/current', () => ({ readCurrentOwner: (...args: unknown[]) => h.owner(...args) }));
vi.mock('@/lib/break-glass', async (original) => ({
  ...await original<typeof import('@/lib/break-glass')>(), readLiveGrant: async () => null,
}));
vi.mock('@/lib/mission/store', async (original) => ({
  ...await original<typeof import('@/lib/mission/store')>(), readActiveMissionForAgent: async () => ({ kind: 'none' }),
}));
vi.mock('@/lib/state/policy', () => ({ readCurrentAgentPolicyAndShadow: async () => ({ policy: null, missionOnly: false }) }));
vi.mock('@/lib/passport-source-observation', () => ({ passportSourceFingerprint: async () => 'fp', observePassportSource: async () => null }));
vi.mock('@/lib/crypto/derived-auth-hmac', () => ({ AUTH_HMAC_LABELS: {}, authHmacKey: async () => ({}) }));
vi.mock('@/lib/delegation/store', async (original) => ({
  ...await original<typeof import('@/lib/delegation/store')>(),
  readDelegationRecord: async () => ({ watermarkSeconds: null, revoked: [] }),
  recordFirstExchanges: (...args: unknown[]) => h.record(...args),
}));
vi.mock('@/lib/state/holds', () => ({ createDelegationLedger: async () => {} }));

import { POST as challenge } from '@/app/api/auth/challenge/route';
import { POST as delegated } from '@/app/api/auth/delegated/route';
import { POST as agentToken } from '@/app/api/auth/agent-token/route';
import { claimNonce } from '@/lib/state/redis';

const key = (n: number) => {
  const seed = new Uint8Array(32).fill(n);
  return { seed, id: bytesToBase64url(ed25519.getPublicKey(seed)) };
};
const A = key(31), B = key(32), ROOT = key(33);
const ISSUER = 'https://gw.example';
const SCOPE = [{ provider: 'openai' as const, models: ['gpt-*'] }];
const routes = { challenge, delegated, 'agent-token': agentToken };
const purposes = Object.keys(routes) as ProofPurpose[];
function signed(purpose: ProofPurpose, principal = A, overrides: Record<string, unknown> = {}, signer = principal) {
  const bytes = utf8ToBytes(JSON.stringify({
    passport_id: principal.id, ts: Date.now(), nonce: 'shared-nonce', purpose,
    ...(purpose === 'agent-token' ? { aud: 'billing-service' } : {}), ...overrides,
  }));
  const chain = purpose === 'delegated' ? [createDelegationLink({
    signerPrivateKey: bytesToBase64url(ROOT.seed), workerPublicKey: principal.id,
    audience: ISSUER, scope: SCOPE, capMicrocents: 100, ttlSeconds: 600,
  })] : undefined;
  return { payload: bytesToBase64url(bytes), signature: bytesToBase64url(ed25519.sign(bytes, signer.seed)), ...(chain ? { chain } : {}) };
}
function post(purpose: ProofPurpose, body: ReturnType<typeof signed>) {
  return routes[purpose](new Request(`${ISSUER}/api/auth/${purpose}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
  vi.stubEnv('VISA_SECRET', 'nonce-tests-secret-at-least-32-characters');
  vi.stubEnv('VISA_TTL_SECONDS', '300');
  vi.stubEnv('PASSCONTROL_ISSUER', ISSUER);
  vi.stubEnv('INSTANCE_SIGNING_KEY', bytesToBase64url(new Uint8Array(32).fill(34)));
  h.values.clear();
  h.set.mockReset().mockImplementation(async (key: string, _value: unknown, opts: { nx: boolean; ex: number }) => {
    // A single SET NX decision, with no await between the check and write.
    if (opts.nx && (h.values.get(key) ?? 0) > Date.now()) return null;
    h.values.set(key, Date.now() + opts.ex * 1000);
    return 'OK';
  });
  h.find.mockReset().mockImplementation(async (_db: unknown, passport: string) => ({ ok: true, usedRetiredKey: false, agent: {
    id: `agent-${passport}`, user_id: `owner-${passport}`, status: 'active',
    allowed_scopes: SCOPE, passport_owned_at: '2026-11-01T00:00:00Z',
  } }));
  h.kill.mockReset().mockResolvedValue({ platformKill: false, userKill: false, denylist: [] });
  h.suspended.mockReset().mockResolvedValue(false);
  h.owner.mockReset().mockResolvedValue(null);
  h.record.mockReset().mockResolvedValue([]);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe.each(purposes)('%s proof replay protection', (purpose) => {
  it('two passports using the same nonce do not interfere', async () => {
    expect((await post(purpose, signed(purpose, A))).status).toBe(200);
    expect((await post(purpose, signed(purpose, B))).status).toBe(200);
  });
  it('a bad signature cannot burn another passport\'s nonce or its own', async () => {
    // B signs while presenting A; neither key's later genuine proof is poisoned.
    const bad = await post(purpose, signed(purpose, A, {}, B));
    expect(bad.status).toBe(401);
    expect((await bad.json()).error).toBe(purpose === 'delegated' ? 'invalid_delegation' : 'bad_signature');
    expect(h.set).not.toHaveBeenCalled();
    expect(h.find).toHaveBeenCalledTimes(purpose === 'delegated' ? 0 : 1);
    expect((await post(purpose, signed(purpose, A))).status).toBe(200);
    expect((await post(purpose, signed(purpose, B))).status).toBe(200);
  });
  it('the same valid proof is refused the second time', async () => {
    const proof = signed(purpose);
    expect((await post(purpose, proof)).status).toBe(200);
    const replay = await post(purpose, proof);
    expect(replay.status).toBe(401);
    expect((await replay.json()).error).toBe('replay_detected');
    // Preserve the status/expiry-before-signature order in the two passport
    // lookup doors; delegation still claims before its database work.
    expect(h.find).toHaveBeenCalledTimes(purpose === 'delegated' ? 1 : 2);
    expect(h.set).toHaveBeenLastCalledWith(expect.any(String), 1, { nx: true, ex: 180 });
  });
  it('two concurrent copies of the same valid proof mint only once', async () => {
    const proof = signed(purpose);
    const responses = await Promise.all([post(purpose, proof), post(purpose, proof)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
    expect(await responses.find(r => r.status === 401)!.json()).toMatchObject({ error: 'replay_detected' });
    expect(h.find).toHaveBeenCalledTimes(purpose === 'delegated' ? 1 : 2);
  });
  it.each([-90_001, 90_001])('refuses a timestamp outside the window (%i ms) without burning', async (offset) => {
    const res = await post(purpose, signed(purpose, A, { ts: Date.now() + offset }));
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('stale_timestamp');
    expect(h.set).not.toHaveBeenCalled();
    expect(h.find).not.toHaveBeenCalled();
  });
  it('fails closed if the atomic nonce write cannot be acknowledged', async () => {
    h.set.mockRejectedValueOnce(new Error('Redis unavailable'));
    expect((await post(purpose, signed(purpose))).status).toBe(500);
    expect(h.find).toHaveBeenCalledTimes(purpose === 'delegated' ? 0 : 1);
  });
  it('does not trust an old-format tombstone; a rollover proof expires by the far skew edge', async () => {
    const start = Date.now();
    h.values.set('nonce:shared-nonce', start + 180_000);
    const proof = signed(purpose, A, { ts: start + 90_000 });
    vi.setSystemTime(start + 179_999);
    // This is a real rollover gap: the old key cannot identify whose proof it was.
    expect((await post(purpose, proof)).status).toBe(200);
    h.set.mockClear();
    vi.setSystemTime(start + 180_001);
    const expired = await post(purpose, proof);
    expect(expired.status).toBe(401);
    expect((await expired.json()).error).toBe('stale_timestamp');
    expect(h.set).not.toHaveBeenCalled();
  });
});

it('nonce namespaces cannot collide across proof purposes', async () => {
  for (const purpose of purposes) expect((await post(purpose, signed(purpose))).status).toBe(200);
  expect(new Set(h.set.mock.calls.map(([key]) => key)).size).toBe(3);
  for (const purpose of purposes) {
    const replay = await post(purpose, signed(purpose));
    expect((await replay.json()).error).toBe('replay_detected');
  }
});

it('bounds attacker-shaped key components and keeps colon-containing scopes distinct', async () => {
  const nonce = 'x:'.repeat(10_000);
  expect(await claimNonce({ purpose: 'challenge', principal: A.id, nonce })).toBe(true);
  const key = h.set.mock.calls[0]![0];
  expect(key).toMatch(/^nonce:challenge:[a-f0-9]{64}:[a-f0-9]{64}$/);
  expect(key.length).toBeLessThanOrEqual(147);
  expect(await claimNonce({ purpose: 'challenge', principal: 'a:b', nonce: 'c' })).toBe(true);
  expect(await claimNonce({ purpose: 'challenge', principal: 'a', nonce: 'b:c' })).toBe(true);
});

it('agent-token audience tampering cannot spend the authentic proof nonce', async () => {
  const genuine = signed('agent-token');
  const payload = JSON.parse(Buffer.from(genuine.payload, 'base64url').toString());
  const bad = { ...genuine, payload: bytesToBase64url(utf8ToBytes(JSON.stringify({ ...payload, aud: 'payroll-service' }))) };
  expect((await post('agent-token', bad)).status).toBe(401);
  expect(h.set).not.toHaveBeenCalled();
  expect((await post('agent-token', genuine)).status).toBe(200);
});

it.each(['platform', 'tenant', 'denylist', 'suspended'])('agent-token keeps %s checks after proof and replay, before minting', async (stop) => {
  h.kill.mockResolvedValue({ platformKill: stop === 'platform', userKill: stop === 'tenant', denylist: stop === 'denylist' ? [`agent-${A.id}`] : [] });
  h.suspended.mockResolvedValue(stop === 'suspended');
  const res = await post('agent-token', signed('agent-token'));
  expect(res.status).toBe(403);
  expect((await res.json()).error).toBe('blocked_suspended');
  expect(h.find.mock.invocationCallOrder[0]).toBeLessThan(h.set.mock.invocationCallOrder[0]!);
  expect(h.set.mock.invocationCallOrder[0]).toBeLessThan(h.kill.mock.invocationCallOrder[0]!);
  expect(h.owner).not.toHaveBeenCalled();
});

// Status and expiry are policy gates before signature verification in these two
// routes. Moving nonce consumption must not reorder those existing refusals.
describe.each(['challenge', 'agent-token'] as const)('%s keeps passport refusal precedence', purpose => {
  it.each(['agent_not_active', 'passport_expired'])('%s still refuses before a bad signature', async code => {
    h.find.mockResolvedValue({ ok: false, status: 403, code });
    const res = await post(purpose, signed(purpose, A, {}, B));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(code);
    expect(h.set).not.toHaveBeenCalled();
  });
});

// Legacy payload bytes must be spent once across both visa doors.
it.each(['challenge', 'delegated'] as const)('a purpose-less proof spent at %s cannot cross to the other door', async first => {
  const proof = signed('delegated', A, { purpose: undefined });
  expect((await post(first, proof)).status).toBe(200);
  const replay = await post(first === 'challenge' ? 'delegated' : 'challenge', proof);
  expect(replay.status).toBe(401);
  expect(await replay.json()).toMatchObject({ error: 'replay_detected' });
  expect(h.set.mock.calls[0]![0]).toMatch(/^nonce:legacy:/);
  expect(h.set.mock.calls[1]![0]).toBe(h.set.mock.calls[0]![0]);
});

it('purpose-less agent-token proofs retain their audience isolation and nonce namespace', async () => {
  const proof = signed('agent-token', A, { purpose: undefined });
  for (const door of ['challenge', 'delegated'] as const) {
    const res = await post(door, { ...signed('delegated'), ...proof });
    expect(await res.json()).toMatchObject({ error: 'wrong_purpose' });
  }
  expect(h.set).not.toHaveBeenCalled();
  expect((await post('agent-token', proof)).status).toBe(200);
  expect(h.set.mock.calls[0]![0]).toMatch(/^nonce:agent-token:/);
  expect((await post('agent-token', proof)).status).toBe(401);
});
