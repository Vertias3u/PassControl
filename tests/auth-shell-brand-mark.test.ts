import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// AuthShell carries the PassControl brand mark through SiteLogo (Vertias petal
// on Cloud, plain shield on Core via SiteBrand), never a stock ShieldCheck icon
// imported directly here (owner, 2026-10-04; updated for the 2.0 single-frame
// AuthShell layout).
describe("auth shell brand mark", () => {
  const shell = readFileSync("components/auth/AuthShell.tsx", "utf8");

  it("marks PassControl with SiteLogo rather than a stock ShieldCheck icon", () => {
    const header = shell.slice(shell.indexOf('className="pc-auth__bar"'), shell.indexOf("</header>"));
    expect(header).toMatch(/<SiteLogo size=\{22\} decorative \/>/);
    expect(shell).not.toContain("ShieldCheck");
  });
});
