import { beforeEach, expect, it, vi } from "vitest";
import { submitLoginMfa, verifyMfaEnrollment } from "@/app/dashboard/mfa-actions";

const h = vi.hoisted(() => ({
  user: { id: "mfa-test-user" },
  count: 0,
  redis: vi.fn(),
  del: vi.fn(),
  verify: vi.fn(),
  recover: vi.fn(),
  listFactors: vi.fn(),
  alert: vi.fn(),
  profile: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw new Error(url); },
}));
vi.mock("@/lib/state/redis", () => ({ redis: () => ({ eval: h.redis, del: h.del }) }));
vi.mock("@/lib/mfa", () => ({ mfaAuthorizedUser: async () => ({ ok: true, user: h.user }) }));
vi.mock("@/lib/supabase/server", () => ({
  userClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: h.user } }),
      mfa: { listFactors: h.listFactors, challengeAndVerify: h.verify },
    },
  }),
}));
vi.mock("@/lib/supabase", () => ({
  serviceClient: () => ({ from: () => ({ delete: () => ({ eq: async () => ({ error: null }) }) }) }),
}));
vi.mock("@/lib/profile/manage", () => ({ ensureProfileRow: h.profile }));
vi.mock("@/lib/recoveryCodes", () => ({ consumeRecoveryCode: h.recover }));
vi.mock("@/lib/audit", () => ({ recordAdminAction: vi.fn() }));
vi.mock("@/lib/seclog", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("@/lib/alert", () => ({ dispatchSecurityAlert: h.alert }));

const refused = { error: "Too many wrong codes. Wait 15 minutes and try again." };

function submit(code: string) {
  const form = new FormData();
  form.set("code", code);
  return submitLoginMfa(undefined, form);
}

beforeEach(() => {
  vi.resetAllMocks();
  h.count = 0;
  h.redis.mockImplementation(async () => ++h.count);
  h.del.mockImplementation(async () => { h.count = 0; return 1; });
  h.listFactors.mockResolvedValue({ data: { totp: [{ id: "factor" }] } });
  h.verify.mockResolvedValue({ error: new Error("incorrect code") });
  h.recover.mockResolvedValue(false);
});

it("shares a five-attempt budget and accepts a correct fifth verification", async () => {
  await submit("123456");
  await submit("test-recovery");
  await submit("123456");
  await submit("test-recovery");
  h.verify.mockResolvedValueOnce({ error: null });

  await expect(submit("123456")).rejects.toThrow("/dashboard");
  expect(h.redis).toHaveBeenLastCalledWith(expect.any(String), ["ratelimit:mfa-verify:mfa-test-user"], ["900"]);
  expect(h.verify).toHaveBeenCalledTimes(3);
  expect(h.recover).toHaveBeenCalledTimes(2);
  expect(h.alert).not.toHaveBeenCalled();
});

it("refuses locked TOTP and recovery verification and dispatches a single alert", async () => {
  h.count = 5;
  await expect(submit("123456")).resolves.toEqual(refused);
  await expect(submit("test-recovery")).resolves.toEqual(refused);
  expect(h.listFactors).not.toHaveBeenCalled();
  expect(h.verify).not.toHaveBeenCalled();
  expect(h.recover).not.toHaveBeenCalled();
  expect(h.alert).toHaveBeenCalledTimes(1);
});

it("fails closed when the limiter is unavailable", async () => {
  h.redis.mockRejectedValue(new Error("Redis unavailable"));
  await expect(submit("123456")).resolves.toEqual(refused);
  expect(h.verify).not.toHaveBeenCalled();
  expect(h.alert).not.toHaveBeenCalled();
});

it("checks the shared limit before first-time enrollment verification", async () => {
  h.count = 5;
  await expect(verifyMfaEnrollment("factor", "123456")).resolves.toEqual(refused);
  expect(h.profile).not.toHaveBeenCalled();
  expect(h.verify).not.toHaveBeenCalled();
});

it("does not count correct codes: six correct logins in a row all get in", async () => {
  h.verify.mockResolvedValue({ error: null });
  for (let i = 0; i < 6; i++) await expect(submit("123456")).rejects.toThrow("/dashboard");
  expect(h.verify).toHaveBeenCalledTimes(6);
  expect(h.del).toHaveBeenLastCalledWith("ratelimit:mfa-verify:mfa-test-user");
  expect(h.alert).not.toHaveBeenCalled();
});

it("a correct recovery code also clears the wrong-code count", async () => {
  await submit("123456");
  h.recover.mockResolvedValueOnce(true);
  h.listFactors.mockResolvedValue({ data: { totp: [] } });
  await expect(submit("test-recovery")).rejects.toThrow("/dashboard");
  expect(h.del).toHaveBeenLastCalledWith("ratelimit:mfa-verify:mfa-test-user");
});
