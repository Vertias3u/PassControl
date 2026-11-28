import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import VerifyStatementPage from "@/app/verify/statement/page";
import { ReceiptVerifier } from "@/components/ReceiptVerifier";

afterEach(() => vi.unstubAllEnvs());

function expectClosedDetails(html: string) {
  expect(html).toContain("<details");
  expect(html).not.toMatch(/<details[^>]*\bopen(?:\s*=|\s|>)/);
}

describe("verify pages put the question, required input and button first", () => {

  it("ReceiptVerifier places its explanation fold after the Verify receipt button", () => {
    const html = renderToStaticMarkup(<ReceiptVerifier />);

    const input = html.indexOf('id="receipt"');
    const button = html.indexOf(">Verify receipt</button>");
    const details = html.indexOf("<details");

    expect(input).toBeGreaterThan(-1);
    expect(button).toBeGreaterThan(input);
    expect(details).toBeGreaterThan(button);
    expectClosedDetails(html);
  });

  it("/verify/statement puts the statement textarea and Check statement button before How it works", () => {
    const html = renderToStaticMarkup(<VerifyStatementPage />);

    const h1 = html.indexOf("<h1");
    const input = html.indexOf('id="statement"');
    const button = html.indexOf(">Check statement</button>");
    const howItWorks = html.indexOf("How it works");
    const privacyCopy = html.indexOf("Nothing leaves your browser except the request to the issuer");

    expect(h1).toBeGreaterThan(-1);
    expect(input).toBeGreaterThan(h1);
    expect(button).toBeGreaterThan(input);
    expect(howItWorks).toBeGreaterThan(button);
    expect(privacyCopy).toBeGreaterThan(howItWorks);
    expectClosedDetails(html);
  });
});
