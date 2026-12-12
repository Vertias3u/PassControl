import { describe, expect, it, vi } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
const U = '00000000-0000-4000-8000-00000000000a';
const ID = '11111111-1111-4111-8111-111111111111';
const m = vi.hoisted(() => ({ db: { from: vi.fn(() => { throw new Error('proof must precede storage'); }), rpc: vi.fn(() => { throw new Error('proof must precede RPC'); }) } }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/supabase/server', () => ({ userClient: async () => ({auth:{ getUser: async () => ({data:{user:{id:'00000000-0000-4000-8000-00000000000a'}}}) }}) }));
vi.mock('@/lib/supabase', () => ({ serviceClient: () => m.db }));
vi.mock('@/lib/profile/manage', () => ({ ensureProfileRow: async () => {} }));
vi.mock('@/lib/mfa', () => ({ mfaAuthorizedUser: async () => ({ok:true,user:{id:'00000000-0000-4000-8000-00000000000a'}}) }));
vi.mock('@/lib/control/auth', () => ({ authenticateApiKey: async () => ({ok:true,userId:'00000000-0000-4000-8000-00000000000a',scope:'write',keyId:'k'}) }));
vi.mock('@/lib/ratelimit', () => ({ rateLimit: async () => ({success:true}) }));
vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));
import { createAgent, attachAgentPassport, completeKeyImport } from '@/app/dashboard/actions';
import { rotateAgentPassport } from '@/app/dashboard/agents/[id]/passport-actions';
import { POST as createRoute } from '@/app/api/control/v1/agents/route';
import { POST as rotateRoute } from '@/app/api/control/v1/agents/[id]/rotate/route';
import { createAgent as createFleet, rotatePassport, attachAgentPassport as attachFleet } from '@/lib/fleet';
const key = Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(1))).toString('base64url');
const input = { name:'proof',passportPubkey:key,scopes:[],budget_tokens:null,budget_cents:null };
const req = (body: unknown) => new Request('https://test.invalid/api/control/v1/agents',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer pc_test'},body:JSON.stringify(body)});
for (const [label,p,code] of [['missing',undefined,'passport_proof_required'],['invalid','a'.repeat(86),'passport_proof_invalid']] as const) {
  describe(`${label} proof`, () => {
    it('create control route returns 422 and the stable code', async () => {
      const r = await createRoute(req({...input,passportProof:p})); expect(r.status).toBe(422); expect(await r.json()).toMatchObject({error:{code}});
    });
    it('rotate control route returns 422 and the stable code', async () => {
      const r = await rotateRoute(req({...input,passportProof:p}),{params:Promise.resolve({id:ID})}); expect(r.status).toBe(422); expect(await r.json()).toMatchObject({error:{code}});
    });
    it('create dashboard action refuses before storage', async () => expect(await createAgent({...input,passportProof:p} as any)).toMatchObject({ok:false,error:code}));
    it('rotate dashboard action refuses before storage', async () => expect(await (rotateAgentPassport as any)(ID,key,0,p)).toMatchObject({error:code}));
    it('attach dashboard action refuses before RPC', async () => expect(await (attachAgentPassport as any)(ID,key,p)).toMatchObject({ok:false,error:code}));
    it('key import onramp refuses before spending its handoff', async () => expect(await completeKeyImport({handoff:'unused',provider:'anthropic',label:'key',name:'proof',passportPubkey:key,passportProof:p,models:['*']} as any)).toMatchObject({ok:false,error:code}));
    it('all fleet claiming helpers return 422 before storage', async () => {
      expect(await createFleet(m.db as any,U,{...input,passportProof:p})).toMatchObject({ok:false,status:422,code});
      expect(await (rotatePassport as any)(m.db,U,ID,key,0,null,p)).toMatchObject({ok:false,status:422,code});
      expect(await (attachFleet as any)(m.db,U,ID,key,p)).toMatchObject({ok:false,status:422,code});
    });
  });
}

// Codex review of the gateway binding (2026-11-24): the audience was only tested at the
// helper, so a route that read it from the request would have passed. Every claiming route
// and action here runs the real check; a proof made for another gateway, sent with every
// field and header a caller could use to name that gateway, never reaches storage.
import { signPassportProofMessage } from '../cli/ed25519-signing.mjs';
describe('a proof made for another gateway', () => {
  const FOREIGN = 'https://foreign.example';
  const foreign = Buffer.from(signPassportProofMessage(U, key, FOREIGN, new Uint8Array(32).fill(1))).toString("base64url");
  const spoofed = { ...input, passportProof: foreign, audience: FOREIGN, passportAudience: FOREIGN, gateway: FOREIGN, origin: FOREIGN };
  const hostile = (body: unknown) => new Request(`${FOREIGN}/api/control/v1/agents`, { method: 'POST', body: JSON.stringify(body), headers: {
    'content-type': 'application/json', authorization: 'Bearer pc_test', host: 'foreign.example', origin: FOREIGN,
    'x-forwarded-host': 'foreign.example', 'x-forwarded-proto': 'https',
  } });
  it('is refused by the create and rotate control routes', async () => {
    for (const r of [await createRoute(hostile(spoofed)), await rotateRoute(hostile(spoofed), { params: Promise.resolve({ id: ID }) })]) {
      expect(r.status).toBe(422); expect(await r.json()).toMatchObject({ error: { code: 'passport_proof_invalid' } });
    }
  });
  it('is refused by the dashboard actions and fleet helpers', async () => {
    expect(await createAgent(spoofed as any)).toMatchObject({ ok: false, error: 'passport_proof_invalid' });
    expect(await (attachAgentPassport as any)(ID, key, foreign)).toMatchObject({ ok: false, error: 'passport_proof_invalid' });
    expect(await (attachFleet as any)(m.db, U, ID, key, foreign)).toMatchObject({ ok: false, status: 422, code: 'passport_proof_invalid' });
  });
});
