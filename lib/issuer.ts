import { loopbackInstanceOrigin } from "@/cli/artifact-jwks.mjs";

/**
 * The instance's public address (PASSCONTROL_ISSUER), validated as a bare origin. Pure, so
 * browser code can share it. https only, plus loopback http for the local Docker stack;
 * see lib/crypto/instanceKey.ts for why it is never taken from a Host header.
 */
export function parseIssuer(raw: string | undefined | null): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.pathname !== "/" || url.search || url.hash) return null;
    if (url.username || url.password) return null;
    if (url.protocol === "https:") return url.origin;
    return loopbackInstanceOrigin(raw);
  } catch {
    return null;
  }
}

/** Public links prefer the validated issuer and otherwise use the request origin. */
export function issuerOrRequestOrigin(requestUrl: string | URL): string {
  return parseIssuer(process.env.PASSCONTROL_ISSUER) ?? new URL(requestUrl).origin;
}
