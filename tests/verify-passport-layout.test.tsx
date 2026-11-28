import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PassportCard } from "@/app/verify/[passportId]/PassportCard";
import { coreSource } from "./support/curated-source";
import type { PublicPassportView } from "@/lib/verify/passport";

const base: PublicPassportView = {
  passportId: "Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyc28",
  displayId: "Zm9vYmFy…YmFyc28",
  status: "active",
  issuedAt: "2026-07-01T09:30:00.000Z",
  expiresAt: null,
  retired: null,
  owner: null,
};

const renderCard = (over: Partial<PublicPassportView> = {}) =>
  renderToStaticMarkup(<PassportCard passport={{ ...base, ...over }} />);

describe("2.0 verify passport card layout and trust signals", () => {
  it("leads with the state and renders facts as a summary list with short + full ID", () => {
    const html = renderCard();
    expect(html).toContain('data-passport-status="active"');
    expect(html).toContain("This passport is valid.");
    expect(html).toContain(base.displayId);
    expect(html).toContain(base.passportId);
    expect(html).toContain("<dl");
    expect(html).toContain("How it works");
    expect(html).not.toMatch(/\buppercase\b/);
    expect(html).not.toContain("<em");
  });

  it("makes revoked and suspended states loud across the card header", () => {
    const revoked = renderCard({ status: "revoked" });
    expect(revoked).toContain('data-passport-status="revoked"');
    expect(revoked).toContain("bg-destructive/15");
    expect(revoked).toContain("This passport has been revoked.");

    const suspended = renderCard({ status: "suspended" });
    expect(suspended).toContain('data-passport-status="suspended"');
    expect(suspended).toContain("bg-amber-500/15");
    expect(suspended).toContain("This passport is suspended.");
  });

  it("keeps self-declared owner and asserted company plain without italics or verified claims", () => {
    const html = renderCard({
      owner: {
        kind: "domain",
        subject: "acme.example",
        tier: "unverified",
        verifiedAt: null,
        company: {
          id: "DE123456789",
          source: "vat",
          name: "Acme GmbH",
          active: true,
          checkedAt: "2026-07-02T00:00:00.000Z",
        },
      },
    });
    expect(html).toContain("Self-declared by the operator. We have not verified this claim.");
    expect(html).toContain('data-company-state="active"');
    expect(html).toContain("Not proof that this passport belongs to that company.");
    expect(html).not.toContain("<em");
  });


  it("Core verifier scopes unknown passports to this instance and keeps the input before its explanation", () => {
    const missing = coreSource("app/verify/[passportId]/not-found.tsx");
    expect(missing).toContain("This PassControl instance did not issue this passport.");
    const page = coreSource("app/verify/page.tsx");
    expect(page).toContain('<form method="get" action="/verify"');
    expect(page.indexOf('<form')).toBeLessThan(page.indexOf('What this page does and does not say'));
    expect(page).not.toContain('verify-cloud.module.css');
  });

});
