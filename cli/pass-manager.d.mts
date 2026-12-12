import type { KeyPair, PublicKey } from "./pq-core.mjs";
import type { PassStore } from "./pq-visa-client.mjs";

export interface ActiveBoardingPass {
  pid: string;
  nbf: number;
  exp: number;
  key: KeyPair<"ML-DSA-44">;
}

export function decodePassportRootSeed(secret: string): Uint8Array;
export function requirePqPassportId(passportId: string): PublicKey<"SLH-DSA-SHA2-128s">;
export function generatePassport(): { passportId: string; passportSecret: string };
export function validatePassportRoot(passportId: string, passportSecret: string): void;
export function passCacheKey(origin: string, passportId: string): string;
export function cachedPassRemaining(options: { origin: string; passportId: string; store?: PassStore; now?: number }): Promise<number | null>;
export function createPassManager(options: {
  origin: string;
  passportId: string;
  passportSecret: string;
  fetch: typeof fetch;
  now: () => number;
  store?: PassStore;
  /** For server-controlled stores that authenticate entries with a separate cache key. */
  deferRootValidation?: boolean;
}): {
  rejectPass(pass: ActiveBoardingPass): void;
  withPass<T>(use: (pass: ActiveBoardingPass) => T | Promise<T>, retry?: boolean, registrationFetch?: typeof fetch): Promise<T>;
};
