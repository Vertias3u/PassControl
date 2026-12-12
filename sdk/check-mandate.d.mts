import type { ArtifactPolicy } from "../cli/artifact-policy.mjs";

/** A door supplies the operation it intends to perform; the verified token selects the mandate. */
export interface CheckMandateOptions extends ArtifactPolicy {
  act: 'read' | 'create' | 'buy' | 'send_message' | 'sign_up';
  amount?: { value: number; currency: string };
  commit: boolean;
  /** Explicit trusted bare HTTPS issuer origin. Never discovered from the token. */
  issuer: string;
  fetch?: typeof fetch;
}
/** Optional sandbox marks disposable demo authority; absence does not establish ownership. */
export type MandateAnswer = { sandbox?: { approval: string } } & (
  | { decision: 'inside'; kind: 'special'; clause: number; remaining: { amount?: number; currency?: string; count?: number }; receipt?: string }
  | { decision: 'outside'; kind: 'special'; clause: number | null; reason: string; narrowed_since?: string; receipt?: string }
  | { decision: 'revoked' | 'expired' | 'stopped'; kind: 'special'; receipt?: string });
export type CheckMandateResult = MandateAnswer
  | { decision: 'unavailable' }
  | { decision: 'refused'; reason: 'invalid_issuer' | 'invalid_request' | 'missing_mandate' | 'invalid_token' };
/** Verify Agent-Token, forward the signed proof, and check live. Failures never grant permission.
 * Verify the HTTP signature with verifyAgentRequest and a nonce store before acting.
 * The POST and its body have a three-second timeout and a 64 KiB answer limit.
 */
export function checkMandate(request: Request, options: CheckMandateOptions): Promise<CheckMandateResult>;
