import { ed25519 } from '@noble/curves/ed25519';
import { bareGatewayOrigin } from '../config.mjs';
/** Works on subscription credentials too: no visa, model call or provider login.
 * The final signed request is returned for the door; this never contacts targetUri.
 */
export function createDoorSigningPath(options) {
    const issuer = bareGatewayOrigin(options.gateway), transport = options.fetch ?? globalThis.fetch;
    return async (input) => {
        // SDK .js exists in the built npm package; dynamic import keeps source CLI
        // operations independent of generated SDK output until this tool is invoked.
        const { signAgentRequest } = await import('../../sdk/agent-request.js');
        const { verifyAgent } = await import('../../sdk/verify.js');
        const target = new URL(input.targetUri);
        if (target.protocol !== 'https:' || target.username || target.password || target.hash)
            throw new Error('An HTTPS door is required');
        const privateKey = new Uint8Array(Buffer.from(options.passportSecret, 'base64url'));
        const payload = Buffer.from(JSON.stringify({ passport_id: options.passportId, ts: Date.now(), nonce: crypto.randomUUID(), aud: target.origin, purpose: 'agent-token' }));
        const minted = await transport(`${issuer}/api/auth/agent-token`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload: payload.toString('base64url'), signature: Buffer.from(ed25519.sign(payload, privateKey)).toString('base64url') }) });
        if (!minted.ok)
            throw new Error('Door pass unavailable');
        const { token } = await minted.json();
        const identity = await verifyAgent(token, { audience: target.origin, trustedIssuers: [issuer], fetch: transport });
        if (!identity.ok || !identity.mnd || identity.passport !== options.passportId)
            throw new Error('Active public mandate required');
        const intent = { id: identity.mnd.id, act: input.act, ...(input.amount ? { amount: input.amount } : {}), commit: input.commit };
        const request = new Request(input.targetUri, { method: input.method, headers: { 'agent-token': token }, ...(input.body !== undefined ? { body: input.body } : {}) });
        const signing = { issuer, passportId: options.passportId, privateKey };
        const peek = await signAgentRequest(request, { ...signing, mandate: { ...intent, commit: false } });
        const response = await transport(`${issuer}/api/public/v1/mandates/${identity.mnd.id}/check`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: { method: peek.method, targetUri: peek.url, headers: Object.fromEntries(peek.headers) }, act: input.act, amount: input.amount, commit: false }) });
        if (!response.ok)
            throw new Error('Mandate check unavailable');
        const check = await response.json();
        if (check.decision !== 'inside')
            throw new Error(`Mandate ${check.decision ?? 'unavailable'}`);
        const signed = await signAgentRequest(request, { ...signing, mandate: intent });
        return { request: { method: signed.method, targetUri: signed.url, headers: Object.fromEntries(signed.headers), ...(input.body !== undefined ? { body: input.body } : {}) }, check };
    };
}
