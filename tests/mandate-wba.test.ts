import { it, expect } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { signAgentRequest, verifyAgentRequest, MemorySeenNonce, MANDATE_REQUEST_TAG } from '@/sdk/agent-request';
const privateKey = new Uint8Array(32).fill(19), passportId = Buffer.from(ed25519.getPublicKey(privateKey)).toString('base64url'), issuer = 'https://issuer.example';
const kid = Buffer.from(sha256(new TextEncoder().encode(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: passportId })))).toString('base64url');
const fetcher: typeof fetch = async () => Response.json({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: passportId, kid }] }, { headers: { 'content-type': 'application/http-message-signatures-directory+json' } });
const options = { trustedIssuers: [issuer], fetch: fetcher };
const token = (mnd: boolean) => `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(mnd ? { mnd: { id: 'm', hash: 'h' } } : {})).toString('base64url')}.fake`;
async function signed(mnd = true) { return signAgentRequest(new Request('https://shop.example/buy', { method: 'POST', headers: { 'agent-token': token(mnd) }, body: 'x' }), { passportId, privateKey, issuer }); }
it('covers the door pass, adds a random nonce and mandate tag, and checks them', async () => {
    const r = await signed();
    expect(r.headers.get('signature-input')).toContain('"agent-token"');
    expect(r.headers.get('signature-input')).toMatch(/;nonce="[A-Za-z0-9_-]{22,128}"/);
    expect(r.headers.get('signature-input')).toContain(`tag="${MANDATE_REQUEST_TAG}"`);
    expect(await verifyAgentRequest(r, options)).toMatchObject({ ok: true });
    const plain = await signed(false);
    expect(plain.headers.get('signature-input')).toContain('tag="web-bot-auth"');
});
it('refuses a missing or malformed nonce and an uncovered Agent-Token', async () => {
    for (const transform of [(s: string) => s.replace(/;nonce="[^"]+"/, ''), (s: string) => s.replace(/;nonce="[^"]+"/, ';nonce="!"'), (s: string) => s.replace(' "agent-token"', '')]) {
        const r = await signed();
        r.headers.set('signature-input', transform(r.headers.get('signature-input')!));
        expect(await verifyAgentRequest(r, options)).toMatchObject({ ok: false });
    }
});
it('optional atomic nonce store refuses replay after successful verification', async () => {
    const seenNonce = new MemorySeenNonce();
    const r = await signed();
    expect(await verifyAgentRequest(r, { ...options, seenNonce })).toMatchObject({ ok: true });
    expect(await verifyAgentRequest(r, { ...options, seenNonce })).toEqual({ ok: false, reason: 'replay' });
});
it('tampering with the covered token fails; other tags fail', async () => {
    const r = await signed();
    r.headers.set('agent-token', token(false));
    expect(await verifyAgentRequest(r, options)).toMatchObject({ ok: false });
    const p = await signed();
    p.headers.set('signature-input', p.headers.get('signature-input')!.replace(MANDATE_REQUEST_TAG, 'other'));
    expect(await verifyAgentRequest(p, options)).toMatchObject({ ok: false });
});
