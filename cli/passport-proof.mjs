import { ROOT_ALG, b64url, deriveKeyPair, formatPassportId, passportProofMessage, sign } from './pq-core.mjs';
import { decodePassportRootSeed, requirePqPassportId } from './pass-manager.mjs';

/**
 * Sign locally; the gateway receives only a public key and this signature. The proof names
 * the gateway THIS CLI is configured to talk to (its origin), never one a server suggests,
 * so a proof given to one gateway cannot be replayed on another.
 */
export function signPassportProof(userId, passportPubkey, rootSecret, gateway) {
  if (typeof userId !== 'string' || !userId) throw new Error('Gateway did not return an account id. Update the gateway before claiming a passport.');
  let audience;
  try { audience = new URL(gateway).origin; } catch { audience = 'null'; }
  if (!audience || audience === 'null') throw new Error('No gateway address to bind the passport proof to. Run `passcontrol configure` first.');
  requirePqPassportId(passportPubkey);
  const seed = decodePassportRootSeed(rootSecret);
  try {
    const root = deriveKeyPair(ROOT_ALG, seed);
    try {
      if (formatPassportId(ROOT_ALG, root.publicKey) !== passportPubkey) {
        throw new Error('The post-quantum passport secret does not match the passport ID.');
      }
      return b64url(sign(ROOT_ALG, root, passportProofMessage(userId, passportPubkey, audience)));
    } finally {
      root.secretKey.fill(0);
    }
  } finally {
    seed.fill(0);
  }
}
