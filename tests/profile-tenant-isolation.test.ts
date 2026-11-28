import type { SupabaseClient, User } from '@supabase/supabase-js';
import { expect, it, vi } from 'vitest';
import { clearAvatar, ensureProfileRow, readProfile, setAvatar, setHandle, setProfilePublic, updateProfile } from '@/lib/profile/manage';
import { predicateDatabase } from './support/predicate-database';

function profile(id: string) {
  return { id, email: `${id}@example.test`, username: `owner-${id}`, display_name: `Owner ${id}`,
    bio: `bio-${id}`, website_url: null, company: null, timezone: 'UTC', profile_public: true,
    avatar_path: `${id}/avatar`, avatar_key: `key-${id}`, handle_locked_at: null, created_at: '2026-01-01' };
}

const operations = [
  { name: 'readProfile', run: (db: SupabaseClient, user: string) => readProfile(db, user),
    expected: (user: string) => ({ username: `owner-${user}` }) },
  { name: 'updateProfile', run: (db: SupabaseClient, user: string) => updateProfile(db, user,
    { display_name: 'Changed', id: 'foreign', user_id: 'foreign', email: 'foreign@example.test' }),
    expected: () => ({ display_name: 'Changed' }) },
  { name: 'setAvatar', run: (db: SupabaseClient, user: string) => setAvatar(db, user, `${user}/new-avatar`, 'new-key'),
    expected: (user: string) => ({ avatar_path: `${user}/new-avatar`, avatar_key: 'new-key' }) },
  { name: 'clearAvatar', run: (db: SupabaseClient, user: string) => clearAvatar(db, user),
    expected: () => ({ avatar_path: null, avatar_key: null }) },
  { name: 'setProfilePublic(true)', run: (db: SupabaseClient, user: string) => setProfilePublic(db, user, true),
    expected: () => ({ profile_public: true, handle_locked_at: expect.any(String) }) },
  { name: 'setProfilePublic(false)', run: (db: SupabaseClient, user: string) => setProfilePublic(db, user, false),
    expected: () => ({ profile_public: false, avatar_key: expect.any(String) }) },
  { name: 'setHandle', run: (db: SupabaseClient, user: string) => setHandle(db, user, 'newowner'),
    expected: () => ({ username: 'newowner' }) },
];

it.each(operations)('$name: every profile read and mutation affects only the supplied authenticated profile', async operation => {
  for (const user of ['a', 'b']) {
    const foreign = user === 'a' ? 'b' : 'a';
    // Put the foreign row first so an unfiltered first-row stub cannot pass.
    const rows = [profile(foreign), profile(user)];
    const beforeForeign = structuredClone(rows[0]);
    const { from, queries } = predicateDatabase({ users: rows });
    const rpc = vi.fn(async (name: string, args: { p_user_id: string; p_new_username: string }) => {
      expect(name).toBe('change_handle');
      const target = rows.find(row => row.id === args.p_user_id);
      if (!target) return { data: [{ status: 'no_profile' }], error: null };
      target.username = args.p_new_username;
      return { data: [{ status: 'ok' }], error: null };
    });
    const admin = { from, rpc } as unknown as SupabaseClient;
    const result = await operation.run(admin, user);
    expect(result).toMatchObject({ ok: true, data: operation.expected(user) });
    expect(rows.find(row => row.id === foreign)).toEqual(beforeForeign);
    expect(rows.find(row => row.id === user)).toMatchObject({ id: user, email: `${user}@example.test` });
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) expect(query.predicates, operation.name).toEqual([['id', user]]);
    if (operation.name === 'setHandle') expect(rpc).toHaveBeenCalledExactlyOnceWith('change_handle', { p_user_id: user, p_new_username: 'newowner' });
    else expect(rpc).not.toHaveBeenCalled();
    if (operation.name === 'setProfilePublic(false)') expect(rows.find(row => row.id === user)?.avatar_key).not.toBe(`key-${user}`);
  }
});

it.each(operations)('$name: a missing authenticated profile cannot read or mutate a populated foreign profile', async operation => {
  const rows = [profile('b')], before = structuredClone(rows);
  const { from, queries } = predicateDatabase({ users: rows });
  const rpc = vi.fn(async () => ({ data: [{ status: 'no_profile' }], error: null }));
  const result = await operation.run({ from, rpc } as unknown as SupabaseClient, 'absent');
  expect(result).toEqual(operation.name === 'readProfile'
    ? { ok: true, data: null } : { ok: false, status: 409, code: 'no_profile' });
  expect(rows).toEqual(before);
  for (const query of queries) expect(query.predicates).toEqual([['id', 'absent']]);
  if (operation.name === 'setHandle') expect(rpc).toHaveBeenCalledExactlyOnceWith('change_handle', { p_user_id: 'absent', p_new_username: 'newowner' });
});

it.each(['existing', 'new'])('ensureProfileRow: %s authenticated profile is upserted without changing another tenant', async state => {
  const rows = [profile('b'), ...(state === 'existing' ? [profile('a')] : [])];
  const beforeForeign = structuredClone(rows[0]);
  const { db, queries } = predicateDatabase({ users: rows });
  await ensureProfileRow(db, { id: 'a', email: 'updated-a@example.test' } as User);
  expect(rows.find(row => row.id === 'a')).toMatchObject({ id: 'a', email: 'updated-a@example.test' });
  expect(rows.find(row => row.id === 'b')).toEqual(beforeForeign);
  expect(queries).toHaveLength(1);
  expect(queries[0]?.predicates).toEqual([['id', 'a']]);
});
