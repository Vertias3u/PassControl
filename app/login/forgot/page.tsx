import { AuthShell } from "@/components/auth/AuthShell";
import { ForgotPasswordForm } from "@/components/auth/ForgotPasswordForm";

export const metadata = { title: "Reset password" };

export default function ForgotPasswordPage() {
  return (
    <AuthShell
      eyebrow="Account recovery"
      title="Reset your password"
      description="Enter your email. If an account exists, PassControl sends a time-limited reset link."
    >
      <ForgotPasswordForm />
    </AuthShell>
  );
}

export const dynamic = "force-dynamic";
