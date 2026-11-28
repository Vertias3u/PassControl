// Test-only preload: a real CLI process, without a loopback listener or network.
import { createPublicKey, verify } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const userId = '00000000-0000-4000-8000-00000000000a';
globalThis.fetch = async (url, init = {}) => {
  const path = new URL(url).pathname;
  if (path === '/api/control/v1/account' && init.method === 'GET') return Response.json({data:{user_id:userId}});
  if (init.method === 'POST' && (path === '/api/control/v1/agents' || path.endsWith('/rotate'))) {
    const body = JSON.parse(init.body);
    const key = createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),Buffer.from(body.passportPubkey,'base64url')]),format:'der',type:'spki'});
    // Bound to the gateway the CLI actually called (v2, owner 2026-11-24).
    const message = Buffer.from(`passcontrol:passport-proof:v2\n${new URL(url).origin}\n${userId}\n${body.passportPubkey}`);
    if (typeof body.passportProof !== 'string' || !verify(null,message,key,Buffer.from(body.passportProof,'base64url'))) throw new Error('CLI ownership proof does not verify');
    writeFileSync(process.env.PC_PROOF_REQUEST_FILE,JSON.stringify({path,body}));
    return Response.json({data:{id:'fixture-agent',name:body.name,previous_valid_until:'2026-12-01T00:00:00.000Z'}});
  }
  throw new Error(`Network forbidden; unexpected CLI request: ${init.method} ${path}`);
};
