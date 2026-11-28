import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Whole-repo review 2026-11-25 (Gemini b4 #3): sealSessionAction and runDecisionTrace gated a
// service-role write on needsMfaStepUp, which reads the step-up level from the session cookie
// the browser can edit. A server action is directly invocable, so an aal1 session with an
// edited cookie passed. A "use server" module that reaches serviceClient() must gate on the
// strict mfaAuthorizedUser / mfaSatisfied instead. Pages may keep the lenient helper for
// rendering: their reads go through the user's own RLS-bound client.
function serverModules(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) serverModules(path, out);
    else if (/\.(ts|tsx)$/.test(name)) {
      const text = readFileSync(path, "utf8");
      if (/^\s*["']use server["'];?/m.test(text)) out.push(path);
    }
  }
  return out;
}

// The login action decides only where to redirect after sign-in (to the step-up page or
// the dashboard); it authorises nothing, and the page it lands on gates again.
const ROUTING_ONLY = new Set(["app/actions/auth.ts"]);

describe("server actions that write with the service role", () => {
  const offenders = serverModules("app").filter((path) => {
    if (ROUTING_ONLY.has(path)) return false;
    const text = readFileSync(path, "utf8");
    return /serviceClient\(/.test(text) && /needsMfaStepUp\(/.test(text);
  });
  it("never gate on the cookie-read MFA helper", () => {
    expect(offenders).toEqual([]);
  });
  it("the decision trace uses the strict helper as well", () => {
    expect(readFileSync("app/dashboard/agents/[id]/trace-action.ts", "utf8")).not.toMatch(/needsMfaStepUp\(/);
  });
});
