// Real CLI process, fake API and OS credential helper; no network or real Keychain.
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const fixture = JSON.parse(readFileSync(process.env.PC_IMPORT_FIXTURE, 'utf8'));
const record = (entry) => appendFileSync(process.env.PC_IMPORT_REQUESTS, `${JSON.stringify(entry)}\n`);
childProcess.spawnSync = (command, args, options) => {
  let id;
  if (command === 'security' && args[0] === 'find-generic-password') id = args[args.indexOf('-a') + 1];
  else if (command === 'secret-tool' && args[0] === 'lookup') id = args[args.indexOf('passport-id') + 1];
  else if (command === 'powershell.exe' || command === 'pwsh') {
    id = Object.keys(fixture.keys).find((key) => options.env.PASSCONTROL_DPAPI_BLOB.endsWith(`${createHash('sha256').update(key).digest('hex')}.dpapi`));
  } else throw new Error('Unexpected subprocess in import fixture');
  record({ storeRead: id ?? null });
  return { status: fixture.keys[id] ? 0 : 1, stdout: fixture.keys[id] ?? '', stderr: '' };
};
syncBuiltinESMExports();

globalThis.fetch = async (url, init = {}) => {
  const target = new URL(url);
  const body = init.body ? JSON.parse(init.body) : undefined;
  record({ method: init.method, path: target.pathname + target.search, body });
  if (target.pathname === '/api/control/v1/account') {
    return fixture.accountRefused
      ? Response.json({ error: { code: 'account_unavailable' } }, { status: 503 })
      : Response.json({ data: fixture.accountNoUser ? {} : { user_id: fixture.userId } });
  }
  if (target.pathname === '/api/control/v1/workspace/import') {
    const preview = target.searchParams.get('dry_run') === 'true';
    if (fixture.nothingToCreate) {
      // Every agent already held as a note: only re-attach is left (export + import after 0107).
      return Response.json({ data: {
        complete: true, agents: { create: 0, created: [], skipped: fixture.entries.map((e) => e.name), rejected: [] },
        ownership: 'absent', not_restored: [], passports_to_reattach: fixture.entries,
      } });
    }
    if (fixture.linksOnly || fixture.hostileCount) {
      // Every agent already back with its passport; only the file's links may be missing.
      return Response.json({ data: {
        complete: true, agents: { create: fixture.hostileCount ? '\u001b[2J' : 0, created: [], skipped: fixture.entries.map((e) => e.name), rejected: [] },
        ownership: 'absent', not_restored: [], passports_to_reattach: [],
      } });
    }
    if (fixture.hostileNames) {
      return Response.json({ data: {
        complete: false, agents: { create: 1, created: [], skipped: ['bad\u001b[2Jname'], rejected: [{ name: 'rej\u001b[2Jx', reason: 'write\u001b[2Jfailed' }] },
        ownership: 'absent', not_restored: [], passports_to_reattach: [],
      } });
    }
    return Response.json({ data: {
      complete: true, agents: { create: fixture.entries.length, created: preview ? [] : fixture.entries.map((e) => e.name), skipped: [], rejected: [] },
      ownership: 'absent', not_restored: [],
      ...(!fixture.olderServer ? { passports_to_reattach: preview ? [] : [...fixture.entries, ...(fixture.hostile ?? [])] } : {}),
    } });
  }
  const entry = fixture.entries.find((entry) => target.pathname === `/api/control/v1/agents/${entry.id}/passport`);
  if (entry && init.method === 'POST') {
    return entry.refused
      ? Response.json({ error: { code: entry.refused, message: 'Never print raw server diagnostics' } }, { status: 409 })
      : Response.json({ data: { id: entry.id, passport_pubkey: body.passportPubkey } });
  }
  throw new Error('Unexpected request in import fixture');
};
