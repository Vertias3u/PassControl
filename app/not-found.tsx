import type { Metadata } from "next";
import Link from "next/link";
import { SiteLogo, SITE_BRAND_LABEL } from "@/components/SiteBrand";

// The catch-all 404. Until this file existed, every unmatched path rendered the
// stock Next.js error page: ~14.5 KB of framework-fingerprinting HTML, served to
// scanners as readily as to people (hardening/probe-response.md, finding 2).
//
// Two very different visitors land here and the copy has to serve both:
//   - an operator or a stranger who mistyped a real address, and
//   - a scanner walking /wp-admin, /.env, /phpmyadmin.
// So it stays plain and useful. The pointed "why are u trying?" treatment in
// hardening/probe-response.md is deliberately NOT this page — it belongs on a
// hardcoded probe list matched in middleware, because a person typing /dashbord
// must never be told they look like an attacker.
//
// Note on reach: signed-out visitors on an address with no page reach this too.
// Middleware rewrites them here (signedOutAnswer in middleware.ts) instead of sending
// them to /login; only /dashboard/… still redirects to sign in. It is also reached by
// authenticated users, by misses under the public prefixes (/legal/…, /beta/…, /u/…),
// and by bogus /api/* paths, which the matcher excludes on purpose.
//
// No external assets, no client JS, no version string.
export const metadata: Metadata = {
  title: "Page not found",
  robots: { index: false, follow: false },
};

export default function NotFound() {
  return (
    <div className="min-h-screen bg-[#0c0b10] font-sans text-[#edecf1] antialiased">
      <main className="mx-auto grid min-h-screen w-full max-w-[65ch] content-center gap-6 px-4 py-16 sm:px-6">
        <header className="flex items-center gap-2.5">
          <SiteLogo size={22} decorative />
          <p className="m-0 text-sm font-medium text-[#9a999e]">
            {/* {SITE_BRAND_LABEL} */}
          </p>
        </header>

        <section className="grid gap-3">
          <p className="m-0 font-mono text-xs text-[#9a999e]" aria-hidden="true">
            404
          </p>
          <h1 className="m-0 font-heading text-2xl font-semibold tracking-[-0.025em] text-[#edecf1] sm:text-3xl">
            Page not found.
          </h1>
          <p className="m-0 text-sm leading-6 text-[#b9b8bd]">
            The page you asked for does not exist.
          </p>
        </section>

        <div className="pt-1">
          <Link
            href="/"
            className="inline-flex min-h-[42px] items-center rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-[#0c0b10] no-underline transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Back to PassControl
          </Link>
        </div>
      </main>
    </div>
  );
}
