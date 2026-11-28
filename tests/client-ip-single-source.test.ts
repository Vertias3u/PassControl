// Security review 2026-11-24 (Gemini, finding 3): three public routes parsed
// X-Forwarded-For by hand, so behind a trusted proxy a caller rotating that header got a
// fresh rate-limit bucket per request (and the revocation list a database read each).
// One reader decides the client IP: lib/http/client-ip.ts.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const repo = join(__dirname, '..');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? (name === 'node_modules' ? [] : files(p)) : /\.(ts|tsx|mjs)$/.test(name) ? [p] : [];
  });
}

it('only lib/http/client-ip.ts reads x-forwarded-for', () => {
  const readers = ['app', 'lib', 'components'].flatMap(d => files(join(repo, d))).concat(join(repo, 'middleware.ts'))
    .filter(p => /get\(\s*["']x-forwarded-for/i.test(readFileSync(p, 'utf8').replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')))
    .map(p => relative(repo, p));
  expect(readers).toEqual(['lib/http/client-ip.ts']);
});

const h = vi.hoisted(() => ({ rate: vi.fn(), passport: vi.fn(), revocations: vi.fn() }));
vi.mock('@/lib/ratelimit', () => ({ rateLimit: h.rate }));
vi.mock('@/lib/supabase', () => ({ serviceClient: () => ({}) }));
vi.mock('@/lib/verify/passport', async original => ({ ...await original<typeof import('@/lib/verify/passport')>(), lookupPublicPassport: h.passport }));
vi.mock('@/lib/revocation-list', async original => ({ ...await original<typeof import('@/lib/revocation-list')>(), loadRevocationEntries: h.revocations }));

describe('public routes rate-limit by the trusted client IP, not a spoofable header', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('PASSCONTROL_ISSUER', 'https://issuer.example');
    vi.stubEnv('INSTANCE_SIGNING_KEY', Buffer.from(new Uint8Array(32).fill(3)).toString('base64'));
    h.rate.mockResolvedValue({ success: false });
    h.passport.mockResolvedValue({ ok: false, reason: 'throttled' });
    h.revocations.mockResolvedValue({ ok: false, reason: 'throttled' });
  });
  afterEach(() => vi.unstubAllEnvs());
  const req = (path: string, spoof: string) => new Request(`https://issuer.example${path}`, {
    headers: { 'x-vercel-forwarded-for': '198.51.100.7', 'x-forwarded-for': spoof } });

  it('passport lookup (/api/public/v1/passports, /api/verify)', async () => {
    const { publicPassportResponse } = await import('@/lib/verify/passport-response');
    for (const spoof of ['6.6.6.1', '6.6.6.2']) await publicPassportResponse(req('/api/verify/p', spoof), 'p');
    expect(h.passport.mock.calls.map(c => c[2])).toEqual(['198.51.100.7', '198.51.100.7']);
  });
  it('agent key directory (/agents/{id}/keys)', async () => {
    const { GET } = await import('@/app/agents/[id]/keys/route');
    for (const spoof of ['6.6.6.1', '6.6.6.2']) await GET(req('/agents/p/keys', spoof), { params: Promise.resolve({ id: 'p' }) });
    expect(h.rate.mock.calls.map(c => c[0])).toEqual(['agent-keys:198.51.100.7', 'agent-keys:198.51.100.7']);
  });
  it('revocation list (/.well-known/passport-revocations)', async () => {
    const { GET } = await import('@/app/.well-known/passport-revocations/route');
    for (const spoof of ['6.6.6.1', '6.6.6.2']) await GET(req('/.well-known/passport-revocations', spoof));
    expect(h.revocations.mock.calls.map(c => c[1])).toEqual(['198.51.100.7', '198.51.100.7']);
  });
});
