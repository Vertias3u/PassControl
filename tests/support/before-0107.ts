// The database lane runs on a FULLY migrated database: CI migrates every file, and so
// does a developer stack brought up to date. Tests of 0101, 0106 and 0107 build the
// state BEFORE 0107 (unproved passport keys on agents), which 0107's checks refuse.
// This rewinds 0107 inside the test's own transaction, which every one of them rolls
// back, so nothing outside the test sees it. Whole-repo review 2026-11-25: these tests
// passed only on a stack migrated no further than 0101.
export const BEFORE_0107 = `
 drop trigger if exists agents_zz_clear_restored_passport on public.agents;
 drop function if exists public.agents_clear_restored_passport();
 drop index if exists public.agents_user_passport_or_note_unique;
 alter table public.agents
   drop constraint if exists agents_passport_proved,
   drop constraint if exists agents_previous_proved,
   drop constraint if exists agents_key_or_note;
 alter table public.agents drop column if exists restored_passport_pubkey;
`;
