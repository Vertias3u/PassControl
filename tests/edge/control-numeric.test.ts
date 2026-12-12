import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testPassport } from '../support/passport-proof';

const h = vi.hoisted(() => ({
  update: vi.fn(), resolve: vi.fn(), release: vi.fn(), audit: vi.fn(), from: vi.fn(),
}));
// Authentication is covered by control.test.ts; keep the real body reader,
// route validation and fleet rotation, with only context and I/O replaced here.
vi.mock('@/lib/control/handler', () => ({ control: (_scope: unknown, fn: any) =>
  async (req: Request, ctx: any) => fn({ req, params: await ctx.params, userId: 'u1',
    db: { from: h.from }, keyId: 'k1', requestId: 'r1' }) }));
vi.mock('@/lib/state/holds', () => ({ resolveHold: h.resolve, releaseUndispatched: h.release }));
vi.mock('@/lib/audit', () => ({ recordAdminAction: h.audit }));
vi.mock('@/lib/alert', () => ({ dispatchSecurityAlert: vi.fn() }));
vi.mock('@/lib/alerts/workspace', () => ({ notifyWorkspace: vi.fn() }));
vi.mock('@/lib/seclog', () => ({ logSecurityEvent: vi.fn() }));
vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

import { POST as rotate } from '@/app/api/control/v1/agents/[id]/rotate/route';
import { POST as resolveHold } from '@/app/api/control/v1/agents/[id]/holds/[attemptId]/resolve/route';

const id = '11111111-1111-4111-8111-111111111111';
const attemptId = '22222222-2222-4222-8222-222222222222';
const passport = testPassport('u1');
const post = (body: unknown) => new Request('https://control.example/test', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const ctx = { params: Promise.resolve({ id, attemptId }) };
beforeEach(() => {
  vi.clearAllMocks();
  h.from.mockImplementation(() => {
    let mutation = false;
    const q: any = {
      select: () => q, eq: () => q,
      update: (value: unknown) => { mutation = true; h.update(value); return q; },
      // An applied `spent` resolve records the operator's decision (Codex b3 #4).
      insert: async () => ({ error: null }),
      maybeSingle: async () => ({ data: mutation ? { id } : {
        id, status: 'active', passport_pubkey: 'old-key',
        previous_passport_pubkey: null, previous_valid_until: null,
      }, error: null }),
    };
    return q;
  });
  h.resolve.mockResolvedValue({ applied: true, appliedTokens: 0, appliedMicrocents: 0 });
  h.release.mockResolvedValue({ applied: true, appliedTokens: 0, appliedMicrocents: 0 });
});

describe('R3 rotate grace', () => {
  it.each([undefined, null, '', '  '])('uses the default for empty grace %j', async graceSeconds => {
    const before = Date.now();
    const res = await rotate(post({ ...passport, graceSeconds }), ctx);
    expect(res.status).toBe(200);
    const deadline = Date.parse(h.update.mock.calls[0]![0].previous_valid_until);
    expect(deadline).toBeGreaterThanOrEqual(before + 3600_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 3600_000);
  });
  it.each([0, '0'])('treats explicit grace %j as immediate retirement, not the default', async graceSeconds => {
    expect((await rotate(post({ ...passport, graceSeconds }), ctx)).status).toBe(200);
    // No deadline at all: the retirement triggers act on the database clock (T4.2a).
    expect(h.update.mock.calls[0]![0]).toMatchObject({ previous_passport_pubkey: null, previous_valid_until: null });
  });
  it.each([60, '60'])('preserves explicit numeric grace %j', async graceSeconds => {
    const before = Date.now();
    expect((await rotate(post({ ...passport, graceSeconds }), ctx)).status).toBe(200);
    const deadline = Date.parse(h.update.mock.calls[0]![0].previous_valid_until);
    expect(deadline).toBeGreaterThanOrEqual(before + Number(graceSeconds) * 1000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + Number(graceSeconds) * 1000);
  });
  it.each(['nope', 'NaN', 'Infinity', true, [], { toString: null }].map(graceSeconds => ({ graceSeconds })))('refuses invalid grace $graceSeconds', async ({ graceSeconds }) => {
    expect((await rotate(post({ ...passport, graceSeconds }), ctx)).status).toBe(422);
    expect(h.update).not.toHaveBeenCalled();
  });
});

describe('R3 explicit spend amounts', () => {
  it.each(['tokens', 'microcents'].flatMap(field => [null, '', '  '].map(value => ({ field, value }))))
    ('refuses empty $field=$value even beside an explicit amount', async ({ field, value }) => {
    const res = await resolveHold(post({ outcome: 'spent', tokens: 5, microcents: 5, [field]: value }), ctx);
    expect(res.status).toBe(400);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.from).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });
  it.each([{ tokens: 0, microcents: 0 }, { tokens: '0', microcents: '0' }, { tokens: 5 }, { microcents: 5 }])
    ('preserves explicit zero and a single supplied dimension %j', async amounts => {
      expect((await resolveHold(post({ outcome: 'spent', ...amounts }), ctx)).status).toBe(200);
      expect(h.resolve).toHaveBeenCalledWith({ agentId: id, attemptId,
        tokens: Number(amounts.tokens ?? 0), microcents: Number(amounts.microcents ?? 0) });
    });
  it('keeps an amount-free not_spent release', async () => {
    expect((await resolveHold(post({ outcome: 'not_spent' }), ctx)).status).toBe(200);
    expect(h.release).toHaveBeenCalledWith({ agentId: id, attemptId });
    expect(h.resolve).not.toHaveBeenCalled();
  });
});
