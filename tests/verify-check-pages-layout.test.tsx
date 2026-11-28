import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ReceiptDocument, ReceiptVerifier } from "@/components/ReceiptVerifier";
import { StatementVerifier } from "@/components/StatementVerifier";
import VerifyStatementPage from "@/app/verify/statement/page";
import type { ReceiptClaims } from "@/sdk/verify";

const sampleClaims: ReceiptClaims = {
  iss: "https://passcontrol.example",
  sub: "kZCFp7d2x4VDruiulJ21gogYbczBDAGZa-OuwR3qgh8",
  jti: "12bbf7f5-068e-4497-9183-88fbef4544a2",
  iat: 1785958835,
  agid: "b5d5014d-5e9a-4836-8a41-16ef9e70d3e8",
  vjti: "3dda94b3-bb54-46ad-bf8d-fc5be98a64f8",
  prov: "openai",
  mdl: "gpt-4o-mini",
  mth: "POST",
  path: "v1/chat/completions",
  use: { in: 15, out: 46 },
  cost: 61,
  res: { status: "ok", http: 200 },
  t0: 1785958835348,
  lat: 60,
  ver: 1,
};

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");

describe("2.0 public check pages: receipt, session, statement", () => {
  it("asks one question per page, puts input before How it works, and avoids CAPS and italics", () => {
    const pages = [
      {
        file: "app/verify/statement/page.tsx",
        question: "Is this signed statement genuine?",
        verifier: "<StatementVerifier",
      },
    ];

    for (const { file, question, verifier } of pages) {
      const src = read(file);
      expect(src, file).toContain(question);
      expect(src, file).toContain("How it works");
      expect(src.indexOf(verifier), file).toBeLessThan(src.indexOf("<details"));
      expect(src, file).not.toMatch(/\buppercase\b/);
      expect(src, file).not.toContain("<em");
    }
  });

  it("renders a single-line empty state and no unrun check list before anything is pasted", () => {
    const receipt = renderToStaticMarkup(<ReceiptVerifier />);
    expect(receipt).toContain('data-empty-state="receipt"');
    expect(receipt).not.toContain('aria-label="Verification checks"');
    expect(receipt).not.toMatch(/\buppercase\b/);


    const statement = renderToStaticMarkup(<StatementVerifier />);
    expect(statement).toContain('data-empty-state="statement"');
    expect(statement).not.toContain('data-state="steps"');
    expect(statement).not.toMatch(/\buppercase\b/);
  });

  it("renders a verified receipt calmly with a summary list and no decorative bars or CAPS", () => {
    const html = renderToStaticMarkup(<ReceiptDocument claims={sampleClaims} />);
    expect(html).toContain("The signature is genuine.");
    expect(html).toContain("Signature matches");
    expect(html).toContain("bg-emerald-500/80");
    expect(html).toContain("<dl");
    expect(html).not.toContain("pcv-bars");
    expect(html).not.toMatch(/\buppercase\b/);
    expect(html).not.toContain("<em");
  });

  it("renders the verdict before the checks list on receipt and statement verifiers", () => {
    const receiptSrc = read("components/ReceiptVerifier.tsx");
    expect(receiptSrc.indexOf("<ReceiptDocument")).toBeLessThan(receiptSrc.indexOf("<Inspection"));
    expect(receiptSrc.indexOf("<Failure")).toBeLessThan(receiptSrc.indexOf("<Inspection"));

    const statementSrc = read("components/StatementVerifier.tsx");
    expect(statementSrc.indexOf("<ValidStatement")).toBeLessThan(statementSrc.indexOf("<StatementChecks"));
    expect(statementSrc.indexOf("<InvalidStatement")).toBeLessThan(statementSrc.indexOf("<StatementChecks"));
  });

  it("keeps /verify/statement self-host safe by framing with SiteBrand instead of Cloud-only VerifyFrame", () => {
    let statementPage = read("app/verify/statement/page.tsx");
    expect(statementPage).toContain('@/components/SiteBrand');
    expect(statementPage).not.toContain("VerifyFrame");
    expect(statementPage).not.toContain("Vertias");
    expect(statementPage).toContain("STATEMENT_LIMITS");
  });

  it("removes italic styling from .pcv-step not-reached rows in globals.css", () => {
    const css = read("app/globals.css");
    const pcvSection = css.slice(css.indexOf(".pcv-step"), css.indexOf(".pc-auth"));
    expect(pcvSection).not.toMatch(/font-style:\s*italic/i);
  });

  it("keeps /verify/statement brand, cross-links, and footer link at least 24px tall (WCAG 2.5.8)", () => {
    let html = renderToStaticMarkup(<VerifyStatementPage />);

    const brandTag = html.match(/<a[^>]*aria-label="PassControl home"[^>]*>/)?.[0] ?? "";
    expect(brandTag).toContain("inline-flex");
    expect(brandTag).toContain("min-h-6");
    expect(brandTag).toContain("items-center");

    for (const label of [
      "Check a call receipt",
      "Check an agent passport",
      "What is PassControl?",
    ]) {
      const escaped = label.replace(/[?]/g, "\\?");
      const linkTag = html.match(new RegExp(`<a[^>]*>${escaped}<\\/a>`))?.[0] ?? "";
      expect(linkTag, label).toContain("inline-flex");
      expect(linkTag, label).toContain("min-h-6");
      expect(linkTag, label).toContain("items-center");
    }
  });
});
