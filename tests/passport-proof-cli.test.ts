import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { verifyPassportProof } from '@/lib/auth/passport-proof';
const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/passcontrol.mjs',import.meta.url));
const preload = fileURLToPath(new URL('./fixtures/passport-proof-gateway.mjs',import.meta.url));
it.each([
  ['create',['agent','create','proof-fixture']],
  ['rotate',['agent','rotate','fixture-agent','--grace','60']],
  ['profile',['configure','claude-code','--dedicated','--write']],
] as const)('the actual CLI %s sends an account-bound proof signed by its locally generated key',async (_name,args) => {
  const dir = mkdtempSync(join(tmpdir(),'pc-ownership-cli-'));
  const requestFile = join(dir,'request.json');
  try {
    const output = await run(process.execPath,['--import',preload,cli,...args],{cwd:dir,timeout:10_000,env:{
      PATH:process.env.PATH, XDG_CONFIG_HOME:dir, NO_COLOR:'1', NODE_ENV:'test',PASSCONTROL_FORCE_INSTALLED:'1',
      PASSCONTROL_KEY_STORAGE:'file',PASSCONTROL_NO_UPDATE_CHECK:'1',PASSCONTROL_GATEWAY:'http://127.0.0.1:12345',PASSCONTROL_API_KEY:'pc_'+'k'.repeat(43),PC_PROOF_REQUEST_FILE:requestFile,
    }});
    expect(output.stderr).toBe('');
    const {body} = JSON.parse(readFileSync(requestFile,'utf8'));
    expect(verifyPassportProof('00000000-0000-4000-8000-00000000000a',body.passportPubkey,body.passportProof, 'http://127.0.0.1:12345')).toBe(true);
    expect(verifyPassportProof('another-owner',body.passportPubkey,body.passportProof, 'http://127.0.0.1:12345')).toBe(false);
    expect(Object.keys(body)).not.toContain('passportSecret');
    expect(Object.keys(body)).not.toContain('privateKey');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
