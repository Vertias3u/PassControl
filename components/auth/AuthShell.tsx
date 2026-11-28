import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { SITE_BRAND_SUBLINE, SiteLogo, SiteWordmark } from "@/components/SiteBrand";
import { instanceLabel } from "@/lib/instance-label";

function accountTermsNotice(): ReactNode {
  return (
    <p className="pc-auth__privacy">
      By creating an account, you acknowledge this instance&rsquo;s <Link href="/notices/data">data
      notice</Link>. The operator of this instance is responsible for the terms that apply to you.
    </p>
  );
}

export function AuthShell({
  eyebrow,
  title,
  description,
  children,
  showAccountTerms = false,
}: {
  eyebrow: string;
  title: string;
  description: string;
  children: ReactNode;
  showAccountTerms?: boolean;
}) {
  const label = instanceLabel();
  return (
    <div className="pc-auth">
      <a href="#auth-form" className="pc-skip-link">
        Skip to form
      </a>

      <header className="pc-auth__bar">
        <div className="pc-auth__bar-inner">
          <Link href="/" className="pc-auth__wordmark" aria-label="PassControl home">
            <SiteLogo size={22} decorative />
            <SiteWordmark size={16} />
            {SITE_BRAND_SUBLINE ? <span className="pc-auth__subline">{SITE_BRAND_SUBLINE}</span> : null}
          </Link>
          <Link href="/" className="pc-auth__back">
            <ArrowLeft aria-hidden="true" /> Back to product
          </Link>
        </div>
      </header>

      <main id="auth-form" className="pc-auth__main">
        <section className="pc-auth__card" aria-labelledby="auth-heading">
          <header className="pc-auth__header">
            <p className="pc-auth__eyebrow">{eyebrow}</p>
            <h1 id="auth-heading">{title}</h1>
            <p className="pc-auth__description">{description}</p>
          </header>
          {children}
          {showAccountTerms ? accountTermsNotice() : null}
        </section>
      </main>

      <footer className="pc-auth__footer">
        <div className="pc-auth__footer-inner">
          <p className="pc-auth__signature">Provider keys stay in the Vault.</p>
          <p className="pc-auth__instance">{label}</p>
        </div>
      </footer>
    </div>
  );
}
