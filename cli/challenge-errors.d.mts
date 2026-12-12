export const PASSPORT_RETIRED_MESSAGE: string;
export function isPassRefusal(status: number, code: unknown): boolean;
export function formatPassChallengeRefusal(status: number, code: unknown): string | null;
export function formatChallengeError(status: number, body: unknown): string;
export function errorBody(detail: string): Record<string, unknown>;
