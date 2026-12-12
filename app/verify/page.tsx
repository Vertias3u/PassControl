// The entry point a stranger lands on: paste a passport id, get an answer.
//
// A plain GET form that redirects to /verify/<id>. No client component and no
// JavaScript at all — which is not minimalism for its own sake, it is what lets
// the page work under the strict CSP with nothing to nonce, and it keeps the
// only unauthenticated surface in the app as small as it can be.
import { IssuerReachNotice } from "@/components/IssuerReachNotice";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SiteLogo, SITE_BRAND_LABEL } from "@/components/SiteBrand";
import { isPassportIdShape } from "@/lib/verify/passport";

function verifierCopy() {
  return {
    description: "Check whether an AI agent passport was issued by this PassControl instance and whether it is still valid.",
    question: "Was this agent’s passport issued by this PassControl instance?",
    issuer: "this instance",
  };
}

const VERIFIER_COPY = verifierCopy();

// The line under the form. Cloud points a visitor with no passport at its seeded
// demo one. A self-hosted instance seeds that passport only with
// PASSCONTROL_DEMO=1, so the same link 404'd on a normal install; Core says
// instead what a verifier on localhost cannot do, and where one that can lives.
function formFootnote() {
  return (
    <p className="mt-6 mb-0 text-sm text-muted-foreground">
      This page only answers on this computer, so nobody else can check your agents here.{" "}
      <a
        href="https://passcontrol.vertias.eu"
        rel="noreferrer noopener"
        target="_blank"
        className="font-semibold text-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        PassControl Cloud
      </a>{" "}
      gives every passport a public verify page anyone can open.
    </p>
  );
}

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Verify an agent passport",
  description: VERIFIER_COPY.description,
  robots: { index: true, follow: true },
};

export default async function VerifyIndexPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string | string[] }>;
}) {
  const { id } = await searchParams;
  const submitted = (Array.isArray(id) ? id[0] : id)?.trim() ?? "";

  // Only a well-formed id becomes a redirect. Anything else falls through to the
  // form with an inline complaint, so a typo never costs a database round trip.
  if (submitted && isPassportIdShape(submitted)) {
    redirect(`/verify/${encodeURIComponent(submitted)}`);
  }

  return (
    <main className="mx-auto grid min-h-screen w-full max-w-2xl content-start gap-8 px-4 py-12 sm:px-6 sm:py-16">
      <header className="flex items-center gap-3">
        <SiteLogo size={36} />
        <div>
          <p className="m-0 text-xs font-semibold uppercase tracking-[0.18em] text-primary">
            {SITE_BRAND_LABEL}
          </p>
          <h1 className="m-0 text-lg font-bold text-foreground">Agent passport verification</h1>
        </div>
      </header>

      <IssuerReachNotice />

      <section className="rounded-xl border border-border bg-card p-6 shadow-sm sm:p-8">
        <h2 className="m-0 text-xl font-bold text-foreground">
          {VERIFIER_COPY.question}
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          An AI agent that runs through PassControl carries a post-quantum passport. Paste its public
          identifier below to see whether we issued it and whether it is still valid. No account
          needed.
        </p>

        <form method="get" action="/verify" className="mt-6 grid gap-3">
          <label
            htmlFor="passport-id"
            className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground"
          >
            Passport ID
          </label>
          <input
            id="passport-id"
            name="id"
            type="text"
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            defaultValue={submitted}
            placeholder="slh1.ISIjJCUmJygpKissLS4vMGeLUEP-a0z76LjHtd8UdE4"
            aria-describedby={submitted ? "passport-id-error" : undefined}
            className="w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm text-foreground outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          />
          {submitted ? (
            <p
              id="passport-id-error"
              className="m-0 text-sm text-destructive"
              role="alert"
            >
              That is not a passport identifier. Passport IDs are base64url public keys — letters,
              digits, hyphen and underscore only.
            </p>
          ) : null}
          <button
            type="submit"
            className="w-fit rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Verify passport
          </button>
        </form>

        {formFootnote()}
      </section>

      <section className="rounded-xl border border-border bg-secondary/50 p-6 text-sm leading-6 text-muted-foreground sm:p-8">
        <h2 className="m-0 text-base font-bold text-foreground">What this page does and does not say</h2>
        <ul className="mt-3 mb-0 grid list-disc gap-2 pl-5">
          <li>
            <strong className="text-foreground">It says</strong> whether {VERIFIER_COPY.issuer} issued a passport
            with this identifier, when, and whether it is active, suspended, or revoked.
          </li>
          <li>
            <strong className="text-foreground">It does not say</strong> who owns the agent, what it
            is allowed to do, what it has spent, or what it has called. That stays private to the
            operator.
          </li>
          <li>
            <strong className="text-foreground">It is not</strong> a live authorization decision. A
            valid passport still has to pass scope, policy, and budget checks on every single call.
          </li>
        </ul>
      </section>

      <footer className="grid gap-3 border-t border-border pt-6 text-sm text-muted-foreground">
        <p className="m-0">
          Been handed a signed <strong className="text-foreground">receipt</strong> for a
          particular call rather than a passport? That is checked on its own page — in your
          browser, without sending it to us.
        </p>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <Link
            href="/verify/receipt"
            className="font-semibold text-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Verify a call receipt →
          </Link>
          <Link
            href="/verify/statement"
            className="font-semibold text-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Verify a spend statement →
          </Link>
          <Link
            href="/"
            className="font-semibold text-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            What is PassControl? →
          </Link>
        </div>
      </footer>
    </main>
  );
}
