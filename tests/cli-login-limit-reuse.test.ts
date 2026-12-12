import { fakeGateway, isPqAuthRequest } from "./support/pq-fake-gateway.mjs";
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const origin = 'http://127.0.0.1:12345';
const id = '11111111-2222-4333-8444-555555555555';
const key = 'pc_' + 'k'.repeat(43);
const agent = { id, name: 'workstation', status: 'active', passport_pubkey: 'A'.repeat(43) };
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-login-limit-'));
  vi.stubEnv('XDG_CONFIG_HOME', dir);
  vi.resetModules();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

async function run({ interactive = false, answer = id, consent = true, opts = {}, agents = [agent], code = 'account_limit_reached', message = 'This workspace has reached its limit of 10 agents. Revoke one you no longer use to add another.', listFails = false } = {}) {
  const requests: { path: string; method: string; body: any }[] = [];
  const lines: string[] = [];
  const prompts: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); });
  const fake = fakeGateway({ onChallenge: () => Response.json({}, { status: 503 }) });
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const p = new URL(url).pathname;
    requests.push({ path: p, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : null });
    if (p.endsWith('/device/start')) return Response.json({ device_code: 'd'.repeat(43), user_code: 'FKDR8T2W', interval: 1 });
    if (p.endsWith('/device/token')) return Response.json({ user_id: 'tenant', api_key: key });
    if (p.endsWith('/agents') && init.method === 'GET') {
      if (listFails && requests.filter(r => r.path.endsWith('/agents') && r.method === 'GET').length > 1) throw Error('read unavailable');
      return Response.json({ data: agents });
    }
    if (p.endsWith('/agents') && init.method === 'POST') return Response.json({ error: { code, message } }, { status: 409 });
    if (p.endsWith('/rotate') || p.endsWith('/downgrade')) return Response.json({ data: {} });
    // Proof failure must not undo saved login configuration.
    if (isPqAuthRequest(url)) return fake.transport(url, init);
    throw Error('unexpected request ' + p);
  };
  const { loginCommand } = await import(/* @vite-ignore */ new URL('../cli/login.mjs', import.meta.url).href);
  let result: any, error: any;
  try {
    result = await loginCommand({ gateway: origin, new: true, ...opts }, {
      fetch: fetcher, sleep: async () => {}, interactive,
      promptLine: async (q: string) => { prompts.push(q); return answer; },
      confirmYes: async (q: string) => { prompts.push(q); return consent; },
    });
  } catch (e) { error = e; }
  return { result, error, out: lines.join('\n'), requests, prompts, config: path.join(dir, 'passcontrol', 'config') };
}

it('at the live limit, lists names + ids and exact recovery commands without writes in a pipe', async () => {
  const r = await run();
  expect(r.error).toBeTruthy();
  expect(r.out).toContain('limit of 10 agents');
  expect(r.out).toContain(`workstation`);
  expect(r.out).toContain(id);
  expect(r.out).toContain(`passcontrol login --reuse ${id} --gateway ${origin}`);
  expect(r.out).toContain(`${origin}/dashboard`);
  expect(r.prompts).toEqual([]);
  expect(r.requests.filter(r => r.method !== 'GET').map(r => r.path)).toEqual(['/api/auth/device/start', '/api/auth/device/token', '/api/control/v1/agents']);
  expect(fs.existsSync(r.config)).toBe(false);
  expect(r.out + String(r.error)).not.toContain(key);
});

it('interactive fallback uses the existing rotation path after explicit consent, with a signed public key only', async () => {
  const r = await run({ interactive: true });
  expect(r.error).toBeUndefined();
  expect(r.result.agentId).toBe(id);
  expect(r.out).toMatch(/grace window/);
  const rotation = r.requests.find(r => r.path.endsWith('/rotate'))!;
  expect(rotation.path).toBe(`/api/control/v1/agents/${id}/rotate`);
  expect(rotation.body.passportProof).toBeTruthy();
  const config = fs.readFileSync(r.config, 'utf8');
  const secret = config.match(/PASSPORT_SECRET=(.+)/)![1]!;
  expect(r.out + JSON.stringify(r.requests)).not.toContain(secret);
  expect(r.requests.filter(r => r.path.endsWith('/agents') && r.method === 'POST')).toHaveLength(1);
  expect(r.requests.some(r => /revoke|delete/.test(r.path))).toBe(false);
});

it.each(['', 'unknown'])('blank or invalid selection %j never rotates or saves', async answer => {
  const r = await run({ interactive: true, answer });
  expect(r.error).toBeTruthy();
  expect(r.requests.some(r => r.path.endsWith('/rotate'))).toBe(false);
  expect(fs.existsSync(r.config)).toBe(false);
});

it('declining rotation never rotates or saves', async () => {
  const r = await run({ interactive: true, consent: false });
  expect(r.error).toBeTruthy();
  expect(r.requests.some(r => r.path.endsWith('/rotate'))).toBe(false);
  expect(fs.existsSync(r.config)).toBe(false);
});

it('only offers active agents with an existing passport', async () => {
  const r = await run({ agents: [agent, { ...agent, id: 'revoked', name: 'old', status: 'revoked' }, { ...agent, id: 'keyless', name: 'direct', passport_pubkey: '' }] });
  expect(r.out).toContain('workstation');
  expect(r.out).not.toContain('revoked');
  expect(r.out).not.toContain('keyless');
});

it('explicit --reuse bypasses creation and still requires rotation consent', async () => {
  const r = await run({ interactive: true, opts: { new: false, reuse: id } });
  expect(r.error).toBeUndefined();
  expect(r.requests.some(r => r.path.endsWith('/agents') && r.method === 'POST')).toBe(false);
  expect(r.requests.some(r => r.path.endsWith('/rotate'))).toBe(true);
});

it('explicit --reuse cannot rotate in a pipe', async () => {
  const r = await run({ opts: { new: false, reuse: id } });
  expect(r.error).toBeTruthy();
  expect(r.requests.some(r => r.path.endsWith('/rotate'))).toBe(false);
  expect(r.prompts).toEqual([]);
});

it('does not turn unrelated refusals into a reuse flow', async () => {
  const r = await run({ code: 'agent_exists' });
  expect(String(r.error)).toContain('agent_exists');
  expect(r.out).not.toContain('--reuse');
});

it('preserves the daily-limit explanation without claiming a live limit', async () => {
  const r = await run({ message: 'Too many agents were created in the last 24 hours (the limit is 3). Try again later.' });
  expect(r.out).toContain('last 24 hours');
  expect(r.out).not.toContain('limit of 10');
});

it('failed refresh leaves config unchanged and gives dashboard recovery', async () => {
  const r = await run({ listFails: true });
  expect(r.error).toBeTruthy();
  expect(r.out).toContain(`${origin}/dashboard`);
  expect(fs.existsSync(r.config)).toBe(false);
});

it('no eligible agents means dashboard advice and no rotation prompt', async () => {
  const r = await run({ interactive: true, agents: [] });
  expect(r.error).toBeTruthy();
  expect(r.out).toContain('No active agents with passports');
  expect(r.prompts).toEqual([]);
});

it('printed retry preserves project destination', async () => {
  const r = await run({ opts: { project: true } });
  expect(r.out).toContain(`passcontrol login --reuse ${id} --gateway ${origin} --project`);
});

// Exercise the real CLI dispatcher and exit status without opening a listener,
// browser, credential store or outbound connection.
it('the real piped CLI exits 1 with actionable advice and no credential output', () => {
  const preload = path.join(dir, 'gateway.mjs');
  fs.writeFileSync(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    cp.spawn = () => {
      const child = new EventEmitter(); child.stdin = new PassThrough(); child.unref = () => {};
      queueMicrotask(() => child.emit('error', new Error('test opener disabled')));
      return child;
    };
    syncBuiltinESMExports();
    globalThis.fetch = async (url, init = {}) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/device/start')) return Response.json({ device_code: 'd'.repeat(43), user_code: 'FKDR8T2W', interval: 0.001 });
      if (p.endsWith('/device/token')) return Response.json({ user_id: 'tenant', api_key: ${JSON.stringify(key)} });
      if (p.endsWith('/agents') && init.method === 'GET') return Response.json({ data: [${JSON.stringify(agent)}] });
      if (p.endsWith('/agents') && init.method === 'POST') return Response.json({ error: { code: 'account_limit_reached', message: 'This workspace has reached its limit of 10 agents.' } }, { status: 409 });
      throw Error('unexpected request');
    };
  `);
  const child = spawnSync(process.execPath, ['--import', preload, path.join(process.cwd(), 'bin/passcontrol.mjs'), 'login', '--new', '--gateway', origin], {
    cwd: dir, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, XDG_CONFIG_HOME: dir, PASSCONTROL_API_KEY: '', PASSPORT_ID: '', PASSPORT_SECRET: '' },
  });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(1);
  expect(child.stdout).toContain(`passcontrol login --reuse ${id} --gateway ${origin}`);
  expect(child.stdout).toContain('limit of 10 agents');
  expect(child.stdout + child.stderr).not.toContain(key);
  expect(fs.existsSync(path.join(dir, 'passcontrol', 'config'))).toBe(false);
});
