"use client";

import { useActionState, useState } from "react";
import { useFormStatus } from "react-dom";
import { AlertCircle, Eye, EyeOff, KeyRound } from "lucide-react";
import { resetPassword } from "@/app/actions/auth";
import { Honeypot } from "./Honeypot";

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="pc-auth-submit">
      <KeyRound aria-hidden="true" /> {pending ? "Updating password…" : "Update password"}
    </button>
  );
}

function PasswordField({
  name,
  label,
  autoComplete,
  describedBy,
}: {
  name: string;
  label: string;
  autoComplete: string;
  describedBy?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <label className="pc-field">
      <span>{label}</span>
      <span className="pc-password-field">
        <input
          name={name}
          type={visible ? "text" : "password"}
          autoComplete={autoComplete}
          minLength={12}
          required
          aria-describedby={describedBy}
        />
        <button
          type="button"
          className="pc-password-field__toggle"
          onClick={() => setVisible((value) => !value)}
          aria-label={visible ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          aria-pressed={visible}
        >
          {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </button>
      </span>
    </label>
  );
}

export function ResetPasswordForm() {
  const [state, formAction] = useActionState(resetPassword, undefined);
  const describedBy = [state?.error ? "reset-error" : "", "reset-password-note"].filter(Boolean).join(" ");
  return (
    <form action={formAction} className="pc-auth-form">
      <Honeypot />
      {state?.error ? (
        <p id="reset-error" role="alert" className="pc-form-error">
          <AlertCircle aria-hidden="true" />
          <span>{state.error}</span>
        </p>
      ) : null}
      <PasswordField name="password" label="New password" autoComplete="new-password" describedBy={describedBy} />
      <PasswordField
        name="password_confirmation"
        label="Confirm new password"
        autoComplete="new-password"
        describedBy={state?.error ? "reset-error" : undefined}
      />
      <p id="reset-password-note" className="pc-field-note">
        Use at least 12 characters. The server enforces the same policy as sign-up.
      </p>
      <SubmitButton />
      <p className="pc-auth-form__switch"><a href="/login">Back to sign in</a></p>
    </form>
  );
}
