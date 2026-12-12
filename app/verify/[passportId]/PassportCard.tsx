// Everything the verification page DRAWS, in a module that is not the route.
//
// It lives here for a mechanical reason with a real consequence: Next allows a
// page file to export only its own route exports, so `export function
// PassportCard` from `page.tsx` fails the build with
// `TS2344 … Property 'PassportCard' is incompatible with index signature` —
// against the GENERATED `.next/types` file, which is why `npm test` and a
// curated `tsc` both stayed green while it was broken. The card is exported so
// tests/verify-page-deadlines.test.tsx can assert on what a READER sees rather
// than on what the lookup returned; a green rail beside a true-but-misleading
// sentence is a failure this product has already had once, on the receipt
// inspector. That test is worth a module boundary.
//
// The page keeps what a route owns — metadata, the client IP, the lookup, the
// shell and its two notices. This file keeps the wording, and with it every
// `curate:` marker that names the hosted operator in one tree and the running
// instance in the other. Those markers are why this comment does not name
// either: it is not inside one, so it ships to both.
import { instanceIssuer } from "@/lib/crypto/instanceKey";
import { createPassportSigil } from "@/lib/passport-art";
import type { PublicPassportStatus, PublicPassportView } from "@/lib/verify/passport";

function activePassportDetail(): string {
  return "This PassControl instance issued the passport and it has not been suspended or revoked. The holder can present it to mint short-lived work visas.";
}

function suspendedPassportDetail(): string {
  return "This PassControl instance issued the passport, but its operator has paused it. It cannot mint work visas until it is resumed.";
}

function revokedPassportDetail(): string {
  return "This PassControl instance issued the passport and its operator has permanently withdrawn it. It can no longer mint work visas. Treat anything presenting it as untrusted.";
}

function passportIssuerPresentation() {
  return {
    label: instanceIssuer() ?? "Issuer not configured",
    className: "m-0 break-all font-mono text-[0.8125rem] font-medium text-foreground",
  };
}

interface StatusPresentation {
  label: string;
  headline: string;
  detail: string;
  card: string;
  header: string;
  rail: string;
  dot: string;
  badge: string;
}

const STATUS: Record<PublicPassportStatus, StatusPresentation> = {
  active: {
    label: "Valid",
    headline: "This passport is valid.",
    detail: activePassportDetail(),
    card: "border-border bg-card",
    header: "border-b border-border bg-card",
    rail: "h-1 bg-emerald-500/80",
    dot: "bg-emerald-400",
    badge: "border-emerald-500/35 bg-emerald-500/10 text-emerald-400",
  },
  stopped: {
    label: "Stopped",
    headline: "Stopped by its owner.",
    detail: "This passport is not valid for use right now.",
    card: "border-amber-500/60 bg-card",
    header: "border-b border-amber-500/40 bg-amber-500/15",
    rail: "h-2 bg-amber-500",
    dot: "bg-amber-400",
    badge: "border-amber-500/50 bg-amber-500/15 text-amber-400",
  },
  suspended: {
    label: "Suspended",
    headline: "This passport is suspended.",
    detail: suspendedPassportDetail(),
    card: "border-amber-500/60 bg-card",
    header: "border-b border-amber-500/40 bg-amber-500/15",
    rail: "h-2 bg-amber-500",
    dot: "bg-amber-400",
    badge: "border-amber-500/50 bg-amber-500/15 text-amber-400",
  },
  revoked: {
    label: "Revoked",
    headline: "This passport has been revoked.",
    detail: revokedPassportDetail(),
    card: "border-destructive/65 bg-card",
    header: "border-b border-destructive/45 bg-destructive/15",
    rail: "h-2 bg-destructive",
    dot: "bg-red-400",
    badge: "border-destructive/50 bg-destructive/15 text-red-400",
  },
  expired: {
    label: "Expired",
    headline: "This passport has expired.",
    detail:
      "Its key was valid and is not any more: the deadline the operator set has passed, so the gateway now refuses it. Nothing here says it was misused — an expiry is the normal end of a key's life, and the operator can issue a replacement.",
    card: "border-amber-500/45 bg-card",
    header: "border-b border-amber-500/30 bg-amber-500/10",
    rail: "h-1.5 bg-amber-500",
    dot: "bg-amber-400",
    badge: "border-amber-500/40 bg-amber-500/10 text-amber-400",
  },
  unknown: {
    label: "Unrecognised",
    headline: "This passport is not in a state we can vouch for.",
    detail:
      "The record exists but its lifecycle state is not one this page recognises. Treat it as not valid and contact the operator.",
    card: "border-border bg-card",
    header: "border-b border-border bg-secondary",
    rail: "h-1.5 bg-muted-foreground",
    dot: "bg-muted-foreground",
    badge: "border-border bg-secondary text-muted-foreground",
  },
};

function formatIssued(issuedAt: string | null): string {
  if (!issuedAt) return "Not recorded";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(issuedAt));
}

function Sigil({ passportId }: { passportId: string }) {
  const sigil = createPassportSigil(passportId);
  return (
    <svg
      className="h-14 w-14 shrink-0 rounded-lg border border-border"
      viewBox="0 0 112 112"
      role="img"
      aria-label="Deterministic sigil derived from this passport's public key"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect width="112" height="112" rx="12" fill={sigil.background} />
      {sigil.cells.map((cell, index) => (
        <rect
          key={`${cell.x}-${cell.y}-${index}`}
          x={10 + cell.x * 13}
          y={10 + cell.y * 13}
          width="11"
          height="11"
          rx={(cell.x + cell.y + index) % 3 === 0 ? 5.5 : 2.5}
          fill={(cell.x + cell.y) % 3 === 0 ? sigil.accent : sigil.foreground}
        />
      ))}
    </svg>
  );
}

/**
 * The owner row, worded off `tier` and never off `kind`.
 *
 * kind records the method that was attempted; tier records what was actually
 * proven. A self-attested owner is a name somebody typed into a form — if this
 * component ever renders that as "verified", the entire ladder is theatre and
 * the page becomes a way to launder an unchecked claim through our domain.
 */
const PROVEN_BY: Record<string, string> = {
  domain: "Verified by control of this domain",
  github: "Verified by control of this GitHub account",
  idv: "Verified by identity check",
};

/**
 * The company line a reader can go and check for themselves.
 *
 * Rendered UNDER the owner and in muted text, worded as an assertion, and
 * carrying the register's own answer rather than ours — because that is exactly
 * what it is. We looked the number up; we did not and cannot show that these
 * passports belong to that company. The value of the line is that the reader can
 * repeat the lookup in the same public register, which is only true if the page
 * says which register and which number.
 *
 * It renders whatever the tier is, including `unverified`. Hiding a checkable
 * fact would be as wrong as promoting an unchecked one, and the sentence above
 * it already says what was and was not proven.
 */
function CompanyLine({ company }: { company: NonNullable<PublicPassportView["owner"]>["company"] }) {
  if (!company) return null;

  return (
    <span
      className="mt-1.5 block max-w-prose text-xs leading-5 text-muted-foreground"
      data-company-state={company.active ? "active" : "inactive"}
    >
      States it is{" "}
      <span className="font-medium text-foreground">{company.name ?? "a registered company"}</span>
      {" · "}
      {company.source === "lei" ? "LEI" : "VAT"} {company.id}
      {company.active ? "" : " · not currently active in that register"}
      {company.checkedAt ? ` · looked up ${formatIssued(company.checkedAt)}` : ""}
      {". "}
      <span>
        Asserted by the operator and confirmed to exist in that register. Not proof that this passport belongs to that company.
      </span>
    </span>
  );
}

function OwnerValue({ owner }: { owner: PublicPassportView["owner"] }) {
  if (!owner) {
    return (
      <dd className="m-0 max-w-prose text-muted-foreground">
        Not published. The operator has not bound a public owner to this passport.
      </dd>
    );
  }

  if (owner.tier === "unverified") {
    return (
      <dd className="m-0 min-w-0">
        <span className="break-words font-medium text-foreground">{owner.subject}</span>
        <span className="mt-1 block max-w-prose text-xs leading-5 text-muted-foreground">
          Self-declared by the operator. We have not verified this claim.
        </span>
        <CompanyLine company={owner.company} />
      </dd>
    );
  }

  return (
    <dd className="m-0 min-w-0">
      <span className="break-words font-medium text-foreground">{owner.subject}</span>
      <span className="mt-1 block max-w-prose text-xs leading-5 text-muted-foreground">
        {/* Falls back to the weakest true sentence, never to a stronger one. An
            unrecognised tier cannot reach here — normalizeTier resolves drift
            down to `unverified` — but the default keeps that from mattering. */}
        {PROVEN_BY[owner.tier] ?? "Verified"}
        {owner.verifiedAt ? ` · last confirmed ${formatIssued(owner.verifiedAt)}` : ""}
      </span>
      <CompanyLine company={owner.company} />
    </dd>
  );
}

/**
 * The card carries `data-passport-status` and `data-passport-retired` so
 * tests/verify-page-deadlines.test.tsx can assert on what a READER sees rather
 * than on what the SDK returned. That is the reason this module exists at all —
 * see the header.
 */
export function PassportCard({ passport }: { passport: PublicPassportView }) {
  let status: string = passport.status;
  let presentation = STATUS[passport.status];
  const issuer = passportIssuerPresentation();

  return (
    <section
      className={`overflow-hidden rounded-xl border ${presentation.card}`}
      data-passport-status={status}
      data-passport-retired={passport.retired ? "true" : "false"}
    >
      <div className={`w-full ${presentation.rail}`} aria-hidden="true" />

      {/* Verdict header: state in one line; revoked and suspended are loud. */}
      <div className={`grid gap-4 p-5 sm:p-6 ${presentation.header}`}>
        <div className="flex flex-wrap items-start gap-4">
          <Sigil passportId={passport.passportId} />
          <div className="min-w-0 flex-1">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${presentation.badge}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${presentation.dot}`} aria-hidden="true" />
              {presentation.label}
            </span>
            <h2 className="mt-2.5 mb-0 text-xl font-semibold leading-7 text-foreground">
              {presentation.headline}
            </h2>
            <p className="mt-1.5 mb-0 max-w-prose text-sm leading-6 text-muted-foreground">
              {presentation.detail}
            </p>
          </div>
        </div>

        {/* Beside the verdict, not further down the card. This key can be
            genuinely valid — the gateway still accepts it during the grace
            window — so the badge reads "Valid", and a reader who saw only
            that would think it was the agent's key rather than the one
            being retired. The successor is deliberately not named: it is
            not this key's business, and nobody asked about it. */}
        {passport.retired ? (
          <p className="m-0 max-w-prose rounded-lg border border-amber-500/45 bg-amber-500/10 px-3.5 py-2.5 text-sm leading-6 text-foreground">
            This key has been <strong>replaced</strong> by rotation. It stops authenticating on{" "}
            {formatIssued(passport.retired.notValidAfter)}
            {passport.retired.notValidAfter ? "" : " — a deadline this record does not hold"}.
          </p>
        ) : null}
      </div>

      {/* Summary list: passport ID, owner, issuer, issued, expires, key. */}
      <div className="p-5 sm:p-6">
        <dl className="m-0 divide-y divide-border text-sm">
          <div className="grid gap-1.5 pb-3.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-4">
            <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Passport ID</dt>
            <dd className="m-0 min-w-0">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <code className="font-mono text-[0.8125rem] leading-6 text-foreground">
                  {passport.displayId}
                </code>
                <details className="min-w-0 max-w-full">
                  <summary className="cursor-pointer list-none text-xs font-semibold text-primary hover:underline">
                    Full ID
                  </summary>
                  <div className="mt-2 rounded-lg border border-border bg-secondary px-3 py-2">
                    <code className="block select-all break-all font-mono text-[0.75rem] leading-5 text-foreground">
                      {passport.passportId}
                    </code>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      Select to copy the full public passport ID.
                    </span>
                  </div>
                </details>
              </div>
            </dd>
          </div>

          <div className="grid gap-1.5 py-3.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-4">
            <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Owner</dt>
            <OwnerValue owner={passport.owner} />
          </div>

          <div className="grid gap-1.5 py-3.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-4">
            <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Issuer</dt>
            <dd className={issuer.className}>{issuer.label}</dd>
          </div>

          <div className="grid gap-1.5 py-3.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-4">
            <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Issued</dt>
            <dd className="m-0 font-medium text-foreground">{formatIssued(passport.issuedAt)}</dd>
          </div>

          <div className="grid gap-1.5 py-3.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-4">
            <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Expires</dt>
            {/* Published rather than only applied. `status` answers "is this
                good now"; a counterparty holding a receipt needs "was it good
                THEN", and only the date lets them work that out. */}
            <dd className="m-0 font-medium text-foreground">
              {passport.expiresAt ? formatIssued(passport.expiresAt) : "Never expires"}
            </dd>
          </div>

          <div className="grid gap-1.5 pt-3.5 sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-4">
            <dt className="m-0 text-xs font-medium leading-6 text-muted-foreground">Key</dt>
            <dd className="m-0 max-w-prose text-foreground">
              {passport.retired
                ? passport.retired.notValidAfter
                  ? `Public key · replaced by rotation (deadline ${formatIssued(passport.retired.notValidAfter)})`
                  : "Public key · replaced by rotation (deadline not recorded)"
                : passport.passportId.startsWith("slh1.") ? "SLH-DSA-SHA2-128s public key · current" : "Ed25519 public key · current"}
            </dd>
          </div>
        </dl>

        <details className="mt-5 border-t border-border pt-4">
          <summary className="cursor-pointer text-xs font-semibold text-muted-foreground hover:text-foreground">
            How it works
          </summary>
          <p className="mt-2.5 mb-0 max-w-prose text-xs leading-5 text-muted-foreground">
            This page reports issuance, revocation, key expiry, live stops, and any owner the operator has
            chosen to publish. It is not a live authorization decision, and it says nothing about
            the agent&rsquo;s spending, permissions, or call history — those stay private to the
            operator. The sigil is derived from the public key, so the same passport always draws
            the same mark.
          </p>
        </details>
      </div>
    </section>
  );
}
