import { pqPassport } from "./support/pq-fake-gateway.mjs";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const secret = 'local-file-key';
const { passportId: pqId, passportSecret: pqSecret } = pqPassport();
const osConfig = 'PASSPORT_ID=old-id\nPASSPORT_SECRET=\nPASSPORT_KEY_STORAGE=os\n';
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-key-review-')); dirs.push(dir);
  const global = path.join(dir, 'passcontrol/config');
  const project = path.join(dir, '.passcontrol');
  const profile = path.join(dir, 'passcontrol/profiles/codex');
  const store = path.join(dir, 'fake-store.json');
  const calls = path.join(dir, 'calls.json');
  fs.mkdirSync(path.dirname(global), { recursive: true });
  fs.mkdirSync(path.dirname(profile), { recursive: true });
  fs.writeFileSync(store, JSON.stringify({ 'old-id': 'old-os-key' }));
  fs.writeFileSync(calls, '[]');
  const run = (args: string[], options: { answers?: Record<string, string>, failStore?: boolean, failAgents?: boolean, env?: Record<string, string> } = {}) => {
    // Force the Linux adapter so this seam is portable. No credential helper or
    // listener runs: the real CLI, config merge, adapter and file writers do.
    const preload = `import cp from 'node:child_process'; import rl from 'node:readline/promises';
      import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      Object.defineProperty(process,'platform',{value:'linux'});
      const storePath=${JSON.stringify(store)}, callsPath=${JSON.stringify(calls)};
      cp.spawnSync=(cmd,args,opts={})=>{
        if(cmd!=='secret-tool') throw new Error('unexpected helper '+cmd);
        if(${Boolean(options.failStore)}) return {status:1,stdout:''};
        const data=JSON.parse(fs.readFileSync(storePath,'utf8')), id=args.at(-1);
        if(args[0]==='store') data[id]=opts.input;
        if(args[0]==='clear') delete data[id];
        fs.writeFileSync(storePath,JSON.stringify(data));
        return {status:data[id] || args[0]!=='lookup' ? 0 : 1,stdout:data[id] || ''};
      };
      const answers=${JSON.stringify(options.answers ?? {})};
      rl.createInterface=()=>({question:async(label)=>{
        for(const [key,value] of Object.entries(answers)) if(label.startsWith(key)) return value;
        if(label.includes('Overwrite?')) return 'yes'; return '';
      },close(){}});
      syncBuiltinESMExports(); Object.defineProperty(process.stdin,'isTTY',{value:true});
      process.stdin.setRawMode=(active)=>{
        if(active) queueMicrotask(()=>process.stdin.emit('data',Buffer.from((answers['Passport Secret']??'')+'\\n')));
      };
      globalThis.fetch=async(url,init={})=>{
        const p=new URL(url).pathname;
        const calls=JSON.parse(fs.readFileSync(callsPath,'utf8')); calls.push({p,method:init.method,body:init.body}); fs.writeFileSync(callsPath,JSON.stringify(calls));
        if(p.endsWith('/account')) return Response.json({data:{user_id:'00000000-0000-4000-8000-00000000000a'}});
        if(p.endsWith('/device/start')) return Response.json({device_code:'d'.repeat(43),user_code:'FKDR8T2W',verification_uri:'https://example.test/approve',expires_in:600,interval:0});
        if(p.endsWith('/device/token')) return Response.json({user_id:'owner',api_key:'pc_'+'k'.repeat(43)});
        if(p.endsWith('/agents') && init.method==='POST') return ${options.failAgents ? "Response.json({error:'creation_failed'},{status:500})" : "Response.json({data:{id:'agent-new',name:'test'}})"};
        if(p.endsWith('/agents')) return Response.json({data:[]});
        return Response.json({data:{scope:'read'}});
      };`;
    return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, path.resolve('bin/passcontrol.mjs'), ...args], {
      cwd: dir, encoding: 'utf8', timeout: 20_000,
      env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, NODE_ENV: 'test', NO_COLOR: '1', PASSCONTROL_NO_UPDATE_CHECK: '1', PASSCONTROL_GATEWAY: 'https://example.test', PASSCONTROL_API_KEY: `pc_${'k'.repeat(43)}`, ...options.env },
    });
  };
  return { dir, global, project, profile, store, calls, run };
}

it('agent --write refuses to overwrite an OS-backed passport without force', () => {
  const f = fixture(); fs.writeFileSync(f.global, osConfig);
  const r = f.run(['agent', 'create', 'test', '--write']);
  expect(r.status, r.stderr).toBe(1);
  expect(r.stderr).toMatch(/already holds a passport/);
  expect(fs.readFileSync(f.global, 'utf8')).toBe(osConfig);
});
it('login asks before replacing an OS-backed passport and preserves it on default no', () => {
  const f = fixture(); fs.writeFileSync(f.global, osConfig);
  const r = f.run(['login', '--new', '--no-open']);
  expect(r.status, r.stderr).toBe(0);
  expect(fs.readFileSync(f.global, 'utf8')).toBe(osConfig);
  expect(r.stdout).toMatch(/Left the existing config unchanged/);
});
it.each(['project', 'profile'])('a %s file passport never inherits the global OS marker', (source) => {
  const f = fixture(); fs.writeFileSync(f.global, osConfig);
  fs.writeFileSync(source === 'project' ? f.project : f.profile, `PASSPORT_ID=project-id\nPASSPORT_SECRET=${secret}\n`);
  const r = f.run(['key', 'status', ...(source === 'profile' ? ['--profile', 'codex'] : [])]);
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout + r.stderr).not.toMatch(/fallback/iu);
  expect(r.stdout).toMatch(/tier 0/);
});
it('init blank secret preserves the project file key under an OS-backed global config', () => {
  const f = fixture(); fs.writeFileSync(f.global, osConfig);
  fs.writeFileSync(f.project, `PASSPORT_ID=${pqId}\nPASSPORT_SECRET=${pqSecret}\n`);
  const r = f.run(['init']);
  expect(r.status, r.stderr).toBe(0);
  expect(fs.readFileSync(f.project, 'utf8').includes(`PASSPORT_SECRET=${pqSecret}`)).toBe(true);
});
it('key migrate moves the project file key despite an OS-backed global config', () => {
  const f = fixture(); fs.writeFileSync(f.global, osConfig);
  fs.writeFileSync(f.project, `PASSPORT_ID=project-id\nPASSPORT_SECRET=${secret}\n`);
  const r = f.run(['key', 'migrate', '--to', 'os']);
  expect(r.status, r.stderr).toBe(0);
  expect(fs.readFileSync(f.project, 'utf8')).toContain('PASSPORT_KEY_STORAGE=os');
  expect(JSON.parse(fs.readFileSync(f.store, 'utf8'))['project-id']).toBe(secret);
});
it.each(['PASSCONTROL_KEY_STORAGE=file', 'PASSCONTROL_KEY_STRICT=1'])('repository control %s cannot override operator key policy', (control) => {
  const f = fixture(); fs.writeFileSync(f.project, control + '\n');
  const r = f.run(['agent', 'create', 'test', '--write'], { failStore: control.includes('STRICT') });
  expect(r.status, r.stderr).toBe(0);
  const written = fs.readFileSync(f.global, 'utf8');
  if (control.includes('STORAGE')) expect(written).toContain('PASSPORT_KEY_STORAGE=os');
  else expect(written).toMatch(/^PASSPORT_SECRET=.+$/m);
});
it('shell key policy still wins over repository controls', () => {
  const f = fixture(); fs.writeFileSync(f.project, 'PASSCONTROL_KEY_STORAGE=os\nPASSCONTROL_KEY_STRICT=0\n');
  const r = f.run(['agent', 'create', 'test', '--write'], { env: { PASSCONTROL_KEY_STRICT: '1', PASSCONTROL_KEY_STORAGE: 'file' } });
  expect(r.status).toBe(1); expect(r.stderr).toMatch(/strict/iu); expect(fs.existsSync(f.global)).toBe(false);
});
it('profile fallback warnings go only to stderr for env output', () => {
  const f = fixture(); fs.writeFileSync(f.profile, `PASSPORT_ID=id\nPASSPORT_SECRET=${secret}\nPASSPORT_KEY_STORAGE=os\nSIDECAR_PORT=8791\n`);
  const r = f.run(['env', 'codex', '--port', '8791'], { failStore: true });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).not.toMatch(/fallback/iu); expect(r.stderr).toMatch(/Key storage fallback/);
});
it.each(['init', 'agent', 'codex', 'claude-code'])('OS-default %s writes no file secret and safely reruns', (command) => {
  const f = fixture();
  const args = command === 'init' ? ['init'] : command === 'agent' ? ['agent', 'create', 'test', '--write'] : ['configure', command, '--dedicated', '--write'];
  const options = command === 'init' ? { answers: { 'Passport ID': pqId, 'Passport Secret': pqSecret } } : {};
  const r = f.run(args, options); expect(r.status, r.stderr).toBe(0);
  const target = command === 'init' ? f.project : command === 'agent' ? f.global : path.join(f.dir, 'passcontrol/profiles', command);
  const original = fs.readFileSync(target, 'utf8');
  expect(original).toMatch(/^PASSPORT_SECRET=$/m); expect(original).toContain('PASSPORT_KEY_STORAGE=os');
  const stored = JSON.parse(fs.readFileSync(f.store, 'utf8'));
  const id = /^PASSPORT_ID=(.+)$/m.exec(original)![1]!;
  expect(stored[id]).toBeTruthy(); expect(r.stdout + r.stderr).not.toContain(stored[id]);
  const again = f.run(args);
  expect(again.status, again.stderr).toBe(command === 'agent' ? 1 : 0);
  expect(fs.readFileSync(target, 'utf8')).toBe(original);
  if (['codex', 'claude-code'].includes(command)) expect(JSON.parse(fs.readFileSync(f.calls, 'utf8')).filter((c: any) => c.p.endsWith('/agents') && c.method === 'POST')).toHaveLength(1);
});
it.each(['init', 'agent', 'codex', 'claude-code'])('OS-default %s falls back normally and refuses in strict mode when store fails', (command) => {
  for (const strict of [false, true]) {
    const f = fixture();
    const args = command === 'init' ? ['init'] : command === 'agent' ? ['agent', 'create', 'test', '--write'] : ['configure', command, '--dedicated', '--write'];
    const r = f.run(args, { failStore: true, env: strict ? { PASSCONTROL_KEY_STRICT: '1' } : {}, answers: { 'Passport ID': pqId, 'Passport Secret': pqSecret } });
    expect(r.status, r.stderr).toBe(strict ? 1 : 0);
    const target = command === 'init' ? f.project : command === 'agent' ? f.global : path.join(f.dir, 'passcontrol/profiles', command);
    if (strict) { expect(fs.existsSync(target)).toBe(false); expect(r.stderr).toMatch(/strict/iu); }
    else { expect(fs.readFileSync(target, 'utf8')).toMatch(/^PASSPORT_SECRET=.+$/m); expect(r.stdout + r.stderr).toMatch(/key migrate --to os/); }
  }
});
it('dedicated creation failure removes both its profile and new OS item', () => {
  const f = fixture(); const r = f.run(['configure', 'codex', '--dedicated', '--write'], { failAgents: true });
  expect(r.status).toBe(1); expect(fs.existsSync(f.profile)).toBe(false);
  expect(JSON.parse(fs.readFileSync(f.store, 'utf8'))).toEqual({ 'old-id': 'old-os-key' });
});
it('invalid migration target names os and keychain', () => {
  const f = fixture(); const r = f.run(['key', 'migrate', '--to', 'bogus']);
  expect(r.status).toBe(1); expect(r.stderr).toMatch(/`os`.*`keychain`/);
});
it.each(['global', 'profile'])('strict file-only %s env reports the custody error', (source) => {
  const f = fixture();
  fs.writeFileSync(source === 'global' ? f.global : f.profile, `PASSPORT_ID=id\nPASSPORT_SECRET=${secret}\n${source === 'profile' ? 'SIDECAR_PORT=8791\n' : ''}`);
  const r = f.run(['env', 'codex', ...(source === 'profile' ? ['--port', '8791'] : [])], { env: { PASSCONTROL_KEY_STRICT: '1' } });
  expect(r.status).toBe(1); expect(r.stderr).toMatch(/strict/iu);
  expect(r.stdout).not.toContain('run-passcontrol-login-first');
});
it.each(['PASSCONTROL_KEY_STORAGE=file', 'PASSCONTROL_KEY_STRICT=1'])('named profile control %s cannot override operator key policy', (control) => {
  const f = fixture(); fs.writeFileSync(f.profile, control + '\n');
  const r = f.run(['agent', 'create', 'test', '--write', '--profile', 'codex'], { failStore: control.includes('STRICT') });
  expect(r.status, r.stderr).toBe(0);
  const written = fs.readFileSync(f.global, 'utf8');
  if (control.includes('STORAGE')) expect(written).toContain('PASSPORT_KEY_STORAGE=os');
  else expect(written).toMatch(/^PASSPORT_SECRET=.+$/m);
});
