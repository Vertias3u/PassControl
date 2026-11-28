"use client";
import { useActionState, useState } from "react";
import { useFormStatus } from "react-dom";
import { AlertCircle, CheckCircle2, Eye, EyeOff, LogIn } from "lucide-react";
import { login } from "@/app/actions/auth";
import { Honeypot } from "./Honeypot";
import type { SignupMode } from "@/lib/invite-code";

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="pc-auth-submit">
      <LogIn aria-hidden="true" /> {pending ? "Signing in…" : "Sign in"}
    </button>
  );
}

export function LoginForm({
  notice,
  initialError,
  signupMode,
}: {
  notice?: string;
  initialError?: string;
  signupMode: SignupMode;
}) {
  const [state, formAction] = useActionState(login, undefined);
  const [showPassword, setShowPassword] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const errorMessage = state?.error ?? initialError;

  return (
    <form action={formAction} className="pc-auth-form">
      <Honeypot />
      {errorMessage ? (
        <p id="login-error" role="alert" className="pc-form-error">
          <AlertCircle aria-hidden="true" />
          <span>
            {errorMessage}
          </span>
        </p>
      ) : notice ? (
        <p role="status" className="pc-form-success">
          <CheckCircle2 aria-hidden="true" />
          <span>{notice}</span>
        </p>
      ) : null}

      <label className="pc-field">
        <span>Email</span>
        <input
          name="email"
          type="email"
          autoComplete="email"
          required
          aria-describedby={errorMessage ? "login-error" : undefined}
        />
      </label>

      <div className="pc-field">
        <div className="pc-auth__field-head">
          <label htmlFor="login-password">Password</label>
          <a href="/login/forgot" className="pc-auth__field-link">Forgot your password?</a>
        </div>
        <span className="pc-password-field">
          <input
            id="login-password"
            name="password"
            type={showPassword ? "text" : "password"}
            autoComplete="current-password"
            required
            onKeyUp={(event) => setCapsLock(event.getModifierState("CapsLock"))}
            onKeyDown={(event) => setCapsLock(event.getModifierState("CapsLock"))}
            aria-describedby={[errorMessage ? "login-error" : "", capsLock ? "login-caps" : ""].filter(Boolean).join(" ") || undefined}
          />
          <button
            type="button"
            className="pc-password-field__toggle"
            onClick={() => setShowPassword((value) => !value)}
            aria-label={showPassword ? "Hide password" : "Show password"}
            aria-pressed={showPassword}
          >
            {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </button>
        </span>
        {capsLock ? <p id="login-caps" className="pc-field-note is-warning">Caps Lock is on.</p> : null}
      </div>


      <SubmitButton />

      <p className="pc-auth-form__switch">
        {signupMode === "closed" ? (
          "Sign-up is off on this local install."
        ) : (
          <>No account? <a href="/signup">{signupMode === "invite" ? "Create one with an invite" : "Create one"}</a></>
        )}
      </p>
    </form>
  );
}
