import type { ReceiptClaims, VerifyOptions, verifyReceipt } from '../../sdk/verify';
export interface ExpectedReceipt {
  sub: string;
  agid: string;
  authKind: string;
  mission?: { id: string; hash: string };
}
export interface VerifiedReceipt { raw: string; claims: ReceiptClaims }
export function createReceiptVerifier(options: {
  issuer: string;
  fetch?: typeof fetch;
  now?: () => number;
  verifyReceipt: typeof verifyReceipt;
} & Pick<VerifyOptions, "pinnedRoots" | "trustOnFirstUse" | "requirePostQuantum" | "cutover">): {
  verify(raw: string, expected: ExpectedReceipt): Promise<VerifiedReceipt>;
  accept(raw: string, expected: ExpectedReceipt, insertOnce: (key: string, receipt: VerifiedReceipt) => Promise<boolean>): Promise<VerifiedReceipt>;
};
