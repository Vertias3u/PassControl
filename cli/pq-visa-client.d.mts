import type { ActiveBoardingPass } from "./pass-manager.mjs";

export interface StoredPass {
  v: 1;
  seed: string;
  certificate: string;
}

export interface PassStore {
  load(key: string): StoredPass | null | Promise<StoredPass | null>;
  save(key: string, entry: StoredPass): void | Promise<void>;
  withRenewalLock?<T>(key: string, renew: () => Promise<T>, reuse: () => Promise<T | null>): Promise<T>;
}

export function createVisaChallengeProof(options: {
  passportId: string;
  pass: ActiveBoardingPass;
  ts?: number;
  nonce?: string;
  purpose?: "challenge" | "delegated";
  keyStorage?: unknown;
}): { payload: string; signature: string };

export function createVisaSenderProof(options: {
  pass: ActiveBoardingPass; visa: string; method: string; url: string | URL; now?: number; nonce?: string;
}): string;

export function createPqVisaClient(options: {
  origin: string;
  passportId: string;
  passportSecret: string;
  fetch: typeof fetch;
  passStore?: PassStore;
  refreshSkewSeconds?: number;
  missingVisaMessage?: string;
}): {
  setDelegation(chain: readonly string[]): void;
  withPass<T>(use: (pass: ActiveBoardingPass) => T | Promise<T>): Promise<T>;
  getVisa(): Promise<string>;
  invalidate(): void;
  createProof(visa: string, method: string, url: string | URL): string;
  fetchWithVisa(request: (visa: string) => Promise<Response>, options?: { retry: boolean }): Promise<Response>;
};
