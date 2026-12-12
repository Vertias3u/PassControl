import { pqChallenge, testPass, testPassBinding } from "../support/pq-pass";
import { resetIo, io, USER, AGENT, FOREIGN, OTHER_USER, KEY, DIRECT, PRIVATE_MARKER, PROVIDER_KEY } from './io';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { autoImplementMethods } from 'next/dist/server/route-modules/app-route/helpers/auto-implement-methods';
import { ed25519 } from '@noble/curves/ed25519';
import { SignJWT } from 'jose';
import { mintVisa } from '@/lib/auth/visa';
import { passportProofMessage } from '@/lib/auth/passport-proof';
import { responseContract } from './contract';

export type Route = {
  path: string; area: string; load: () => Promise<any>; cap?: number;
  methods: string[];
  boundedBody?: boolean;
  directParser?: boolean;
  nullFindingMethod?: string;
  controlBodyMethod?: string;
  unauthenticatedGet?: number;
  foreignDeleteAllowed?: boolean;
};
const verbs = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export const seed = new Uint8Array(32).fill(19);
export const PASSPORT = Buffer.from(ed25519.getPublicKey(seed)).toString('base64url');
let visa: string;
let expired: string;
let otherVisa: string;

export function ownAgent() {
  return { id: AGENT, user_id: USER, name: 'edge agent', passport_pubkey: PASSPORT, status: 'active', allowed_scopes: [{ provider: 'openai', models: ['*'] }], budget_tokens: null, budget_cents: null, spent_tokens: 0, spent_microcents: 0, service_rules: { github: { allow: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(method => ({ method, path: '/repos/acme/web/issues' })) } }, policy: null, policy_shadow: null, sender_constraint: 'off', sender_constraint_mode: 'off', budget_epoch: null, budget_state_established: false, budget_period: null, budget_period_cents: null, budget_pause_percent: null, mission_only: false, created_at: new Date().toISOString(), expires_at: null, retired_passport_pubkey: null, retired_passport_expires_at: null };
}
export function proof(fields: Record<string, unknown> = {}) {
  const payload = Buffer.from(JSON.stringify({ passport_id: PASSPORT, ts: Date.now(), nonce: crypto.randomUUID(), aud: 'https://shop.example', ...fields })).toString('base64url');
  return { payload, signature: Buffer.from(ed25519.sign(Buffer.from(payload, 'base64url'), seed)).toString('base64url') };
}
export function params(route: Route, value = AGENT): Record<string, any> {
  return { id: route.path.startsWith('/agents/') ? 'slh1.' + 'A'.repeat(43) : route.path.includes('passports/') ? PASSPORT : value,
    pid: 'pass1.' + 'A'.repeat(43), passportId: PASSPORT, seq: '1', attemptId: FOREIGN, provider: 'openai', service: 'github', path: route.path.includes('/svc/') ? ['repos', 'acme', 'web', 'issues'] : ['v1', 'chat', 'completions'] };
}
export function urlFor(route: Route, p = params(route)) {
  return 'https://edge.example' + route.path.replace(/\[\.\.\.path\]/g, p.path.join('/')).replace(/\[([^\]]+)\]/g, (_, k: string) => encodeURIComponent(String(p[k])));
}
function baseBody(route: Route) {
  if (route.path.endsWith('/challenge')) return pqChallenge();
  if (route.path.endsWith('/agent-token')) return proof();
  if (route.path.endsWith('/delegated')) return { ...proof(), chain: [] };
  if (route.path.endsWith('/device/token')) return { device_code: 'd'.repeat(43) };
  if (route.path.endsWith('/device/start')) return { client_name: 'edge client' };
  if (route.path.includes('/[provider]/')) return { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'edge' }] };
  return {};
}
function authFor(route: Route) { return route.area === 'control' ? `Bearer ${KEY}` : route.area === 'agent' || route.area === 'proxy' ? `Bearer ${visa}` : ''; }
export function request(route: Route, method: string, raw: string | undefined, auth = authFor(route), p = params(route), ct: string | null = 'application/json') {
  const headers: Record<string, string> = { 'x-forwarded-for': '203.0.113.20' };
  if (auth) headers.authorization = auth;
  if (ct !== null) headers['content-type'] = ct;
  const url = new URL(urlFor(route, p));
  if ('queryEdge' in p) for (const key of ['limit', 'status', 'agent_id', 'model', 'provider', 'origin', 'output_tokens', 'seq', 'receipt_id', 'session']) url.searchParams.set(key, String(p.queryEdge));
  const req = new Request(url, { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: raw }) });
  if (ct === null) req.headers.delete('content-type');
  return req;
}
export async function invoke(route: Route, method: string, raw?: string, options: { auth?: string; p?: Record<string, any>; ct?: string | null } = {}): Promise<Response> {
  const mod = await route.load();
  const req = request(route, method, raw, options.auth, options.p, options.ct);
  const handler = autoImplementMethods(mod)[method as typeof verbs[number]];
  return await handler(req as any, { params: Promise.resolve(options.p ?? params(route)) } as any) as Response;
}

export const strings = [
  ['empty', ''], ['one-megabyte', 'x'.repeat(1024 * 1024)], ['NUL', '\u0000'], ['controls', '\u0001\u0008\u001b\u007f'],
  ['bidi', '\u202eadmin\u202c'], ['lookalike', 'аgent-ｅxample'], ['traversal', '../'], ['encoded-traversal', '%2e%2e'], ['other-tenant-uuid', FOREIGN],
] as const;

const hostileObject = { toString: null, valueOf: null };
// Exercise each scalar independently: putting every bad field in one body
// lets the first refusal conceal a later field's throwing coercion.
const scalarBodyFields = [
  'name', 'client_name', 'device_code', 'id', 'agent_id', 'origin', 'subject', 'model',
  'amount', 'tokens', 'microcents', 'budget_tokens', 'budget_cents', 'max_tokens', 'expected_revision',
  'outcome', 'passportPubkey', 'passportProof', 'graceSeconds', 'expiresAt', 'payload', 'signature',
  'certificate', 'pop', 'pid', 'action', 'code', 'jti', 'mode', 'owner_key_id', 'provider', 'seen_action', 'status', 'strategy', 'timestamp', 'ts',
];

function hostileBody(route: Route, field: string) {
  const base = route.path.endsWith('/resolve') ? { outcome: 'spent', tokens: 1, microcents: 1 }
    : route.path.endsWith('/rotate') ? { passportPubkey: PASSPORT, passportProof: Buffer.from(ed25519.sign(passportProofMessage(USER, PASSPORT, 'http://localhost:3000'), seed)).toString('base64url') }
    : baseBody(route);
  return JSON.stringify({ ...base, [field]: hostileObject });
}

function bodyCases(route: Route): { name: string; raw?: string; ct?: string | null }[] {
  const base = baseBody(route);
  const json = (v: unknown) => JSON.stringify(v);
  const cap = route.cap;
  return [
    { name: 'missing' }, { name: 'empty', raw: '' }, { name: 'null', raw: 'null' }, { name: 'array', raw: '[]' },
    { name: 'wrong-content-type', raw: json(base), ct: 'text/plain' }, { name: 'absent-content-type', raw: json(base), ct: null },
    { name: 'invalid-json', raw: '{' }, { name: 'deep-1000', raw: '{"extra":' + '['.repeat(1000) + '0' + ']'.repeat(1000) + '}' },
    { name: 'duplicate-keys', raw: '{"amount":1,"amount":-1,"budget_tokens":1,"budget_tokens":-1}' },
    { name: 'unknown-extra-keys', raw: json({ ...base, extra: { admin: true, user_id: OTHER_USER, provider_key: PROVIDER_KEY } }) },
    ...[ ['number-as-string', '100'], ['huge-number', 1e100], ['negative', -1], ['noninteger', 1.5], ['NaN-string', 'NaN'] ].map(([name, value]) => ({ name: String(name), raw: json({ ...base, amount: value, tokens: value, microcents: value, budget_tokens: value, budget_cents: value, max_tokens: value, expected_revision: value }) })),
    ...strings.map(([name, value]) => ({ name: `string-${name}`, raw: json({ ...base, name: value, client_name: value, device_code: value, id: value, agent_id: value, origin: value, subject: value, model: value }) })),
    ...scalarBodyFields.map(field => ({ name: `hostile-object-${field}`, raw: hostileBody(route, field) })),
    ...(cap ? [{ name: 'at-cap', raw: '{}' + ' '.repeat(cap - 2) }, { name: 'cap-plus-one', raw: '{}' + ' '.repeat(cap - 1) }, { name: 'over-cap', raw: '{}' + ' '.repeat(cap * 2 - 2) }, { name: 'utf8-cap-plus-one', raw: '"' + 'é'.repeat(Math.floor((cap - 2) / 2)) + 'x"' }] : []),
  ];
}

export function routeSuite(route: Route, extraCases?: () => void) {
  describe(route.path, () => {
    beforeEach(async () => {
      vi.stubEnv('VISA_SECRET', 'edge-suite-only-visa-secret-with-more-than-32-bytes');
      vi.stubEnv('VISA_SECRET_PREV', '');
      vi.stubEnv('PASSCONTROL_ISSUER', 'https://edge.example');
      vi.stubEnv('INSTANCE_SIGNING_KEY', Buffer.from(new Uint8Array(32).fill(29)).toString('base64url'));
      vi.stubEnv('INSTANCE_SIGNING_KEY_PREV', '');
      vi.stubEnv('INSTANCE_SIGNING_KEY_HISTORY', '');
      vi.stubEnv('CACHE_ENC_KEY', Buffer.from(new Uint8Array(32).fill(31)).toString('base64url'));
      vi.stubEnv('SENTRY_DSN', '');
      vi.stubEnv('SYSTEM_HEALTH_OPERATORS', '');
      await resetIo();
      io.rows.agents = [/\/(?:challenge|agent-token)$/.test(route.path) ? { ...ownAgent(), passport_pubkey: testPass.passportId } : ownAgent()];
      io.rows.agent_passes = [{ pid: testPass.pid, passport_pubkey: testPass.passportId,
        agent_id: AGENT, user_id: USER, pub: testPass.jwk.pub, pass_revocations: [],
        nbf: new Date(Date.now() - 3_600_000).toISOString(), exp: new Date(Date.now() + 3_600_000).toISOString() }];
      io.cache.set(`killswitch:passes-loaded:${USER}`, 1);
      // The tenant's credential: since the whole-repo review (2026-11-25) a provider key is
      // read only for the credential the endpoint decision named, never unbound.
      io.rows.provider_credentials = [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', user_id: USER, provider: 'openai', endpoint_base_url: null, is_active: true }];
      const input = { agentId: AGENT, userId: USER, ...testPassBinding, scope: [{ provider: 'openai', models: ['*'] }], budgetTokens: null, budgetCents: null, spentTokens: 0, spentMicrocents: 0, jti: crypto.randomUUID() };
      visa = (await mintVisa(input)).token;
      otherVisa = (await mintVisa({ ...input, agentId: FOREIGN, userId: OTHER_USER })).token;
      const parts = visa.split('.');
      const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString());
      expired = await new SignJWT({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).sign(new TextEncoder().encode(process.env.VISA_SECRET!));
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

    extraCases?.();
    if (route.path.includes('/auth/device/')) {
      it.each([null, [], 42, true, 'hello'])('R2-F6 refuses non-object device body %j before device state', async value => {
        const res = await invoke(route, 'POST', JSON.stringify(value));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'invalid_request' });
        expect([...io.cache.keys()].filter(key => key.startsWith('devauth:'))).toEqual([]);
      });
    }

    if (route.path.endsWith('/auth/delegated')) {
      it.each(['payload', 'signature', 'passport_id', 'nonce'])('R2-F6 refuses empty %s before claiming any nonce', async field => {
        const signedField = field === 'passport_id' || field === 'nonce';
        const body = { ...proof(signedField ? { [field]: '' } : {}), chain: ['x'], ...(!signedField ? { [field]: '' } : {}) };
        const res = await invoke(route, 'POST', JSON.stringify(body));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: signedField ? 'invalid_payload' : 'missing_fields' });
        expect([...io.cache.keys()].filter(key => key.startsWith('nonce:'))).toEqual([]);
      });
    }

    it.each(verbs)('method %s uses exported handler or actual Next default', async method => {
      const mod = await route.load();
      const res = await invoke(route, method, JSON.stringify(baseBody(route)));
      if (!mod[method]) {
        if (method === 'OPTIONS') { expect(res.status).toBe(204); expect(res.headers.get('allow')).toContain('OPTIONS'); }
        else if (method !== 'HEAD' || !mod.GET) expect(res.status).toBe(405);
      }
      await responseContract(res, route.area, !mod[method], method === 'HEAD');
    });

    if (route.path === '/api/auth/challenge') {
      // FINDING: EDGE-A01 JSON null dereferences a property and returns 500; malformed input must get 4xx. fixed.
      it('EDGE-A01 challenge rejects JSON null without 500', async () => {
        const res = await invoke(route, 'POST', 'null');
        await responseContract(res, route.area);
        expect(res.status).toBeGreaterThanOrEqual(400);
      });
    }

    if (route.path === '/api/auth/agent-token') {
      it('R2-F5 refuses a signed hostile-object ttl with 400', async () => {
        const res = await invoke(route, 'POST', JSON.stringify(pqChallenge({ purpose: 'agent-token', pid: testPass.pid, aud: 'https://shop.example', ttl: hostileObject })));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'invalid_payload' });
      });
      it('requires an upgrade for a signed Ed25519 passport proof', async () => {
        io.rows.agents = [ownAgent()];
        const res = await invoke(route, 'POST', JSON.stringify(proof({ purpose: 'agent-token' })));
        expect(res.status).toBe(426);
        expect(await res.json()).toMatchObject({ error: 'passport_algorithm_retired' });
        expect([...io.cache.keys()].filter(key => key.startsWith('nonce:'))).toEqual([]);
      });
      // FINDING: EDGE-A02 JSON null dereferences a property and returns 500; malformed input must get 4xx. fixed.
      it('EDGE-A02 agent-token rejects JSON null without 500', async () => {
        const res = await invoke(route, 'POST', 'null');
        await responseContract(res, route.area);
        expect(res.status).toBeGreaterThanOrEqual(400);
      });
    }

    if (route.path === '/api/auth/delegated') {
      // FINDING: EDGE-A03 JSON null dereferences a property and returns 500; malformed input must get 4xx. fixed.
      it('EDGE-A03 delegated rejects JSON null without 500', async () => {
        const res = await invoke(route, 'POST', 'null');
        await responseContract(res, route.area);
        expect(res.status).toBeGreaterThanOrEqual(400);
      });
    }

    if (route.path === '/api/control/v1/agents/[id]/delegations/revoke') {
      // FINDING: EDGE-C01 JSON null dereferences a property and returns 500; malformed input must get 4xx. fixed.
      it('EDGE-C01 delegation revoke rejects JSON null without 500', async () => {
        const res = await invoke(route, 'POST', 'null');
        await responseContract(res, route.area);
        expect(res.status).toBeGreaterThanOrEqual(400);
      });
    }

    if (route.path === '/api/control/v1/agents/[id]/holds/[attemptId]/resolve') {
      // FINDING: EDGE-C02 JSON null dereferences a property and returns 500; malformed input must get 4xx. fixed.
      it('EDGE-C02 hold resolve rejects JSON null without 500', async () => {
        const res = await invoke(route, 'POST', 'null');
        await responseContract(res, route.area);
        expect(res.status).toBeGreaterThanOrEqual(400);
      });
    }

    if (route.path === '/api/control/v1/agents/[id]/rotate') {
      // FINDING: EDGE-C03 JSON null dereferences a property and returns 500; malformed input must get 4xx. fixed.
      it('EDGE-C03 passport rotate rejects JSON null without 500', async () => {
        const res = await invoke(route, 'POST', 'null');
        await responseContract(res, route.area);
        expect(res.status).toBeGreaterThanOrEqual(400);
      });
    }

    if (route.path === '/api/auth/challenge') {
      // FINDING: EDGE-A04 A base64url payload containing JSON null reaches payload.passport_id and returns 500. fixed.
      it('EDGE-A04 challenge rejects null inside signed payload', async () => {
        const res = await invoke(route, 'POST', JSON.stringify({ payload: 'bnVsbA', signature: 'invalid' }));
        await responseContract(res, route.area);
      });
    }
    if (route.path === '/api/auth/agent-token') {
      // FINDING: EDGE-A05 The outer envelope is an object, but a decoded null payload still returns 500. fixed.
      it('EDGE-A05 agent-token rejects null inside signed payload', async () => {
        const res = await invoke(route, 'POST', JSON.stringify({ payload: 'bnVsbA', signature: 'invalid' }));
        await responseContract(res, route.area);
      });
    }

    if (['/api/auth/challenge', '/api/auth/agent-token', '/api/auth/delegated'].includes(route.path)) {
      const doorProof = route.path.endsWith('/challenge') ? pqChallenge
        : route.path.endsWith('/agent-token')
          ? (fields: Record<string, unknown> = {}) => pqChallenge({ purpose: 'agent-token', pass_id: undefined, pid: testPass.pid, aud: 'https://shop.example', ...fields })
          : proof;
      it.each([null, [], 42, true, 'text'])('refuses non-object envelope %j with 400', async value => {
        const res = await invoke(route, 'POST', JSON.stringify(value));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'missing_fields' });
      });
      it.each(['payload', 'signature'])('refuses non-string %s before proof processing', async field => {
        for (const value of [null, 1, true, [], {}, hostileObject]) {
          const res = await invoke(route, 'POST', JSON.stringify({ ...doorProof(), chain: ['unused'], [field]: value }));
          expect(res.status).toBe(400);
          expect(await res.json()).toMatchObject({ error: 'missing_fields' });
        }
      });
      it.each([null, [], 42, true, 'text'])('refuses decoded non-object payload %j', async value => {
        const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
        const res = await invoke(route, 'POST', JSON.stringify({ payload, signature: 'invalid', chain: ['unused'] }));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'invalid_payload' });
      });
      it.each(['passport_id', 'nonce'])('refuses non-string signed %s', async field => {
        for (const value of [null, 1, true, [], {}, hostileObject]) {
          const res = await invoke(route, 'POST', JSON.stringify({ ...doorProof({ [field]: value }), chain: ['unused'] }));
          expect(res.status).toBe(400);
          expect(await res.json()).toMatchObject({ error: 'invalid_payload' });
        }
      });
      it('refuses an undecodable signature with the existing authentication error', async () => {
        const res = await invoke(route, 'POST', JSON.stringify({ ...doorProof({ purpose: route.path.split('/').pop(), ...(route.path.endsWith('/agent-token') ? {} : { aud: undefined }) }), signature: '%', chain: ['unused'] }));
        const retired = route.path.endsWith('/delegated');
        expect(res.status).toBe(retired ? 426 : 401);
        expect(await res.json()).toMatchObject({ error: retired ? 'passport_algorithm_retired' : 'bad_signature' });
      });
    }

    if (route.area === 'control' && (route.nullFindingMethod || route.directParser)) {
      it.each([null, [], 42, true, 'text'])('refuses non-object control body %j with 400', async value => {
        const method = route.controlBodyMethod ?? 'POST';
        expect((await invoke(route, method, JSON.stringify(value))).status).toBe(400);
      });
    }

    if (route.area === 'auth' && !route.path.includes('/device/') && !route.path.endsWith('/passes')) {
      it.each(([
        ['payload-null', null], ['payload-array', []], ['payload-number', 1],
        ['timestamp-string', { ts: '100' }], ['timestamp-huge', { ts: 1e100 }], ['timestamp-negative', { ts: -1 }],
        ['passport-number', { passport_id: 123 }], ['passport-object', { passport_id: {} }],
        ['nonce-number', { nonce: 123 }], ['nonce-object', { nonce: {} }],
        ...['passport_id', 'nonce', 'ts', 'aud', 'ttl', 'purpose'].map(field => [`hostile-object-${field}`, { [field]: hostileObject }]),
        ...strings.map(([name, value]) => [`passport-${name}`, { passport_id: value }]),
        ...strings.map(([name, value]) => [`audience-${name}`, { aud: value }]),
      ] as [string, unknown][]).filter(([name]) => !(name === 'payload-null' && !route.path.endsWith('/delegated'))))('POST signed payload %s', async (_name, fields) => {
        let body = proof(fields && typeof fields === 'object' && !Array.isArray(fields) ? fields as Record<string, unknown> : {});
        if (!fields || Array.isArray(fields) || typeof fields !== 'object') {
          const payload = Buffer.from(JSON.stringify(fields)).toString('base64url');
          body = { payload, signature: Buffer.from(ed25519.sign(Buffer.from(payload, 'base64url'), seed)).toString('base64url') };
        }
        const res = await invoke(route, 'POST', JSON.stringify({ ...body, ...(route.path.endsWith('/delegated') ? { chain: [] } : {}) }));
        await responseContract(res, route.area);
      });
      it('POST revoked passport never mints a credential', async () => {
        io.rows.agents![0]!.status = 'revoked';
        const res = await invoke(route, 'POST', JSON.stringify({ ...proof(), ...(route.path.endsWith('/delegated') ? { chain: [] } : {}) }));
        expect(res.status).toBeGreaterThanOrEqual(400);
        await responseContract(res, route.area);
      });
    }

    if (route.path.includes('/passports/') || route.area === 'verify') {
      it('public projection drops private fields returned by persistence', async () => {
        io.rpc.mockResolvedValue({ data: { passport_pubkey: PASSPORT, status: 'active', matched_rows: 1, created_at: new Date().toISOString(), agent_id: AGENT, user_id: OTHER_USER, api_key: PROVIDER_KEY, private_key: PROVIDER_KEY, policy: PRIVATE_MARKER }, error: null });
        const res = await invoke(route, 'GET');
        expect(res.status).toBe(200);
        expect((await res.clone().json()).data.passportId).toBe(PASSPORT);
        // 0113's stop-check ids are read, never projected.
        expect(await res.clone().text()).not.toMatch(new RegExp(`${AGENT}|${OTHER_USER}|agent_id|user_id`));
        await responseContract(res, route.area);
      });
      it('public database outage is documented JSON 503 without leaked diagnostics', async () => {
        io.rpc.mockResolvedValue({ data: null, error: { message: `SELECT key FROM vault: ${PROVIDER_KEY}` } });
        const res = await invoke(route, 'GET');
        expect(res.status).toBe(503);
        await responseContract(res, route.area);
      });
    }
    if (route.area === 'proxy') {
      it.each(['upstream-error', 'upstream-success'])('%s JSON never echoes the injected provider key', async kind => {
        io.fetch.mockImplementation(async () => Response.json({ error: { message: PROVIDER_KEY }, encoded: Buffer.from(PROVIDER_KEY).toString('base64'), hex: Buffer.from(PROVIDER_KEY).toString('hex') }, { status: kind === 'upstream-error' ? 400 : 200, headers: { 'x-request-id': PROVIDER_KEY, authorization: `Bearer ${PROVIDER_KEY}` } }));
        const res = await invoke(route, 'POST', JSON.stringify(baseBody(route)));
        expect(io.fetch).toHaveBeenCalledTimes(1);
        const forwarded = io.fetch.mock.calls[0]!;
        const upstreamHeaders = new Headers((forwarded[1] as RequestInit).headers);
        expect(upstreamHeaders.get('authorization') ?? upstreamHeaders.get('x-api-key')).toContain(PROVIDER_KEY);
        expect(res.status).toBe(kind === 'upstream-error' ? 400 : 200);
        await responseContract(res, route.area);
      });
      it.each(['..', '%2e%2e', 'a/../b', '%2F..'])('path segment %s cannot reach upstream', async segment => {
        const p = { ...params(route), path: [segment] };
        const res = await invoke(route, 'POST', JSON.stringify(baseBody(route)), { p });
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(io.fetch).not.toHaveBeenCalled();
        await responseContract(res, route.area);
      });
    }

    if (route.path === '/api/control/v1/agents' || route.path === '/api/control/v1/agents/[id]') {
      // FINDING: EDGE-C08 Number.isInteger(1e100) accepts an out-of-range budget; PostgreSQL 22003 is surfaced as 500 instead of input validation 422. fixed.
      it('EDGE-C08 huge numeric budget is refused before PostgreSQL overflow', async () => {
        const newSeed = new Uint8Array(32).fill(71);
        const passport = Buffer.from(ed25519.getPublicKey(newSeed)).toString('base64url');
        const passportProof = Buffer.from(ed25519.sign(passportProofMessage(USER, passport, 'http://localhost:3000'), newSeed)).toString('base64url');
        const method = route.path.endsWith('/[id]') ? 'PATCH' : 'POST';
        const res = await invoke(route, method, JSON.stringify({ name: 'edge', passportPubkey: passport, passportProof, scopes: [{ provider: 'openai', models: ['*'] }], budget_tokens: 1e100, budget_cents: 1e100 }));
        await responseContract(res, route.area);
        expect(res.status).toBe(422);
        expect(io.calls.filter(c => c.table === 'agents' && c.operation !== 'select')).toHaveLength(0);
      });
    }

    if (route.path === '/api/control/v1/agents' || route.path === '/api/control/v1/agents/[id]') {
      it.each([
        ['budget_tokens', Number.MAX_SAFE_INTEGER + 1],
        ['budget_cents', Number.MAX_SAFE_INTEGER + 1],
        ['budget_cents', 2_147_483_648],
      ])('refuses %s=%s before any agent write', async (field, value) => {
        const method = route.path.endsWith('/[id]') ? 'PATCH' : 'POST';
        const res = await invoke(route, method, JSON.stringify({ name: 'edge', scopes: [{ provider: 'openai', models: ['*'] }], [field]: value }));
        expect(res.status).toBe(422);
        expect(io.calls.filter(c => c.table === 'agents' && c.operation !== 'select')).toHaveLength(0);
      });
      it.each(['100', -1, 1.5, 'NaN'])('money boundary rejects budget_tokens=%s before any agent write', async amount => {
        const method = route.path.endsWith('/[id]') ? 'PATCH' : 'POST';
        const res = await invoke(route, method, JSON.stringify({ name: 'edge', passportPubkey: PASSPORT, scopes: [{ provider: 'openai', models: ['*'] }], budget_tokens: amount }));
        expect(res.status).toBe(422);
        expect(io.calls.filter(c => c.table === 'agents' && c.operation !== 'select')).toHaveLength(0);
        await responseContract(res, route.area);
      });
    }

    if (route.directParser) {
      // FINDING: EDGE-C06 These control routes parse req.json()/req.text() directly, bypassing the control plane's 64 KiB cap. fixed.
      it('EDGE-C06 direct control parser enforces the shared body cap', async () => {
        for (const method of route.methods.filter(m => m === 'POST' || m === 'PATCH')) {
          const res = await invoke(route, method, '{}' + ' '.repeat(65535));
          await responseContract(res, route.area);
          expect(res.status).toBe(413);
        }
      });
      // FINDING: EDGE-C07 The same direct parsers bypass application/json enforcement and parse text/plain as JSON. fixed.
      it('EDGE-C07 direct control parser rejects text/plain', async () => {
        for (const method of route.methods.filter(m => m === 'POST' || m === 'PATCH')) {
          const res = await invoke(route, method, '{}', { ct: 'text/plain' });
          await responseContract(res, route.area);
          expect(res.status).toBe(415);
        }
      });
    }

    if (route.area === 'agent' || route.area === 'proxy') {
      it('revoking a previously resolved Direct Agent Key refuses its next request', async () => {
        let revoked = false;
        io.rpc.mockImplementation(async (name: string) => {
          if (name === 'authenticate_direct_agent_key') return { data: revoked ? null : { key_id: '33333333-3333-4333-8333-333333333333', agent_id: AGENT, user_id: USER, agent_status: 'active', allowed_scopes: [{ provider: 'openai', models: ['*'] }], budget_tokens: null, budget_cents: null }, error: null };
          return { data: name === 'get_provider_key' || name === 'get_provider_key_for_credential' ? PROVIDER_KEY : null, error: null };
        });
        const method = route.path.endsWith('/self') ? 'GET' : 'POST';
        const first = await invoke(route, method, JSON.stringify(baseBody(route)), { auth: `Bearer ${DIRECT}` });
        expect(first.status).not.toBe(401);
        await responseContract(first, route.area);
        revoked = true;
        const second = await invoke(route, method, JSON.stringify(baseBody(route)), { auth: `Bearer ${DIRECT}` });
        expect(second.status).toBe(401);
        await responseContract(second, route.area);
      });
    }

    // Body rows execute only for exported non-GET/HEAD verbs. Fetch Request
    // disallows bodies on GET/HEAD; their query/path matrix is separate below.
    const methods = route.methods.filter(m => m !== 'GET' && m !== 'HEAD');
    if (route.area === 'control' && methods.some(method => boundedBodyMethod(route, method))) {
      // FINDING: EDGE-C05 readJsonBody compares JS UTF-16 length with a byte limit. A 65,537-byte JSON body is parsed instead of refused 413. fixed.
      it('EDGE-C05 control body limit counts UTF-8 bytes', async () => {
        const raw = '"' + 'é'.repeat(32767) + 'x"';
        expect(new TextEncoder().encode(raw)).toHaveLength(65537);
        const statuses = [];
        for (const method of methods.filter(m => boundedBodyMethod(route, m))) {
          const res = await invoke(route, method, raw);
          statuses.push(res.status);
          await responseContract(res, route.area);
        }
        expect(statuses).toEqual(statuses.map(() => 413));
      });
    }
    if (['/api/auth/agent-token', '/api/auth/delegated'].includes(route.path)) {
      it('refuses oversized malformed UTF-8 JSON before parsing or claiming a nonce', async () => {
        const cap = route.cap!;
        const malformed = '"' + 'é'.repeat(cap / 2);
        expect(Buffer.byteLength(malformed)).toBe(cap + 1);
        const res = await invoke(route, 'POST', malformed);
        expect(res.status).toBe(413);
        expect(await res.json()).toMatchObject({ error: 'payload_too_large' });
        const atCap = malformed.slice(0, -1) + 'x';
        expect(Buffer.byteLength(atCap)).toBe(cap);
        const parsed = await invoke(route, 'POST', atCap);
        expect(parsed.status).toBe(400);
        expect(await parsed.json()).toMatchObject({ error: 'invalid_json' });
        expect([...io.cache.keys()].filter(key => key.startsWith('nonce:'))).toEqual([]);
      });
    }
    for (const method of methods) {
      it.each(bodyCases(route).filter(row => !(row.name === 'huge-number' && route.path === '/api/control/v1/agents/[id]' && method === 'PATCH') && !(row.name === 'null' && route.nullFindingMethod && method === route.nullFindingMethod) && !(row.name === 'utf8-cap-plus-one' && route.area === 'control' && boundedBodyMethod(route, method))))(`${method} body $name`, async row => {
        const res = await invoke(route, method, row.raw, { ct: row.ct });
        await responseContract(res.clone(), route.area, false, method === 'HEAD');
        if (row.name.startsWith('hostile-object-')) {
          const field = row.name.slice('hostile-object-'.length);
          const expected = route.path.endsWith('/device/start') && field === 'client_name' ? [400, 'invalid_request']
            : route.path.endsWith('/device/token') && field === 'device_code' ? [400, 'expired_token']
            : route.path.endsWith('/resolve') && ['outcome', 'tokens', 'microcents'].includes(field) ? [400, 'invalid_request']
            : route.path.endsWith('/rotate') && ['passportPubkey', 'graceSeconds', 'expiresAt'].includes(field) ? [422, 'invalid_request'] : null;
          if (expected) {
            expect(res.status).toBe(expected[0]);
            const body = await res.clone().json();
            expect(typeof body.error === 'string' ? body.error : body.error.code).toBe(expected[1]);
          }
        }
        if (['cap-plus-one', 'over-cap'].includes(row.name) && boundedBodyMethod(route, method)) expect(res.status).toBe(413);
        if (row.name === 'utf8-cap-plus-one' && boundedBodyMethod(route, method)) expect(res.status).toBe(413);
        if (row.name === 'at-cap' && boundedBodyMethod(route, method)) expect(res.status).not.toBe(413);
      });
    }

    for (const method of route.methods) {
      it.each(strings)(`${method} params/query %s`, async (_name, value) => {
        const p: Record<string, any> = { ...params(route), id: value, passportId: value, attemptId: value, seq: value, queryEdge: value };
        if (route.path.includes('/[provider]/')) { p.provider = value; p.path = [value]; }
        if (route.path.includes('/svc/')) { p.service = value; p.path = [value]; }
        const res = await invoke(route, method, JSON.stringify(baseBody(route)), { p });
        await responseContract(res, route.area, false, method === 'HEAD');
      });
      it.each(['missing', 'malformed', 'wrong-scheme', 'direct-key', 'control-key', 'expired-visa', 'revoked-key'])(`${method} auth %s`, async kind => {
        if (kind === 'revoked-key') io.rows.api_keys![0]!.revoked_at = new Date().toISOString();
        const auth = ({ missing: '', malformed: 'Bearer', 'wrong-scheme': `Basic ${KEY}`, 'direct-key': `Bearer ${DIRECT}`, 'control-key': `Bearer ${KEY}`, 'expired-visa': `Bearer ${expired}`, 'revoked-key': `Bearer ${route.area === 'control' ? KEY : DIRECT}` } as Record<string, string>)[kind]!;
        const credentialBody = route.area === 'auth' && !route.path.includes('/device/') ? {} : baseBody(route);
        const res = await invoke(route, method, JSON.stringify(credentialBody), { auth });
        if (route.area === 'auth' && !route.path.endsWith('/device/start')) expect(res.status).toBeGreaterThanOrEqual(400);
        if (route.area === 'control' && kind !== 'control-key' || ['agent', 'proxy'].includes(route.area)) {
          // The LLM HEAD probe is deliberately anonymous and returns 204.
          if (!(route.path.includes('/[provider]/') && method === 'HEAD')) expect(route.unauthenticatedGet && method === 'GET' ? [route.unauthenticatedGet] : [401, 403]).toContain(res.status);
        }
        await responseContract(res, route.area, false, method === 'HEAD');
      });
      it(`${method} foreign tenant object cannot expose private data`, async () => {
        // Public passport/mandate routes intentionally disclose their public
        // projection across tenants; the private marker must still stay private.
        io.rows.agents!.push({ ...ownAgent(), id: FOREIGN, user_id: OTHER_USER, name: PRIVATE_MARKER, passport_pubkey: 'f'.repeat(43) });
        for (const table of ['missions', 'agent_logs',
          'admin_audit', 'delegation_revocations']) io.rows[table] = [{ id: FOREIGN, user_id: OTHER_USER, agent_id: FOREIGN, seq: 1, name: PRIVATE_MARKER, metadata: PRIVATE_MARKER, document: null }];
        const p = { ...params(route), id: FOREIGN, attemptId: FOREIGN };
        const res = await invoke(route, method, JSON.stringify(baseBody(route)), { p });
        if (route.area === 'control' && route.path.includes('[id]')) expect(res.status === 200 && route.foreignDeleteAllowed && method === 'DELETE' || res.status >= 400).toBe(true);
        await responseContract(res, route.area, false, method === 'HEAD');
      });
      if (route.area === 'agent' || route.area === 'proxy') it(`${method} other agent visa cannot select caller's agent`, async () => {
        const res = await invoke(route, method, JSON.stringify(baseBody(route)), { auth: `Bearer ${otherVisa}` });
        // A valid visa is bound to its own agent, rather than to an id supplied
        // by the client. Refusal or a response about its OWN identity is valid.
        const body = await res.clone().text();
        expect(body).not.toContain(AGENT);
        await responseContract(res, route.area, false, method === 'HEAD');
      });
    }
  });
}

// GET/HEAD/DELETE do not consume a bounded body in these route contracts.
function boundedBodyMethod(route: Route, method: string) {
  return !['GET', 'HEAD', 'DELETE'].includes(method) &&
    (route.area === 'control' ? route.boundedBody === true : route.cap !== undefined);
}
