// One product, no payment: this reserves mandate allowance, never moves money.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
// In a checkout, build:cli supplies the same SDK an installed door imports.
const { verifyAgentRequest, checkMandate, MemorySeenNonce } = await import('passcontrol/verify')
  .catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return import('../dist-cli/sdk/verify.js');
  });

export function createShopHandler({ issuer = process.env.PASSCONTROL_ISSUER,
  origin = process.env.SHOP_ORIGIN, fetch = globalThis.fetch,
  rootThumbprint = process.env.PASSCONTROL_INSTANCE_ROOT_THUMBPRINT } = {}) {
  if (!issuer || !origin || new URL(origin).protocol !== 'https:' || new URL(origin).origin !== origin)
    throw new Error('Set PASSCONTROL_ISSUER and an HTTPS SHOP_ORIGIN');
  const trust = rootThumbprint ? { pinnedRoots: { [issuer]: rootThumbprint } } : { trustOnFirstUse: true };
  const seenNonce = new MemorySeenNonce(), committed = new Map();
  return async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      // Fixed public origin: never trust Host or Forwarded to rebuild a signature.
      const url = new URL(req.url, origin);
      if (url.origin !== origin) return reply(400, { error: 'Wrong origin' });
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Demo notebook — €49.99\nPOST /buy?amount=4999\nNo payment is taken.\n');
      }
      if (req.method !== 'POST' || url.pathname !== '/buy')
        return reply(404, { error: 'Not found' });
      const raw = url.searchParams.get('amount'), amount = Number(raw);
      if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(amount) ||
          url.searchParams.getAll('amount').length !== 1)
        return reply(400, { error: 'Expected integer EUR minor units' });
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) return reply(400, { error: 'Duplicate header' });
        if (typeof value === 'string') headers.set(key, value);
        else if (value !== undefined) return reply(400, { error: 'Invalid header' });
      }
      const request = new Request(url, { method: req.method, headers });
      const proof = JSON.stringify([request.method, request.url,
        ...['signature', 'signature-input', 'signature-agent', 'agent-token', 'passcontrol-act']
          .map(h => headers.get(h))]);
      for (const [key, expires] of committed)
        if (expires <= Date.now() / 1000) committed.delete(key);
      // Only exact successful retries bypass nonce claiming. Still verify and
      // live-check every retry so expiry, revocation and stops take priority.
      const identity = await verifyAgentRequest(request, {
        trustedIssuers: [issuer], fetch, ...trust, ...(committed.has(proof) ? {} : { seenNonce }),
      });
      if (!identity.ok) return reply(403, identity);
      const answer = await checkMandate(request, {
        issuer, fetch, ...trust, act: 'buy', amount: { value: amount, currency: 'EUR' }, commit: true,
      });
      if (answer.decision === 'inside' && committed.size < 1000)
        committed.set(proof, identity.expires);
      return reply(answer.decision === 'inside' ? 200 : 403, answer);
    } catch { return reply(403, { decision: 'unavailable' }); }
  };
}

// Put this HTTP listener behind HTTPS at SHOP_ORIGIN; one process, low volume.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  createServer(createShopHandler()).listen(Number(process.env.PORT ?? 3001), '127.0.0.1');
