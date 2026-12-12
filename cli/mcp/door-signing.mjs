import { createPassManager } from '../pass-manager.mjs';
import { createFilePassStore } from '../pass-store.mjs';
import { bareGatewayOrigin } from '../config.mjs';
/** Works on subscription credentials too: no visa, model call or provider login.
 * The final signed request is returned for the door; this never contacts targetUri.
 */
export function createDoorSigningPath(options) {
    const issuer = bareGatewayOrigin(options.gateway), transport = options.fetch ?? globalThis.fetch;
    let manager;
    return async (input) => {
        const target = new URL(input.targetUri);
        if (target.protocol !== 'https:' || target.username || target.password || target.hash)
            throw new Error('An HTTPS door is required');
        manager ??= createPassManager({
            origin: issuer, passportId: options.passportId, passportSecret: options.passportSecret,
            fetch: transport, now: () => Date.now(), store: options.passStore ?? createFilePassStore(),
        });
        return manager.withPass(pass => signDoorRequest(input, target, pass));
    };

    async function signDoorRequest(input, target, pass) {
        // SDK .js exists in the built npm package; dynamic import keeps source CLI
        // operations independent of generated SDK output until this tool is invoked.
        const { createAgentTokenProof, signAgentRequest } = await import('../../sdk/agent-request.js');
        const { verifyAgent } = await import('../../sdk/verify.js');
        const minted = await transport(`${issuer}/api/auth/agent-token`, {
            method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(createAgentTokenProof({ passportId: options.passportId, pass, audience: target.origin })),
        });
        if (!minted.ok) {
            const code = (await minted.json().catch(() => null))?.error;
            throw Object.assign(new Error('Door pass unavailable'), { status: minted.status, code });
        }
        const { token } = await minted.json();
        const identity = await verifyAgent(token, {
            audience: target.origin, trustedIssuers: [issuer], fetch: transport,
            ...(options.rootThumbprint ? { pinnedRoots: { [issuer]: options.rootThumbprint } } : { trustOnFirstUse: true }),
        });
        if (!identity.ok || !identity.mnd || identity.passport !== options.passportId)
            throw new Error('Active public mandate required');
        const intent = { id: identity.mnd.id, act: input.act, ...(input.amount ? { amount: input.amount } : {}), commit: input.commit };
        const request = new Request(input.targetUri, { method: input.method, headers: { 'agent-token': token }, ...(input.body !== undefined ? { body: input.body } : {}) });
        const signing = { issuer, passportId: options.passportId, pass };
        const peek = await signAgentRequest(request, { ...signing, mandate: { ...intent, commit: false } });
        const response = await transport(`${issuer}/api/public/v1/mandates/${identity.mnd.id}/check`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: { method: peek.method, targetUri: peek.url, headers: Object.fromEntries(peek.headers) }, act: input.act, amount: input.amount, commit: false }) });
        if (!response.ok)
            throw new Error('Mandate check unavailable');
        const check = await response.json();
        if (check.decision !== 'inside')
            throw new Error(`Mandate ${check.decision ?? 'unavailable'}`);
        const signed = await signAgentRequest(request, { ...signing, mandate: intent });
        return { request: { method: signed.method, targetUri: signed.url, headers: Object.fromEntries(signed.headers), ...(input.body !== undefined ? { body: input.body } : {}) }, check };
    }
}
