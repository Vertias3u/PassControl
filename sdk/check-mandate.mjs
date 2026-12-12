import { verifyAgent } from './verify.js';
import { DOOR_TOKEN_MAX_CHARS, doorOrigin } from '../cli/artifact-jwks.mjs';

const headersToForward = ['signature', 'signature-input', 'signature-agent', 'agent-token', 'passcontrol-act'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
function validAnswer(answer) {
  if (!record(answer) || answer.kind !== 'special' ||
      (answer.receipt !== undefined && (typeof answer.receipt !== 'string' || !answer.receipt))) return false;
  if (['revoked', 'expired', 'stopped'].includes(answer.decision)) return true;
  if (answer.decision === 'outside') return (answer.clause === null || nonnegative(answer.clause)) &&
    typeof answer.reason === 'string' && !!answer.reason &&
    (answer.narrowed_since === undefined || (typeof answer.narrowed_since === 'string' && /^[a-f0-9]{64}$/.test(answer.narrowed_since)));
  const left = answer.remaining;
  return answer.decision === 'inside' && nonnegative(answer.clause) && record(left) &&
    Object.keys(left).every(key => ['amount', 'currency', 'count'].includes(key)) &&
    (left.amount === undefined || nonnegative(left.amount)) &&
    (left.count === undefined || nonnegative(left.count)) &&
    (left.currency === undefined || (typeof left.currency === 'string' && /^[A-Z]{3}$/.test(left.currency))) &&
    (left.amount === undefined || left.currency !== undefined);
}

/** Public door helper; no credentials, discovery, or application internals. */
export async function checkMandate(request, { act, amount, commit, issuer: rawIssuer, fetch: transport = globalThis.fetch,
  pinnedRoots, trustOnFirstUse, requirePostQuantum, cutover }) {
  const refused = reason => ({ decision: 'refused', reason });
  const issuer = doorOrigin(rawIssuer);
  if (!issuer) return refused('invalid_issuer');
  const token = request.headers.get('agent-token');
  // This untrusted read can only refuse early, never choose an endpoint or allow.
  try {
    if (!token || token.length > DOOR_TOKEN_MAX_CHARS) return refused('invalid_token');
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))));
    if (!claims?.mnd) return refused('missing_mandate');
  } catch { return refused('invalid_token'); }
  const target = new URL(request.url);
  if (!doorOrigin(target.origin) || target.username || target.password || target.hash ||
      !['read', 'create', 'buy', 'send_message', 'sign_up'].includes(act) || typeof commit !== 'boolean' ||
      (amount !== undefined && (!record(amount) || !nonnegative(amount.value) || typeof amount.currency !== 'string' || !/^[A-Z]{3}$/.test(amount.currency)))) return refused('invalid_request');
  const identity = await verifyAgent(token, { audience: target.origin, trustedIssuers: [issuer], fetch: transport,
    pinnedRoots, trustOnFirstUse, requirePostQuantum, cutover });
  if (!identity.ok) return identity.reason === 'jwks_unreachable' ? { decision: 'unavailable' } : refused('invalid_token');
  if (!identity.mnd || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(identity.mnd.id)) return refused('missing_mandate');
  const url = `${issuer}/api/public/v1/mandates/${identity.mnd.id}/check`;
  const headers = Object.fromEntries(headersToForward.filter(key => request.headers.has(key)).map(key => [key, request.headers.get(key)]));
  const body = JSON.stringify({ request: { method: request.method, targetUri: request.url, headers }, act,
    ...(amount === undefined ? {} : { amount: { value: amount.value, currency: amount.currency } }), commit });
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await transport(url, { method: 'POST', headers: { 'content-type': 'application/json' },
          body, redirect: 'error', credentials: 'omit', signal: controller.signal });
        if (controller.signal.aborted || !response.ok || response.redirected || (response.url && response.url !== url) || !response.body) throw new Error('unavailable');
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > 65_536)) throw new Error('oversized');
        const reader = response.body.getReader(), chunks = [];
        let size = 0;
        const cancel = () => { void reader.cancel().catch(() => {}); };
        controller.signal.addEventListener('abort', cancel, { once: true });
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (controller.signal.aborted) throw new Error('timeout');
            if (done) break;
            size += value.byteLength;
            if (size > 65_536) throw new Error('oversized');
            chunks.push(value);
          }
        } finally { controller.signal.removeEventListener('abort', cancel); cancel(); reader.releaseLock(); }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        const answer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!validAnswer(answer)) throw new Error('invalid answer');
        return answer;
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, 3000); }),
    ]);
  } catch { return { decision: 'unavailable' }; }
  finally { clearTimeout(timer); }
}
