// Same passport path for API-key and subscription agents; no model call or payment.
import { pathToFileURL } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519';
import { config, requirePassport } from './_config.mjs';
// Installed SDK, or the same compiled package from build:cli in this checkout.
const { signAgentRequest } = await import('passcontrol/sdk')
  .catch(error => { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; return import('../dist-cli/sdk/index.js'); });
const { verifyAgent } = await import('passcontrol/verify')
  .catch(error => { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; return import('../dist-cli/sdk/verify.js'); });

export async function runShopAgent({ origin = process.env.SHOP_ORIGIN, fetch = globalThis.fetch, log = console.log } = {}) {
  const issuer = process.env.PASSCONTROL_ISSUER ?? config.gateway;
  if (!origin || new URL(origin).origin !== origin || new URL(origin).protocol !== 'https:' ||
      !issuer || new URL(issuer).origin !== issuer || new URL(issuer).protocol !== 'https:')
    throw new Error('Set HTTPS SHOP_ORIGIN and PASSCONTROL_ISSUER');
  const { passportId, passportSecret } = requirePassport();
  const privateKey = new Uint8Array(Buffer.from(passportSecret, 'base64url'));
  const payload = Buffer.from(JSON.stringify({ passport_id: passportId, ts: Date.now(), nonce: crypto.randomUUID(), aud: origin, purpose: 'agent-token' }));
  const minted = await fetch(`${issuer}/api/auth/agent-token`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payload: payload.toString('base64url'), signature: Buffer.from(ed25519.sign(payload, privateKey)).toString('base64url') }) });
  if (!minted.ok) throw new Error('Door pass unavailable');
  const { token } = await minted.json();
  const identity = await verifyAgent(token, { audience: origin, trustedIssuers: [issuer], fetch });
  if (!identity.ok || !identity.mnd || identity.passport !== passportId) throw new Error('Active public mandate required');
  for (const value of [4999, 2000]) {
    const request = await signAgentRequest(new Request(`${origin}/buy?amount=${value}`, { method: 'POST', headers: { 'agent-token': token } }),
      { passportId, privateKey, issuer, mandate: { id: identity.mnd.id, act: 'buy', amount: { value, currency: 'EUR' }, commit: true } });
    const response = await fetch(request, { redirect: 'error' });
    log(`€${(value / 100).toFixed(2)}`, response.status, await response.json());
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  runShopAgent().catch(error => { console.error(error.message); process.exitCode = 1; });
