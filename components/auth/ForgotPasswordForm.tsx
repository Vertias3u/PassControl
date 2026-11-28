"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { AlertCircle, CheckCircle2, Mail } from "lucide-react";
import { requestPasswordReset } from "@/app/actions/auth";
import { Honeypot } from "./Honeypot";

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="pc-auth-submit">
      <Mail aria-hidden="true" /> {pending ? "Sending link…" : "Send reset link"}
    </button>
  );
}

export function ForgotPasswordForm() {
  const [state, formAction] = useActionState(requestPasswordReset, undefined);
  return (
    <form action={formAction} className="pc-auth-form">
      <Honeypot />
      {state?.error ? (
        <p id="forgot-error" role="alert" className="pc-form-error">
          <AlertCircle aria-hidden="true" />
          <span>{state.error}</span>
        </p>
      ) : state?.success ? (
        <p role="status" className="pc-form-success">
          <CheckCircle2 aria-hidden="true" />
          <span>{state.success}</span>
        </p>
      ) : null}
      <label className="pc-field">
        <span>Email</span>
        <input
          name="email"
          type="email"
          autoComplete="email"
          required
          aria-describedby={state?.error ? "forgot-error" : undefined}
        />
      </label>
      <SubmitButton />
      <p className="pc-auth-form__switch"><a href="/login">Back to sign in</a></p>
    </form>
  );
}
