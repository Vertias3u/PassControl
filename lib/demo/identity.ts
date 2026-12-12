import "server-only";

// Canonical app-side identity for the keyless demo. This module is guarded by
// `server-only` so importing it into a Client Component fails the Next.js build.
// These seeded values are PUBLIC and committed on purpose for the keyless demo.
// They must NEVER receive a real provider scope or be reused as a live control key.
export const SEEDED_DEMO_PASSPORT_ID =
  "slh1.ISIjJCUmJygpKissLS4vMGeLUEP-a0z76LjHtd8UdE4";
export const SEEDED_DEMO_PASSPORT_SECRET =
  "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8w";
export const SEEDED_DEMO_CONTROL_KEY =
  "pc_demolocaltrydemolocaltrydemolocaltry0000";

export function demoPassportId(): string {
  return process.env.PASSCONTROL_DEMO_PASSPORT_ID?.trim() || SEEDED_DEMO_PASSPORT_ID;
}

export function demoPassportSecret(): string {
  return (
    process.env.PASSCONTROL_DEMO_PASSPORT_SECRET?.trim() ||
    SEEDED_DEMO_PASSPORT_SECRET
  );
}

export function demoControlKey(): string {
  return process.env.PASSCONTROL_DEMO_CONTROL_KEY?.trim() || SEEDED_DEMO_CONTROL_KEY;
}

/**
 * The committed demo values, which anyone can read in the public repo: the secret
 * guard (lib/secret-guard.ts) does not treat these as secrets. Deliberately the SEEDED
 * values and not the accessors: a rotated value set through the environment is a real
 * secret, and must be caught like one.
 */
export function publiclyCommittedDemoValues(): readonly string[] {
  return [SEEDED_DEMO_CONTROL_KEY, SEEDED_DEMO_PASSPORT_SECRET, `pc_slh1_${SEEDED_DEMO_PASSPORT_SECRET}`];
}

export function isReachableWithPublicDemoRoot(secret: string): boolean {
  const reachable = process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview" ||
    process.env.NODE_ENV === "production";
  return reachable && secret.replace(/^pc_slh1_/, "") === SEEDED_DEMO_PASSPORT_SECRET;
}
