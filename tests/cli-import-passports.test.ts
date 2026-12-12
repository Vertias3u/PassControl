import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ed25519 } from '@noble/curves/ed25519';
import { expect, it } from 'vitest';
import { pqPassport } from './support/pq-fake-gateway.mjs';
import { verifyPassportProof } from '@/lib/auth/passport-proof';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/passcontrol.mjs', import.meta.url));
const preload = fileURLToPath(new URL('./fixtures/workspace-import-gateway.mjs', import.meta.url));
const userId = '00000000-0000-4000-8000-00000000000a';
const credentials = [1, 2, 3].map((n) => pqPassport(new Uint8Array(48).fill(n)));
const secrets = credentials.map(({ passportSecret }, i) => i === 2 ? 'pc_slh1_' + passportSecret : passportSecret);
const entries = credentials.map(({ passportId }, i) => ({
  name: ['held', 'missing', 'refused'][i], id: `00000000-0000-4000-8000-00000000000${i + 1}`,
  passport_pubkey: passportId,
  ...(i === 2 ? { refused: 'passport_key_in_use' } : {}),
}));
const held = entries[0]!;
const refused = entries[2]!;

const { passportId: foreignKey, passportSecret: foreignSecret } = pqPassport(new Uint8Array(48).fill(4));
type FixtureOptions = { dryRun?: boolean; olderServer?: boolean; accountRefused?: boolean; corruptKey?: boolean; fileKey?: boolean;
  nothingToCreate?: boolean; accountNoUser?: boolean; hostile?: unknown[]; noteOnlyFile?: boolean; hostileNames?: boolean; linksOnly?: boolean; hostileCount?: boolean; retired?: boolean };

async function importFixture(options: FixtureOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pc-import-passports-'));
  const fixtureFile = join(dir, 'key-store.json');
  const requestsFile = join(dir, 'requests.jsonl');
  const snapshot = join(dir, 'snapshot.json');
  const retiredSeed = new Uint8Array(32).fill(20);
  const retiredId = Buffer.from(ed25519.getPublicKey(retiredSeed)).toString('base64url');
  const snapshotEntries = options.retired
    ? [...entries, { name: 'retired', id: '00000000-0000-4000-8000-000000000098', passport_pubkey: retiredId }]
    : entries;
  writeFileSync(fixtureFile, JSON.stringify({ userId, entries: snapshotEntries, keys: options.fileKey ? {} : {
    [held.passport_pubkey]: options.corruptKey ? secrets[2] : secrets[0],
    [refused.passport_pubkey]: secrets[2],
    [foreignKey]: foreignSecret,
  }, ...options }), { mode: 0o600 });
  writeFileSync(snapshot, JSON.stringify({ format: 'passcontrol-export', version: 1, workspace: {
    agents: snapshotEntries.map(({ name, passport_pubkey }) => options.noteOnlyFile
      ? { name, passport_pubkey: null, restored_passport_pubkey: passport_pubkey }
      : { name, passport_pubkey, ...(options.linksOnly ? { delegation_revocations: [{ jti: 'jti_0123456789abcdef', revoked_at: '2026-11-01T00:00:00.000Z' }] } : {}) }),
  } }));
  try {
    const output = await run(process.execPath, ['--import', preload, cli, 'import', snapshot, ...(options.dryRun ? [] : ['--confirm', 'IMPORT'])], {
      cwd: dir, timeout: 15_000, env: {
        PATH: process.env.PATH, XDG_CONFIG_HOME: dir, NO_COLOR: '1', NODE_ENV: 'test', PASSCONTROL_FORCE_INSTALLED: '1',
        PASSCONTROL_NO_UPDATE_CHECK: '1', PASSCONTROL_GATEWAY: 'http://127.0.0.1:12345', PASSCONTROL_API_KEY: 'pc_' + 'k'.repeat(43),
        PC_IMPORT_FIXTURE: fixtureFile, PC_IMPORT_REQUESTS: requestsFile,
        ...(options.fileKey ? { PASSPORT_ID: held.passport_pubkey, PASSPORT_SECRET: secrets[0] } : {}),
      },
    });
    const wire = readFileSync(requestsFile, 'utf8');
    const requests = wire.trim().split('\n').map((line) => JSON.parse(line));
    const text = output.stdout + output.stderr;
    for (const secret of [...secrets, foreignSecret]) {
      expect(wire).not.toContain(secret);
      expect(text).not.toContain(secret);
    }
    expect(output.stderr).toBe('');
    return { requests, text };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it('re-attaches held keys with verifiable account-bound proofs and reports missing and refused keys', async () => {
  const { requests, text } = await importFixture();
  const attachments = requests.filter((r) => r.path?.endsWith('/passport'));
  expect(attachments.map((r) => r.path)).toEqual([held, refused].map((e) => `/api/control/v1/agents/${e.id}/passport`));
  for (const { body } of attachments) {
    expect(Object.keys(body).sort()).toEqual(['passportProof', 'passportPubkey']);
    expect(verifyPassportProof(userId, body.passportPubkey, body.passportProof, 'http://127.0.0.1:12345')).toBe(true);
    expect(verifyPassportProof('other-owner', body.passportPubkey, body.passportProof, 'http://127.0.0.1:12345')).toBe(false);
  }
  expect(requests.filter((r) => r.storeRead).map((r) => r.storeRead)).toEqual(entries.map((e) => e.passport_pubkey));
  expect(requests.filter((r) => r.path === '/api/control/v1/account')).toHaveLength(1);
  expect(text.match(/Re-attached 1 of 3 passport\(s\)\./g)).toHaveLength(1);
  expect(text).toContain('missing — restored without a passport (private key unavailable on this machine)');
  expect(text).toContain('refused — restored without a passport (passport_key_in_use)');
  for (const entry of entries.slice(1)) expect(text).toContain(`/dashboard/agents/${entry.id}`);
  expect(text).not.toContain('Never print raw server diagnostics');
});

it('a preview warns without reading keys, requesting an account or attaching', async () => {
  const { requests, text } = await importFixture({ dryRun: true });
  expect(requests).toHaveLength(1);
  expect(requests[0].path).toBe('/api/control/v1/workspace/import?dry_run=true');
  expect(text).toContain('Restored agents will need their passport re-attached');
  expect(text).not.toContain('Re-attached');
});

it('an older server keeps its output and never looks up private keys', async () => {
  const { requests, text } = await importFixture({ olderServer: true });
  expect(requests).toHaveLength(2);
  expect(text).not.toMatch(/re-attached|restored without a passport/i);
});

it('continues reporting after an unavailable account rather than hiding a completed restore', async () => {
  const { requests, text } = await importFixture({ accountRefused: true });
  expect(requests.filter((r) => r.path?.endsWith('/passport'))).toHaveLength(0);
  expect(text).toContain('Re-attached 0 of 3 passport(s).');
  expect(text).toContain('held — restored without a passport (account_unavailable)');
  expect(text).toContain('missing — restored without a passport (private key unavailable on this machine)');
});

it('does not send a proof from a key stored under the wrong passport id', async () => {
  const { requests, text } = await importFixture({ corruptKey: true });
  expect(requests.filter((r) => r.path?.endsWith('/passport')).map((r) => r.body.passportPubkey)).toEqual([refused.passport_pubkey]);
  expect(text).toContain('held — restored without a passport (local_key_invalid)');
});

it('can use the matching tier 0 passport already configured on this machine', async () => {
  const { requests, text } = await importFixture({ fileKey: true });
  const attachments = requests.filter((r) => r.path?.endsWith('/passport'));
  expect(attachments).toHaveLength(1);
  expect(verifyPassportProof(userId, attachments[0].body.passportPubkey, attachments[0].body.passportProof, 'http://127.0.0.1:12345')).toBe(true);
  expect(text).toContain('Re-attached 1 of 3 passport(s).');
});

// Round 4 (Gemini 5): after 0107, export + import is how a converted agent gets its passport
// back, and every agent in that file is already held, so "nothing to create" must not end it.
it('re-attaches when every agent is already held and only the passports are missing', async () => {
  const { requests, text } = await importFixture({ nothingToCreate: true });
  expect(requests.filter((r) => r.path === '/api/control/v1/workspace/import')).toHaveLength(1);
  expect(requests.filter((r) => r.path?.endsWith('/passport'))).toHaveLength(2);
  expect(text).toContain('Re-attached 1 of 3 passport(s).');
});

it('a preview with only passports to re-attach says how to do it', async () => {
  const { requests, text } = await importFixture({ nothingToCreate: true, dryRun: true });
  expect(requests).toHaveLength(1);
  expect(text).toContain('3 passport(s) can be re-attached');
  expect(text).toContain('--confirm IMPORT');
});

// Round 4 (Gemini 1, 7): the server's list is not trusted. The CLI signs only for keys in the
// file the operator chose, only for an agent id that is a UUID, only for a UUID account.
it('signs only for keys in the imported file, and survives a hostile list', async () => {
  const { requests, text } = await importFixture({ hostile: [
    { name: 'foreign', id: '00000000-0000-4000-8000-0000000000ff', passport_pubkey: foreignKey },
    { name: 'escape\u001b[2Jname', id: '..', passport_pubkey: held.passport_pubkey },
    null, 7, { name: 'no-key', id: '00000000-0000-4000-8000-0000000000fe' },
  ] });
  expect(requests.some((r) => r.storeRead === foreignKey)).toBe(false);
  const attachments = requests.filter((r) => r.path?.endsWith('/passport'));
  expect(attachments.map((r) => r.path)).toEqual([held, refused].map((e) => `/api/control/v1/agents/${e.id}/passport`));
  expect(text).not.toContain('\u001b');
  expect(text).toContain('foreign — restored without a passport (not_in_file)');
});

it('sends no proof when the account answer carries no user id', async () => {
  const { requests, text } = await importFixture({ accountNoUser: true });
  expect(requests.filter((r) => r.path?.endsWith('/passport'))).toHaveLength(0);
  expect(text).toContain('held — restored without a passport (account_unreadable)');
});

// Round 4b (Codex): an export taken after 0107 carries a restored agent's key only as its
// note, and that is exactly the file that needs re-attaching.
it('re-attaches from an export whose agents carry their key only as a note', async () => {
  const { requests, text } = await importFixture({ nothingToCreate: true, noteOnlyFile: true });
  expect(requests.filter((r) => r.path?.endsWith('/passport')).map((r) => r.path)).toEqual([held, refused].map((e) => `/api/control/v1/agents/${e.id}/passport`));
  expect(text).not.toContain('not_in_file');
});

// Round 4b: every server-supplied string the report prints is made safe for a terminal.
it('prints skipped and rejected names without terminal control characters', async () => {
  const { text } = await importFixture({ hostileNames: true });
  expect(text).not.toContain('\u001b');
  expect(text).toContain('bad[2Jname');
});

// Round 4c (Codex): agents already back with their passport can still be missing links the
// file carries; "nothing to create or re-attach" must not skip the apply that restores them.
it('applies a confirmed import whose only work is restoring revoked links', async () => {
  const { requests } = await importFixture({ linksOnly: true });
  expect(requests.filter((r) => r.path === '/api/control/v1/workspace/import')).toHaveLength(1);
});

it('prints a non-numeric create count from the server without control characters', async () => {
  const { text } = await importFixture({ hostileCount: true, dryRun: true });
  expect(text).not.toContain('\u001b');
});

it('reports a retired Ed25519 passport without looking up its key', async () => {
  const { requests, text } = await importFixture({ retired: true });
  expect(requests.filter((r) => r.storeRead)).toHaveLength(3);
  expect(text).toMatch(/retired — Ed25519 passports are retired.*passcontrol login/i);
});
