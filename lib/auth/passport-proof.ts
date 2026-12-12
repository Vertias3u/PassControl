import { passportProofMessage } from '@/cli/pq-core.mjs';
import { decodeEd25519Signature, verifyEd25519WithCanonicalPublicKey } from '@/cli/ed25519-verification.mjs';
import { parseIssuer } from '@/lib/issuer';
import { acceptSignature, parsePassportId } from '@/lib/crypto/registry';
import { ALGS, ROOT_ALG, decodeCanonical, verifySignature } from '@/lib/crypto/pq';

/**
 * Account-bound, gateway-bound, domain-separated proof. No nonce: replay by this account on
 * this gateway is harmless. The gateway is named so a proof one gateway collected cannot be
 * replayed on another for the collector's own account (round 4, owner decision 2026-11-24).
 */
export { passportProofMessage };

/**
 * The gateway a proof made HERE is for. In the browser that is the page's own origin, which
 * is the gateway serving it; on a server it is PASSCONTROL_ISSUER, never a request header.
 */
export function proofAudience(): string | null {
  if (typeof window !== 'undefined' && window.location?.origin) return window.location.origin;
  return parseIssuer(process.env.PASSCONTROL_ISSUER);
}

export function verifyPassportProof(userId: string, passportPubkey: string, proof: unknown, audience: string): boolean {
  if (!audience || typeof passportPubkey !== 'string') return false;
  const pq = passportPubkey.startsWith('slh1.');
  if (acceptSignature({ artifact: "passport_proof", alg: pq ? ROOT_ALG : "EdDSA" })) return false;
  if (pq) {
    const key = parsePassportId(passportPubkey);
    const signature = decodeCanonical(proof, ALGS[ROOT_ALG].signatureBytes);
    return key?.alg === ROOT_ALG && signature !== null &&
      verifySignature(ROOT_ALG, key, passportProofMessage(userId, passportPubkey, audience), signature);
  }
  const signature = decodeEd25519Signature(proof);
  return signature !== null &&
    verifyEd25519WithCanonicalPublicKey(signature, passportProofMessage(userId, passportPubkey, audience), passportPubkey);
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
