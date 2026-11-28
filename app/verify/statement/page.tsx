// Public spend-statement verification.
//
// The sibling of /verify/receipt. That page answers "did this specific call
// really happen, and has the record of it been altered?"; this one answers "is
// this issuer's account of a whole day intact, and does it follow the day
// before?".
//
// It asks nothing of us. Verification happens in the visitor's browser against
// keys fetched from whichever issuer the statement names, which is what makes it
// work for a self-hosted deployment we have never heard of.
//
// THIS PAGE SHIPS TO DEPLOYMENTS THAT DO NOT ISSUE STATEMENTS, and that is the
// point rather than an oversight. Operating a statement chain — the nightly job,
// the storage, the inclusion-proof service — is a hosted capability; the FORMAT
// is open, documented in docs/statement-format.md, and checkable by anyone. So
// nothing here may say "your statements" or imply this instance produces them.
// It verifies a statement from whichever issuer signed it, and that is all.
//
// IT ALSO PUBLISHES NOTHING. The visitor supplies the artifact; no workspace's
// statements are reachable from here. A surface that published a tenant's
// statements at an address is a separate, deliberately unbuilt thing, and no
// copy on this page should read as though it exists.
//
// A static segment, so Next resolves it ahead of [passportId]. Safe: a passport
// id is a 43-character base64url public key and can never be "statement".
import { ChevronDown } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { SiteLogo, SiteWordmark } from "@/components/SiteBrand";
import { StatementVerifier } from "@/components/StatementVerifier";
import { STATEMENT_LIMITS } from "@/lib/verify/statement-view";

// Reads no database, but must stay dynamic so it carries a per-request nonce —
// it ships JavaScript, and adding it to PRERENDERED_PUBLIC_PATHS would opt it
// into 'unsafe-inline' instead. Same reasoning as /verify/receipt.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Verify a spend statement",
  description:
    "Check a signed PassControl spend statement in your browser. Confirms an issuer committed to a fixed set of call receipts for a window and cannot change it now. No account needed.",
  robots: { index: true, follow: true },
};

const TABS: { href: string; label: string; current?: boolean }[] = [
  { href: "/verify", label: "Passport" },
  { href: "/verify/receipt", label: "Receipt" },
  { href: "/verify/statement", label: "Spend statement", current: true },
];

export default function VerifyStatementPage() {
  return (
    <div className="grid min-h-screen grid-rows-[auto_1fr_auto] bg-background text-foreground">
      <header className="sticky top-0 z-20 border-b border-border bg-background">
        <div className="mx-auto flex min-h-14 w-[min(calc(100%-32px),720px)] flex-col items-start justify-between gap-2 py-3 sm:flex-row sm:items-center sm:gap-4 sm:py-0">
          <Link
            href="/"
            className="inline-flex min-h-6 items-center gap-2 text-foreground no-underline"
            aria-label="PassControl home"
          >
            <SiteLogo size={22} decorative />
            <SiteWordmark size={16} />
            <span className="hidden text-[0.82rem] font-medium text-muted-foreground sm:inline">
              / Verify
            </span>
          </Link>
          <nav className="flex flex-wrap gap-x-4 gap-y-1 sm:gap-x-[18px]" aria-label="Verifiers">
            {TABS.map((tab) => (
              <Link
                key={tab.href}
                href={tab.href}
                aria-current={tab.current ? "page" : undefined}
                className={`border-b-2 py-1.5 text-[0.84rem] font-medium no-underline transition-colors ${
                  tab.current
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
              >
                {tab.label}
              </Link>
            ))}
          </nav>
        </div>
      </header>

      <main className="mx-auto grid w-[min(calc(100%-32px),720px)] min-w-0 content-start gap-6 py-8 sm:py-12">
        <section className="grid gap-2">
          <p className="m-0 text-[0.82rem] font-medium text-muted-foreground">Spend statement</p>
          <h1 className="m-0 max-w-prose font-[family-name:var(--font-pc-heading)] text-[clamp(1.7rem,3.4vw,2.2rem)] font-semibold leading-[1.15] tracking-[-0.025em] text-foreground">
            Is this signed statement genuine?
          </h1>
          <p className="mt-0.5 mb-0 max-w-prose text-[0.94rem] leading-6 text-muted-foreground">
            Paste a signed spend statement to check its signature in your browser.
          </p>
        </section>

        <StatementVerifier />

        <details className="pc-disclosure border-y border-border">
          <summary className="pc-disclosure__summary">
            <span className="pc-disclosure__text">
              <strong>How it works</strong>
            </span>
            <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
          </summary>
          <div className="grid gap-4 pb-4">
            <p className="m-0 max-w-prose text-sm leading-6 text-muted-foreground">
              Nothing leaves your browser except the request to the issuer for its public keys. A
              call receipt proves one call happened. A spend statement commits to all receipts in
              a window at once and carries the fingerprint of the statement before it, so neither a
              single call nor a whole day can be quietly removed afterwards.
            </p>
            <dl className="m-0 divide-y divide-border border-t border-border text-sm">
              {STATEMENT_LIMITS.map((limit) => (
                <div
                  key={limit.body}
                  className="grid gap-1.5 py-3 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-4"
                >
                  <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">
                    {limit.claim}
                  </dt>
                  <dd className="m-0 max-w-prose text-sm leading-6 text-muted-foreground">
                    {limit.body}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="m-0 max-w-prose text-xs leading-5 text-muted-foreground">
              Checking runs entirely in your browser, using the same open verification code anyone
              can run themselves. The format is documented in full — leaf and node hashing, the
              chain digest, and a test vector — so you can write your own verifier and check it
              against ours rather than taking this page&rsquo;s word for it.
            </p>
          </div>
        </details>

        <div className="flex flex-wrap gap-x-6 gap-y-2 text-[0.86rem]">
          <Link
            href="/verify/receipt"
            className="inline-flex min-h-6 items-center font-semibold text-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Check a call receipt
          </Link>
          <Link
            href="/verify"
            className="inline-flex min-h-6 items-center font-semibold text-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Check an agent passport
          </Link>
        </div>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex w-[min(calc(100%-32px),720px)] flex-wrap items-baseline justify-between gap-x-6 gap-y-2.5 py-6 text-[0.84rem]">
          <p className="m-0 text-muted-foreground">
            Identity crosses the boundary. Secrets do not.
          </p>
          <Link
            href="/"
            className="inline-flex min-h-6 items-center font-semibold text-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            What is PassControl?
          </Link>
        </div>
      </footer>
    </div>
  );
}
