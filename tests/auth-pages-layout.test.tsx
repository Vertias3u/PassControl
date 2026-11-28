import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const hooks = vi.hoisted(() => ({
  actions: [] as unknown[],
  actionState: undefined as unknown,
  mfaUser: { id: "user-1" } as { id: string } | null,
  needsMfa: true,
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useActionState: (action: unknown, initial: unknown) => {
    hooks.actions.push(action);
    return [hooks.actionState ?? initial, action, false];
  },
}));
vi.mock("react-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-dom")>()),
  useFormStatus: () => ({ pending: false }),
}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  }),
}));
vi.mock("@/lib/supabase/server", () => ({
  userClient: vi.fn(async () => ({
    auth: {
      getUser: vi.fn(async () => ({ data: { user: hooks.mfaUser } })),
    },
  })),
}));
vi.mock("@/lib/mfa", () => ({
  needsMfaStepUp: vi.fn(async () => hooks.needsMfa),
}));

vi.mock("@/app/actions/auth", () => ({
  login: vi.fn(),
  signup: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
}));
vi.mock("@/app/dashboard/mfa-actions", () => ({
  submitLoginMfa: vi.fn(),
}));

const {
  login,
  signup,
  requestPasswordReset,
  resetPassword,
} = await import("@/app/actions/auth");
const { submitLoginMfa } = await import("@/app/dashboard/mfa-actions");
const { default: LoginPage } = await import("@/app/login/page");
const { default: ForgotPasswordPage } = await import("@/app/login/forgot/page");
const { default: ResetPasswordPage } = await import("@/app/login/reset/page");
const { default: MfaVerifyPage } = await import("@/app/login/verify/page");
const { default: SignupPage } = await import("@/app/signup/page");

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");

beforeEach(() => {
  hooks.actions = [];
  hooks.actionState = undefined;
  hooks.mfaUser = { id: "user-1" };
  hooks.needsMfa = true;
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("2.0 auth pages: forms keep their exact field names and server actions", () => {
  it("/login renders login action with email, password, honeypot, and at most one banner", async () => {
    vi.stubEnv("PASSCONTROL_SIGNUP_MODE", "open");
    const html = renderToStaticMarkup(
      await LoginPage({ searchParams: Promise.resolve({ reset: "success", error: "auth" }) })
    );
    expect(hooks.actions).toEqual([login]);
    expect(html).toContain("<form");
    expect(html).toContain('name="email"');
    expect(html).toContain('type="email"');
    expect(html).toContain('autoComplete="email"');
    expect(html).toContain('name="password"');
    expect(html).toContain('type="password"');
    expect(html).toContain('autoComplete="current-password"');
    expect(html).toContain('name="contact_phone"');
    expect(html).toContain('class="pc-auth-submit"');
    // Rule 8: even when both error and reset query params exist, render at most one banner.
    expect(html.match(/class="pc-form-(?:error|success)"/g)?.length).toBe(1);
    expect(html).toContain('role="alert"');
  });

  it("/login/forgot renders requestPasswordReset with email and honeypot", () => {
    const html = renderToStaticMarkup(<ForgotPasswordPage />);
    expect(hooks.actions).toEqual([requestPasswordReset]);
    expect(html).toContain("<form");
    expect(html).toContain('name="email"');
    expect(html).toContain('type="email"');
    expect(html).toContain('autoComplete="email"');
    expect(html).toContain('name="contact_phone"');
    expect(html).toContain('class="pc-auth-submit"');
  });

  it("/login/reset renders resetPassword with password, password_confirmation, and honeypot", () => {
    const html = renderToStaticMarkup(<ResetPasswordPage />);
    expect(hooks.actions).toEqual([resetPassword]);
    expect(html).toContain("<form");
    expect(html).toContain('name="password"');
    expect(html).toContain('name="password_confirmation"');
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain('minLength="12"');
    expect(html).toContain('name="contact_phone"');
    expect(html).toContain('class="pc-auth-submit"');
  });

  it("/login/verify renders submitLoginMfa with one-time code field", async () => {
    const html = renderToStaticMarkup(await MfaVerifyPage());
    expect(hooks.actions).toEqual([submitLoginMfa]);
    expect(html).toContain("<form");
    expect(html).toContain('name="code"');
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('class="pc-auth-submit"');
  });

  it("/signup renders signup action with email, password, honeypot, and shared invite_code when gated", () => {
    vi.stubEnv("PASSCONTROL_SIGNUP_MODE", "invite");
    vi.stubEnv("PASSCONTROL_INVITE_SOURCE", "shared");
    const html = renderToStaticMarkup(<SignupPage />);
    expect(hooks.actions).toEqual([signup]);
    expect(html).toContain("<form");
    expect(html).toContain('name="email"');
    expect(html).toContain('name="password"');
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain('name="invite_code"');
    expect(html).toContain('name="contact_phone"');
    expect(html).toContain('class="pc-auth-submit"');
  });





  it("uses the calm single-frame 2.0 AuthShell with sentence-case labels and bounded inputs", () => {
    const css = read("app/globals.css");
    const authStart = css.indexOf(".pc-auth {");
    const authEnd = css.indexOf("/* Guided first provider import.");
    const authCss = css.slice(authStart, authEnd);
    expect(authCss).not.toContain(".pc-auth__boundary");
    expect(authCss).not.toMatch(/font-style:\s*italic/i);
    expect(authCss).toContain("max-width: 480px");
    expect(authCss).toContain("max-width: 65ch");
    expect(authCss).toMatch(/\.pc-auth \.pc-field > span:first-child[\s\S]*?text-transform:\s*none/);
  });
});
