import { ed25519 } from '@noble/curves/ed25519';

/**
 * Sign locally; the gateway receives only a public key and this signature. The proof names
 * the gateway THIS CLI is configured to talk to (its origin), never one a server suggests,
 * so a proof given to one gateway cannot be replayed on another.
 */
export function signPassportProof(userId, passportPubkey, privateKey, gateway) {
  if (typeof userId !== 'string' || !userId) throw new Error('Gateway did not return an account id. Update the gateway before claiming a passport.');
  let audience;
  try { audience = new URL(gateway).origin; } catch { audience = 'null'; }
  if (!audience || audience === 'null') throw new Error('No gateway address to bind the passport proof to. Run `passcontrol configure` first.');
  const message = new TextEncoder().encode(`passcontrol:passport-proof:v2\n${audience}\n${userId}\n${passportPubkey}`);
  return Buffer.from(ed25519.sign(message, privateKey)).toString('base64url');
}
