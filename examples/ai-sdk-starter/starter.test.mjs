import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { configFromEnv, firstCall } from './starter.mjs';

const agentKey = 'pc_agent_' + 'a'.repeat(43);
const ok = {
  id: 'local-example', object: 'chat.completion', created: 1, model: 'demo-1',
  choices: [{ index: 0, message: { role: 'assistant', content: 'A mock hello.' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
};

async function fixture(t, status, payload, receiptId, extraHeaders = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let chunks = '';
    for await (const chunk of req) chunks += chunk;
    calls.push({ path: req.url, method: req.method, auth: req.headers.authorization, body: JSON.parse(chunks) });
    res.writeHead(status, { 'content-type': 'application/json',
      ...(receiptId ? { 'x-passcontrol-receipt-id': receiptId } : {}),
      ...extraHeaders });
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { calls, base: 'http://127.0.0.1:' + server.address().port };
}

test('existing AI SDK request goes through the configured PassControl route', async t => {
  const { calls, base } = await fixture(t, 200, ok, 'demo-test-id');
  const cfg = configFromEnv({ OPENAI_BASE_URL: base + '/api/v1/demo/v1', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' });
  assert.deepEqual(await firstCall(cfg), { status: 'allowed', text: 'A mock hello.', receiptId: 'demo-test-id' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/v1/demo/v1/chat/completions');
  assert.equal(calls[0].auth, 'Bearer ' + agentKey);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body.model, 'demo-1');
  assert.equal(calls[0].body.max_tokens, 32);
});

test('sidecar strips only the matching model provider prefix', async t => {
  const { calls, base } = await fixture(t, 200, ok);
  const localKey = 'pcs_' + 'a'.repeat(43);
  const cfg = configFromEnv({ PASSCONTROL_SIDECAR_BASE_URL: base + '/api/v1/openrouter',
    PASSCONTROL_SIDECAR_API_KEY: localKey, PASSCONTROL_MODEL: 'openrouter/openai/actual-id' });
  assert.equal((await firstCall(cfg)).receiptId, null);
  assert.equal(calls[0].body.model, 'openai/actual-id');
  assert.equal(calls[0].path, '/api/v1/openrouter/chat/completions');
  assert.equal(calls[0].auth, 'Bearer ' + localKey);
});

test('402 budget refusals are classified as refused and never retried', async t => {
  const msg = "This call would exceed this agent's cumulative spending limit.";
  const { calls, base } = await fixture(t, 402, { error: 'blocked_budget', message: msg }, 'deny-test-id');
  const cfg = configFromEnv({ OPENAI_BASE_URL: base + '/api/v1/demo', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' });
  assert.deepEqual(await firstCall(cfg), {
    status: 'refused', http: 402, code: 'blocked_budget', message: msg, receiptId: 'deny-test-id',
  });
  assert.equal(calls.length, 1);
});

test('402 period and pause budget refusals surface retry-after and are not retried', async t => {
  const { calls, base } = await fixture(
    t, 402, { error: 'blocked_budget_period', message: 'Period limit reached.' }, 'period-test-id', { 'retry-after': '1200' },
  );
  const cfg = configFromEnv({ OPENAI_BASE_URL: base + '/api/v1/demo', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' });
  assert.deepEqual(await firstCall(cfg), {
    status: 'refused', http: 402, code: 'blocked_budget_period', message: 'Period limit reached.', retryAfter: 1200, receiptId: 'period-test-id',
  });
  assert.equal(calls.length, 1);
});

test('403 scope/suspended and 429 loop refusals are classified as refused and never retried', async t => {
  const scope = await fixture(t, 403, { error: 'blocked_scope' }, 'scope-id');
  const scopeCfg = configFromEnv({ OPENAI_BASE_URL: scope.base + '/api/v1/demo', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' });
  assert.deepEqual(await firstCall(scopeCfg), { status: 'refused', http: 403, code: 'blocked_scope', receiptId: 'scope-id' });
  assert.equal(scope.calls.length, 1);

  const loop = await fixture(t, 429, { error: 'blocked_loop', message: 'Loop breaker paused.' }, 'loop-id', { 'retry-after': '60' });
  const loopCfg = configFromEnv({ OPENAI_BASE_URL: loop.base + '/api/v1/demo', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' });
  assert.deepEqual(await firstCall(loopCfg), {
    status: 'refused', http: 429, code: 'blocked_loop', message: 'Loop breaker paused.', retryAfter: 60, receiptId: 'loop-id',
  });
  assert.equal(loop.calls.length, 1);
});

test('503 blocked_budget_state and non-wire blocked_killed are not treated as cap/policy refusals', async t => {
  const state = await fixture(t, 503, { error: 'blocked_budget_state' }, 'state-id');
  const stateCfg = configFromEnv({ OPENAI_BASE_URL: state.base + '/api/v1/demo', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' });
  assert.deepEqual(await firstCall(stateCfg), { status: 'error', http: 503, code: 'blocked_budget_state', receiptId: 'state-id' });
  assert.equal(state.calls.length, 1);

  const killed = await fixture(t, 403, { error: 'blocked_killed' }, 'killed-id');
  const killedCfg = configFromEnv({ OPENAI_BASE_URL: killed.base + '/api/v1/demo', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' });
  assert.deepEqual(await firstCall(killedCfg), { status: 'error', http: 403, code: 'blocked_killed', receiptId: 'killed-id' });
  assert.equal(killed.calls.length, 1);
});

test('an upstream 503 is not a PassControl refusal and is not retried', async t => {
  const { calls, base } = await fixture(t, 503, { error: { message: 'unavailable' } });
  const cfg = configFromEnv({ OPENAI_BASE_URL: base + '/api/v1/demo', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' });
  assert.deepEqual(await firstCall(cfg), { status: 'error', http: 503, code: null, receiptId: null });
  assert.equal(calls.length, 1);
});

test('rejects accidental provider keys, remote sidecars, and non-gateway routes', () => {
  assert.throws(() => configFromEnv({ OPENAI_BASE_URL: 'https://passcontrol.vertias.eu/api/v1/openai/v1', OPENAI_API_KEY: 'sk-example', OPENAI_MODEL: 'demo-1' }), /Direct Agent Key/);
  assert.throws(() => configFromEnv({ PASSCONTROL_SIDECAR_BASE_URL: 'https://example.com/api/v1/demo', PASSCONTROL_SIDECAR_API_KEY: 'pcs_' + 'a'.repeat(43), PASSCONTROL_MODEL: 'demo-1' }), /loopback/);
  assert.throws(() => configFromEnv({ OPENAI_BASE_URL: 'https://api.openai.com/v1', OPENAI_API_KEY: agentKey, OPENAI_MODEL: 'demo-1' }), /provider route/);
});
