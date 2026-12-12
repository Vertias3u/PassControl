import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decodeJwt, SignJWT } from "jose";
import { login, resetPassword } from "@/app/actions/auth";
import { issuePasswordRecoveryTicket, PASSWORD_RECOVERY_MAX_AGE_S } from "@/lib/auth/passwordRecovery";

const h = vi.hoisted(() => ({
  ticket: "",
  claim: vi.fn(),
  updateUser: vi.fn(),
  signIn: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => ({ value: h.ticket }), delete: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw new Error(url); },
}));
vi.mock("@/lib/supabase/server", () => ({
  userClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: "reset-user" } }, error: null }),
      updateUser: h.updateUser,
      signInWithPassword: h.signIn,
      signOut: vi.fn(),
    },
  }),
}));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: async () => ({ success: true }) }));
vi.mock("@/lib/state/redis", () => ({ claimNonce: h.claim }));
vi.mock("@/lib/auth/lockout", () => ({ isLockedOut: async () => false, clearLoginFailures: vi.fn() }));
vi.mock("@/lib/mfa", () => ({ needsMfaStepUp: async () => false }));
vi.mock("@/lib/seclog", () => ({ logSecurityEvent: vi.fn(), maskEmail: (email: string) => email }));
vi.mock("@/lib/alert", () => ({ dispatchSecurityAlert: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ serviceClient: vi.fn() }));

const signingKey = "test-only-signing-key-with-at-least-32-bytes";
const invalid = { error: "This recovery link is invalid or expired. Request a new one." };

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("VISA_SECRET", signingKey);
  h.ticket = (await issuePasswordRecoveryTicket("reset-user"))!;
  h.claim.mockResolvedValue(true);
  h.updateUser.mockResolvedValue({ error: null });
  h.signIn.mockResolvedValue({ error: null });
});
afterEach(() => vi.unstubAllEnvs());

function passwordForm(password = "MistyPeak-127!") {
  const form = new FormData();
  form.set("email", "reader@example.test");
  form.set("password", password);
  form.set("password_confirmation", password);
  return form;
}

it("issues an independent ticket ID with each recovery ticket", async () => {
  const other = (await issuePasswordRecoveryTicket("reset-user"))!;
  expect(decodeJwt(h.ticket).jti).toEqual(expect.any(String));
  expect(decodeJwt(other).jti).not.toEqual(decodeJwt(h.ticket).jti);
});

it("claims the verified ticket for its full lifetime before changing the password", async () => {
  await expect(resetPassword(undefined, passwordForm())).rejects.toThrow("/login?reset=success");
  expect(h.claim).toHaveBeenCalledWith(`pw-recovery:${decodeJwt(h.ticket).jti}`, PASSWORD_RECOVERY_MAX_AGE_S);
  expect(h.claim.mock.invocationCallOrder[0]).toBeLessThan(h.updateUser.mock.invocationCallOrder[0]!);
});

it("keeps a legacy in-flight ticket usable within its lifetime", async () => {
  const issuedAt = Math.floor(Date.now() / 1000);
  h.ticket = await new SignJWT({ purpose: "password_recovery" })
    .setProtectedHeader({ alg: "HS256", typ: "passcontrol-password-recovery+jwt" })
    .setSubject("reset-user")
    .setAudience("passcontrol-password-recovery")
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + PASSWORD_RECOVERY_MAX_AGE_S)
    .sign(new TextEncoder().encode(signingKey));

  await expect(resetPassword(undefined, passwordForm())).rejects.toThrow("/login?reset=success");
  expect(h.claim).toHaveBeenCalledWith(`pw-recovery:legacy:reset-user:${issuedAt}`, PASSWORD_RECOVERY_MAX_AGE_S);
});

it("keeps the password unchanged when the nonce store refuses the claim", async () => {
  h.claim.mockResolvedValue(false);
  await expect(resetPassword(undefined, passwordForm())).resolves.toEqual(invalid);
  expect(h.updateUser).not.toHaveBeenCalled();
});

it("keeps the password unchanged when the nonce store is unavailable", async () => {
  h.claim.mockRejectedValue(new Error("Redis unavailable"));
  await expect(resetPassword(undefined, passwordForm())).resolves.toEqual(invalid);
  expect(h.updateUser).not.toHaveBeenCalled();
});

it("still passes an existing long password through the login flow unchanged", async () => {
  const password = "MistyPeak-127!".repeat(7);
  await expect(login(undefined, passwordForm(password))).rejects.toThrow("/dashboard");
  expect(h.signIn).toHaveBeenCalledWith({ email: "reader@example.test", password });
});
