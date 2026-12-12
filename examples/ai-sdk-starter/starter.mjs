import { generateText, APICallError } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { classifyRefusal, receiptsHeader } from './refusal.mjs';

export { classifyRefusal, receiptsHeader };

export function configFromEnv(env) {
  const direct = (env.OPENAI_BASE_URL || '').trim();
  const local = (env.PASSCONTROL_SIDECAR_BASE_URL || '').trim();
  if (Boolean(direct) === Boolean(local)) {
    throw new Error('Choose exactly one mode: dashboard Setup file or local Passport sidecar.');
  }
  let base;
  try { base = new URL(direct || local); }
  catch { throw new Error('The configured gateway URL is not valid.'); }
  const route = /^\/api\/v1\/([a-z0-9-]+)(?:\/v1)?\/?$/.exec(base.pathname);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if (!route || base.username || base.password || base.search || base.hash ||
      !(base.protocol === 'https:' || (base.protocol === 'http:' && loopback))) {
    throw new Error('Use a PassControl provider route over HTTPS, or HTTP on loopback only.');
  }
  const apiKey = (direct ? env.OPENAI_API_KEY : env.PASSCONTROL_SIDECAR_API_KEY)?.trim();
  if (direct && !/^pc_agent_[\w-]{43}$/.test(apiKey ?? '')) {
    throw new Error('Use a PassControl Direct Agent Key, not a provider API key.');
  }
  if (local && (!loopback || !/^pcs_[\w-]{43}$/.test(apiKey ?? ''))) {
    throw new Error('Sidecar mode requires a local loopback URL and a pcs_ sidecar key.');
  }
  const candidate = (direct ? env.OPENAI_MODEL : env.PASSCONTROL_MODEL)?.trim();
  const model = candidate?.startsWith(route[1] + '/') ? candidate.slice(route[1].length + 1) : candidate;
  if (!model || model.length > 200) throw new Error('Set the exact model ID granted to your test agent.');
  return { baseURL: base.href.replace(/\/$/, ''), apiKey, model };
}

export async function firstCall(config, { prompt = 'Say hello in three words.' } = {}) {
  const provider = createOpenAICompatible({
    name: 'passcontrol',
    baseURL: config.baseURL,
    apiKey: config.apiKey,
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
  });
  try {
    const response = await generateText({
      model: provider(config.model), prompt, maxOutputTokens: 32, maxRetries: 0, abortSignal: AbortSignal.timeout(20000),
    });
    const headers = response.response?.headers;
    const receiptId = headers?.[receiptsHeader] ?? headers?.get?.(receiptsHeader) ?? null;
    return { status: 'allowed', text: response.text, receiptId };
  } catch (error) {
    if (!APICallError.isInstance(error)) throw new Error('Could not complete the model call.');
    return classifyRefusal(error.statusCode, error.responseBody, error.responseHeaders);
  }
}
