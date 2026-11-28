"use client";
import { useActionState, useState } from "react";
import { useFormStatus } from "react-dom";
import { AlertCircle, CheckCircle2, Eye, EyeOff, UserPlus } from "lucide-react";
import { signup } from "@/app/actions/auth";
import { Honeypot } from "./Honeypot";
import type { InviteSource, SignupMode } from "@/lib/invite-code";

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="pc-auth-submit">
      <UserPlus aria-hidden="true" /> {pending ? "Creating account…" : "Create account"}
    </button>
  );
}

export function SignupForm({
  mode,
  inviteSource,
}: {
  mode: Exclude<SignupMode, "closed">;
  inviteSource: InviteSource;
}) {
  const [state, formAction] = useActionState(signup, undefined);
  const [showPassword, setShowPassword] = useState(false);
  const [capsLock, setCapsLock] = useState(false);

  let canSubmit = true;

  return (
    <form action={formAction} className="pc-auth-form">
      <Honeypot />

      {state?.error ? (
        <p id="signup-error" role="alert" className="pc-form-error">
          <AlertCircle aria-hidden="true" />
          <span>{state.error}</span>
        </p>
      ) : state?.success ? (
        <p role="status" className="pc-form-success">
          <CheckCircle2 aria-hidden="true" />
          <span>
            {state.success}
          </span>
        </p>
      ) : null}


      <label className="pc-field">
        <span>Email</span>
        <input
          name="email"
          type="email"
          autoComplete="email"
          required
          aria-describedby={state?.error ? "signup-error" : undefined}
        />
      </label>

      <label className="pc-field">
        <span>Password</span>
        <span className="pc-password-field">
          <input
            name="password"
            type={showPassword ? "text" : "password"}
            autoComplete="new-password"
            required
            minLength={12}
            onKeyUp={(event) => setCapsLock(event.getModifierState("CapsLock"))}
            onKeyDown={(event) => setCapsLock(event.getModifierState("CapsLock"))}
            aria-describedby={[state?.error ? "signup-error" : "", capsLock ? "signup-caps" : ""].filter(Boolean).join(" ") || undefined}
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
        <small>Use at least 12 characters. The server enforces this requirement.</small>
        {capsLock ? <p id="signup-caps" className="pc-field-note is-warning">Caps Lock is on.</p> : null}
      </label>

      {mode === "invite" && inviteSource === "shared" ? (
        <label className="pc-field">
          <span>Invite code</span>
          <input name="invite_code" type="text" required />
          <small>Access is invite-only on this deployment.</small>
        </label>
      ) : null}


      {canSubmit ? <SubmitButton /> : null}

      <p className="pc-auth-form__switch">
        Already have an account? <a href="/login">Sign in</a>
      </p>
    </form>
  );
}
