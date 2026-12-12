import { boundedResponseText, PQ_ANCHOR_PATH } from "../../cli/artifact-jwks.mjs";
import { PQ_RECEIPT_VER, UPGRADE_DOCS } from "../../cli/artifact-policy.mjs";

// Signature verification belongs to the SDK; this layer supplies application policy.
export function createReceiptVerifier({ issuer, fetch: fetchImpl = globalThis.fetch, now = Date.now, verifyReceipt: sdkVerify, pinnedRoots, trustOnFirstUse, requirePostQuantum, cutover }) {
  const origin = new URL(issuer);
  if (origin.protocol !== 'https:' || origin.origin !== issuer) throw new Error('Expected a trusted HTTPS issuer origin');
  const jwksUrl = `${issuer}/.well-known/jwks.json`;
  let cached;
  // Do not pass the SDK's non-expiring jwksCache. Cache the HTTP document instead.
  async function fetchKeys(input, init) {
    if (String(input) === issuer + PQ_ANCHOR_PATH) return fetchImpl(input, init);
    if (String(input) !== jwksUrl) throw new Error('Unexpected JWKS URL');
    if (cached && now() < cached.until && init?.cache !== 'no-cache') {
      return new Response(cached.body, { headers: cached.headers });
    }
    const response = await fetchImpl(jwksUrl, { ...init, redirect: 'error' });
    if (!response.ok) throw new Error('JWKS unavailable');
    const body = await boundedResponseText(response);
    const control = response.headers.get('cache-control') ?? '';
    const maxAge = Number(control.match(/(?:^|,)\s*max-age=(\d+)(?:\s*,|\s*$)/i)?.[1] ?? 0);
    const age = Number(response.headers.get('age') ?? 0);
    const ttl = /no-store|no-cache/i.test(control) ? 0 : Math.max(0, maxAge - (Number.isFinite(age) ? age : maxAge));
    cached = { body, headers: { 'content-type': 'application/json' }, until: now() + ttl * 1000 };
    return new Response(body, { headers: cached.headers });
  }
  async function verify(raw, expected) {
    if (!expected.sub || !expected.agid) throw new Error('Expected agent identity is required');
    // This application requires a named signing key even for historical receipts.
    const { kid } = JSON.parse(Buffer.from(raw.split('.')[0] ?? '', 'base64url').toString('utf8'));
    if (typeof kid !== 'string' || !kid) throw new Error('Invalid receipt key ID');
    const result = await sdkVerify(raw, {
      trustedIssuers: [issuer], fetch: fetchKeys, pinnedRoots, trustOnFirstUse, requirePostQuantum, cutover,
    });
    if (!result.ok) throw new Error(result.reason === 'unsupported_version'
      ? `Unsupported version, upgrade (${UPGRADE_DOCS})` : `Receipt rejected: ${result.reason}`);
    // Application claims are read only after the SDK verifies the signature.
    const c = result.claims;
    if (c.iss !== issuer) throw new Error('Wrong issuer');
    if (c.sub !== expected.sub || c.agid !== expected.agid) throw new Error('Wrong agent');
    const passport = c.ver === 1 && (c.auth === undefined || c.auth?.kind === 'passport_proof_per_request');
    const kind = c.ver === PQ_RECEIPT_VER
      ? (c.auth.kind === 'passport' && c.auth.prf ? 'passport_proof_per_request' : c.auth.kind)
      : passport ? (c.auth?.kind ?? 'passport') : c.ver === 2 && c.auth?.kind === 'direct_key' ? 'direct_key' : null;
    if (!kind || kind !== expected.authKind) throw new Error('Unsupported version or authentication kind');
    if (expected.mission && (c.msn?.id !== expected.mission.id || c.msn?.h !== expected.mission.hash || c.msn?.d !== 'in')) {
      throw new Error('Wrong mission or mission decision');
    }
    if (typeof c.jti !== 'string' || !c.jti || !Number.isSafeInteger(c.iat) || c.iat < 0) throw new Error('Invalid receipt identity');
    return { raw, claims: c };
  }
  return {
    verify,
    async accept(raw, expected, insertOnce) {
      const verified = await verify(raw, expected);
      // In production: atomic UNIQUE(issuer, jti) INSERT in the transaction that
      // stores raw and performs the effect. The callback must not be a read-then-write.
      if (!await insertOnce(JSON.stringify([issuer, verified.claims.jti]), verified)) throw new Error('Duplicate receipt jti');
      return verified;
    },
  };
}
