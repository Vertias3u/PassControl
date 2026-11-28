import { SignupForm } from "@/components/auth/SignupForm";
import { AuthShell } from "@/components/auth/AuthShell";
import { signupMode } from "@/lib/invite-code";

export const metadata = { title: "Create account" };

export default function SignupPage() {
  const mode = signupMode();
  const source = "shared" as const;
  if (mode === "closed") {
    return (
      <AuthShell
        eyebrow="Operator account"
        title="Sign-ups are closed"
        description="This deployment is not accepting new accounts. Existing operators can still sign in."
      >
        <p className="pc-auth-form__switch"><a href="/login">Back to sign in</a></p>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      eyebrow={mode === "invite" ? "Invite-only access" : "Operator account"}
      title="Create an account"
      description={
        mode === "invite"
          ? "Use the invite code issued for this deployment to create an account."
          : "Create your PassControl account. You may need to confirm your email before signing in."
      }
      showAccountTerms
    >
      <SignupForm mode={mode} inviteSource={source} />
    </AuthShell>
  );
}

export const dynamic = "force-dynamic";
