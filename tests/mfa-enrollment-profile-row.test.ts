// A brand-new account has no public.users row until something creates it
// (ensureProfileRow is lazy on purpose, lib/profile/manage.ts). The recovery-code
// table's foreign key points at public.users, so an account whose FIRST action was
// turning on two-factor login verified its authenticator and then failed with
// "Could not store your recovery codes": the factor was live, the backup codes were
// not. Found on Preview 2026-12-07 with an INVITE_CODE signup
// (mfa_recovery_codes_user_id_fkey, 409 from replace_mfa_recovery_codes_for_user).
//
// The fake service client below enforces that foreign key the way Postgres does.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  profiles: new Set<string>(),
  upsertFails: false,
  storedFor: [] as string[],
  verifyCalls: 0,
}));

const user = { id: "11111111-2222-4333-8444-555555555555", email: "new@example.test" };

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/audit", () => ({ recordAdminAction: vi.fn(async () => undefined) }));
vi.mock("@/lib/seclog", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("@/lib/alert", () => ({ dispatchSecurityAlert: vi.fn(async () => undefined) }));
vi.mock("@/lib/state/redis", () => ({ redis: () => ({ eval: async () => 1, del: async () => 1 }) }));
vi.mock("@/lib/mfa", () => ({ mfaAuthorizedUser: vi.fn(async () => ({ ok: true, user })) }));
vi.mock("@/lib/supabase/server", () => ({
  userClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({ data: { user } }),
      mfa: {
        challengeAndVerify: async () => {
          state.verifyCalls += 1;
          return { error: null };
        },
        listFactors: async () => ({ data: { all: [], totp: [] } }),
      },
    },
  })),
}));
vi.mock("@/lib/supabase", () => ({
  serviceClient: () => ({
    from: (table: string) => {
      if (table !== "users") throw new Error(`unexpected table ${table}`);
      return {
        upsert: (row: { id: string }) => ({
          select: async () => {
            if (state.upsertFails) return { data: null, error: { message: "unavailable" } };
            state.profiles.add(row.id);
            return { data: [{ id: row.id }], error: null };
          },
        }),
      };
    },
    rpc: async (name: string, args: { p_user_id: string }) => {
      if (name !== "replace_mfa_recovery_codes_for_user") throw new Error(`unexpected rpc ${name}`);
      if (!state.profiles.has(args.p_user_id)) {
        return {
          data: null,
          error: { code: "23503", message: 'insert or update on table "mfa_recovery_codes" violates foreign key constraint "mfa_recovery_codes_user_id_fkey"' },
        };
      }
      state.storedFor.push(args.p_user_id);
      return { data: 10, error: null };
    },
  }),
}));

import { regenerateRecoveryCodes, verifyMfaEnrollment } from "@/app/dashboard/mfa-actions";

beforeEach(() => {
  state.profiles.clear();
  state.upsertFails = false;
  state.storedFor.length = 0;
  state.verifyCalls = 0;
});

describe("two-factor setup on an account with no profile row yet", () => {
  it("stores the recovery codes when enrolment is the account's first action", async () => {
    const result = await verifyMfaEnrollment("factor-1", "123456");
    expect(result).not.toHaveProperty("error");
    expect("recoveryCodes" in result && result.recoveryCodes).toHaveLength(10);
    expect(state.storedFor).toEqual([user.id]);
  });

  it("refuses BEFORE verifying the factor when the profile row cannot be created", async () => {
    // Otherwise the authenticator goes live with no backup codes behind it.
    state.upsertFails = true;
    const result = await verifyMfaEnrollment("factor-1", "123456");
    expect(result).toHaveProperty("error");
    expect(state.verifyCalls).toBe(0);
    expect(state.storedFor).toEqual([]);
  });

  it("lets an account stranded by the old bug (factor on, no codes, no row) regenerate its codes", async () => {
    const result = await regenerateRecoveryCodes();
    expect(result).not.toHaveProperty("error");
    expect("recoveryCodes" in result && result.recoveryCodes).toHaveLength(10);
    expect(state.storedFor).toEqual([user.id]);
  });
});
