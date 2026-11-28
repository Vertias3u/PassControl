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
    if (url.protocol === "http:" && isLoopback(url.hostname)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}
