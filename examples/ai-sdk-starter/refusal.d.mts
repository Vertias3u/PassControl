export const receiptsHeader: "x-passcontrol-receipt-id";

export const REFUSAL_STATUSES: Readonly<Record<string, readonly number[]>>;

export interface RefusalClassification {
  status: "refused" | "error";
  http: number | undefined;
  code: string | null;
  message?: string;
  retryAfter?: number;
  receiptId: string | null;
}

export function classifyRefusal(
  statusCode: number | undefined,
  responseBody: string | undefined,
  responseHeaders: Headers | Record<string, string | undefined> | undefined
): RefusalClassification;
