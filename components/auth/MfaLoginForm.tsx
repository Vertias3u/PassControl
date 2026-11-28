"use client";
import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { AlertCircle, ShieldCheck } from "lucide-react";
import { submitLoginMfa } from "@/app/dashboard/mfa-actions";

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="pc-auth-submit">
      <ShieldCheck aria-hidden="true" /> {pending ? "Verifying…" : "Verify session"}
    </button>
  );
}

export function MfaLoginForm() {
  const [state, action] = useActionState(submitLoginMfa, undefined);
  const describedBy = [state?.error ? "mfa-error" : "", "mfa-code-note"].filter(Boolean).join(" ");
  return (
    <form action={action} className="pc-auth-form">
      {state?.error ? (
        <p id="mfa-error" role="alert" className="pc-form-error">
          <AlertCircle aria-hidden="true" />
          <span>{state.error}</span>
        </p>
      ) : null}
      <label className="pc-field">
        <span>Authenticator or recovery code</span>
        <input
          name="code"
          inputMode="text"
          autoComplete="one-time-code"
          placeholder="123456"
          autoFocus
          required
          className="pc-code-input"
          aria-describedby={describedBy}
        />
      </label>
      <p id="mfa-code-note" className="pc-field-note">
        Lost your device? Enter a <strong>recovery code</strong> instead — it resets two-factor
        authentication so you can set it up again from Settings.
      </p>
      <SubmitButton />
      <p className="pc-auth-form__switch"><a href="/login">Back to sign in</a></p>
    </form>
  );
}
