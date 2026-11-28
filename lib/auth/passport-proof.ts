import { ed25519 } from '@noble/curves/ed25519';
import { canonicalBase64urlToBytes, utf8ToBytes } from '@/lib/encoding';
import { parseIssuer } from '@/lib/issuer';

/**
 * Account-bound, gateway-bound, domain-separated proof. No nonce: replay by this account on
 * this gateway is harmless. The gateway is named so a proof one gateway collected cannot be
 * replayed on another for the collector's own account (round 4, owner decision 2026-11-24).
 */
export function passportProofMessage(userId: string, passportPubkey: string, audience: string): Uint8Array {
  return utf8ToBytes(`passcontrol:passport-proof:v2\n${audience}\n${userId}\n${passportPubkey}`);
}

/**
 * The gateway a proof made HERE is for. In the browser that is the page's own origin, which
 * is the gateway serving it; on a server it is PASSCONTROL_ISSUER, never a request header.
 */
export function proofAudience(): string | null {
  if (typeof window !== 'undefined' && window.location?.origin) return window.location.origin;
  return parseIssuer(process.env.PASSCONTROL_ISSUER);
}

export function verifyPassportProof(userId: string, passportPubkey: string, proof: unknown, audience: string): boolean {
  if (typeof proof !== 'string' || proof.length !== 86 || !audience) return false;
  try {
    const key = canonicalBase64urlToBytes(passportPubkey);
    const signature = canonicalBase64urlToBytes(proof);
    return key.length === 32 && signature.length === 64 &&
      ed25519.verify(signature, passportProofMessage(userId, passportPubkey, audience), key, { zip215: false });
  } catch {
    return false;
  }
}

/** Server side: checks against this instance's own configured address. */
export function passportProofProblem(userId: string, passportPubkey: string, proof: unknown):
  'passport_proof_required' | 'passport_proof_invalid' | 'passport_audience_unset' | null {
  // The setup problem first: without an address no proof could ever pass, so asking the
  // caller for one would send them to fix the wrong thing.
  const audience = parseIssuer(process.env.PASSCONTROL_ISSUER);
  if (!audience) return 'passport_audience_unset';
  if (proof === undefined || proof === null || proof === '') return 'passport_proof_required';
  return verifyPassportProof(userId, passportPubkey, proof, audience) ? null : 'passport_proof_invalid';
}

/** 503 when the instance has no address to check against: a setup problem, not the caller's. */
export function passportProofStatus(problem: string): 422 | 503 {
  return problem === 'passport_audience_unset' ? 503 : 422;
}
