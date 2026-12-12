import { passQuery, pqChallenge, pqPass } from "./support/pq-pass";
// Real route handlers, boarding-pass signatures, delegation chains and Redis nonce helper.
// Only I/O boundaries are replaced, following auth-delegated-route/agent-token tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToBase64url, utf8ToBytes } from '@/lib/encoding';
import { createDelegationLink } from '../cli/delegation.mjs';
import { createPassCertificate } from '../cli/pq-core.mjs';
import type { ProofPurpose } from '@/lib/auth/proof-purpose';

const h = vi.hoisted(() => ({
  values: new Map<string, number>(), set: vi.fn(), find: vi.fn(),
  kill: vi.fn(), suspended: vi.fn(), owner: vi.fn(), record: vi.fn(), throttle: vi.fn(),
}));
vi.mock('@upstash/redis', () => ({ Redis: { fromEnv: () => ({ set: h.set }) } }));
vi.mock('@vercel/functions', () => ({ waitUntil: () => undefined }));
vi.mock('@/lib/observability', () => ({ captureError: async () => {}, captureSecurityEvent: async () => {}, logFailOpen: () => {} }));
vi.mock('@/lib/ratelimit', () => ({ rateLimit: (...args: unknown[]) => h.throttle(...args) }));
vi.mock('@/lib/supabase', () => ({ serviceClient: () => ({ from: (table: string) => table === 'agent_passes'
  ? passQuery(A, B, ROOT) : { insert: async () => ({ error: null }) } }) }));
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

const ISSUER = 'https://gw.example';
const START = new Date('2026-11-25T12:00:00Z');
const nbf = START.getTime() / 1000 - 600;
const exp = nbf + 3600;
const A = pqPass(31), B = pqPass(32), delegator = pqPass(33);
const ROOT = { ...delegator, certificate: createPassCertificate({
  rootSeed: delegator.rootSeed, iss: ISSUER, key: delegator.jwk, nbf, exp,
}) };
const SCOPE = [{ provider: 'openai' as const, models: ['gpt-*'] }];
const routes = { challenge, delegated, 'agent-token': agentToken };
const purposes = Object.keys(routes) as ProofPurpose[];
function signed(purpose: ProofPurpose, principal = A, overrides: Record<string, unknown> = {}, signer = principal) {
  if (purpose === 'challenge') {
    return pqChallenge({ passport_id: principal.passportId, pass_id: principal.pid,
      nonce: 'shared-nonce', ...overrides }, signer);
  }
  if (purpose === 'agent-token') {
    const bytes = utf8ToBytes(JSON.stringify({
      passport_id: principal.passportId, pid: principal.pid,
      ts: Date.now(), nonce: 'shared-nonce', purpose, aud: 'billing-service', ...overrides,
    }));
    return { payload: bytesToBase64url(bytes), signature: signer.signBytes(bytes) };
  }
  const chain = [createDelegationLink({
    pass: { key: ROOT.key, pid: ROOT.pid, nbf, exp },
    signerKeyId: ROOT.passportId, workerPublicKey: principal.passportId,
    audience: ISSUER, scope: SCOPE, capMicrocents: 100, ttlSeconds: 600,
  })];
  return { ...pqChallenge({ passport_id: principal.passportId, pass_id: principal.pid,
    nonce: 'shared-nonce', purpose, ...overrides }, signer), chain };
}
function post(purpose: ProofPurpose, body: ReturnType<typeof signed>) {
  return routes[purpose](new Request(`${ISSUER}/api/auth/${purpose}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  vi.stubEnv('VISA_SECRET', 'nonce-tests-secret-at-least-32-characters');
  vi.stubEnv('VISA_TTL_SECONDS', '300');
  vi.stubEnv('PASSCONTROL_ISSUER', ISSUER);
  vi.stubEnv('INSTANCE_SIGNING_KEY', bytesToBase64url(new Uint8Array(32).fill(34)));
  h.values.clear();
  h.throttle.mockReset().mockResolvedValue({ success: true, remaining: 20 });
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
    expect((await bad.json()).error).toBe('bad_signature');
    expect(h.set).not.toHaveBeenCalled();
    expect(h.find).toHaveBeenCalledTimes(1);
    expect((await post(purpose, signed(purpose, A))).status).toBe(200);
    expect((await post(purpose, signed(purpose, B))).status).toBe(200);
  });
  it('the same valid proof is refused the second time', async () => {
    const proof = signed(purpose);
    expect((await post(purpose, proof)).status).toBe(200);
    const replay = await post(purpose, proof);
    expect(replay.status).toBe(401);
    expect((await replay.json()).error).toBe('replay_detected');
    // The delegated winner also looks up the delegator after claiming the nonce.
    expect(h.find).toHaveBeenCalledTimes(purpose === 'delegated' ? 3 : 2);
    expect(h.set).toHaveBeenLastCalledWith(expect.any(String), 1, { nx: true, ex: 180 });
  });
  it('only one concurrent copy of the same proof reaches the exchange decision', async () => {
    const proof = signed(purpose);
    const responses = await Promise.all([post(purpose, proof), post(purpose, proof)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
    expect(await responses.find(r => r.status === 401)!.json()).toMatchObject({ error: 'replay_detected' });
    expect(h.find).toHaveBeenCalledTimes(purpose === 'delegated' ? 3 : 2);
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
    expect(h.find).toHaveBeenCalledTimes(1);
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
  expect(new Set(h.set.mock.calls.map(([key]) => key).filter(key => key.startsWith("nonce:"))).size).toBe(3);
  for (const purpose of purposes) {
    const replay = await post(purpose, signed(purpose));
    expect((await replay.json()).error).toBe('replay_detected');
  }
});

it('bounds attacker-shaped key components and keeps colon-containing scopes distinct', async () => {
  const nonce = 'x:'.repeat(10_000);
  expect(await claimNonce({ purpose: 'challenge', principal: A.passportId, nonce })).toBe(true);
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
  h.kill.mockResolvedValue({ platformKill: stop === 'platform', userKill: stop === 'tenant', denylist: stop === 'denylist' ? [`agent-${A.passportId}`] : [] });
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

it("a purpose-less Ed25519 proof cannot cross from delegated login to pass login", async () => {
  const seed = new Uint8Array(32).fill(41);
  const passport = bytesToBase64url(ed25519.getPublicKey(seed));
  const bytes = utf8ToBytes(JSON.stringify({ passport_id: passport, ts: Date.now(), nonce: 'shared-nonce' }));
  const proof = {
    payload: bytesToBase64url(bytes), signature: bytesToBase64url(ed25519.sign(bytes, seed)),
    chain: [createDelegationLink({
      signerPrivateKey: bytesToBase64url(new Uint8Array(32).fill(42)), workerPublicKey: passport,
      audience: ISSUER, scope: SCOPE, capMicrocents: 100, ttlSeconds: 600,
    })],
  };
  for (const door of ['delegated', 'challenge'] as const) {
    const res = await post(door, proof);
    expect(res.status).toBe(426);
    expect(await res.json()).toMatchObject({ error: 'passport_algorithm_retired' });
  }
  expect(h.throttle).toHaveBeenCalledOnce();
  expect(h.throttle).toHaveBeenCalledWith('challenge:fp', expect.any(Number), expect.any(Number));
  expect(h.find).not.toHaveBeenCalled();
  expect(h.set).not.toHaveBeenCalled();
});

it.each([['delegated', 'challenge'], ['challenge', 'delegated']] as const)(
  'a purpose-less boarding-pass proof spent at %s cannot be reused at %s', async (first, second) => {
    const proof = signed('delegated', A, { purpose: undefined });
    expect((await post(first, proof)).status).toBe(200);
    const replay = await post(second, proof);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ error: 'replay_detected' });
    const nonceKeys = h.set.mock.calls.map(([key]) => key).filter(key => key.startsWith('nonce:'));
    expect(nonceKeys).toHaveLength(2);
    expect(nonceKeys[0]).toMatch(/^nonce:legacy:/);
    expect(nonceKeys[1]).toBe(nonceKeys[0]);
  },
);

it('delegated throttling refuses eligible proofs before signature or nonce processing', async () => {
  h.throttle.mockResolvedValueOnce({ success: false, remaining: 0 });
  const proof = signed('delegated');
  const limited = await post('delegated', proof);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
  expect(h.find).not.toHaveBeenCalled();
  expect(h.set).not.toHaveBeenCalled();
  const undecodable = await post('delegated', { ...proof, signature: '%' });
  expect(undecodable.status).toBe(401);
  expect(await undecodable.json()).toMatchObject({ error: 'bad_signature' });
  expect(h.set).not.toHaveBeenCalled();
  expect((await post('delegated', proof)).status).toBe(200);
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
