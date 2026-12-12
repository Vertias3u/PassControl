export { PQ_RECEIPT_VER } from "./artifact-policy.mjs";
export const LEGACY_RECEIPT_VERSIONS: readonly [1, 2, 3, 4, 5];
export function receiptAuthKind(claims: Record<string, unknown>):
  "passport" | "direct_key" | "delegated" | "gateway_ending" | "door_act" | null;
export function validGatewayEndingClaims(claims: Record<string, unknown>): boolean;
export function validPqReceiptClaims(claims: Record<string, unknown>): boolean;
export function validInstanceDoorActClaims(claims: Record<string, unknown>): boolean;
export function validReceiptClaims(claims: Record<string, unknown>): boolean;
