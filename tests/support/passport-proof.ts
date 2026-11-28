import { ed25519 } from '@noble/curves/ed25519';
export function testPassport(userId: string, seed = 1) {
  const secret = new Uint8Array(32).fill(seed);
  const passportPubkey = Buffer.from(ed25519.getPublicKey(secret)).toString('base64url');
  const passportProof = Buffer.from(ed25519.sign(new TextEncoder().encode(`passcontrol:passport-proof:v2\n${process.env.PASSCONTROL_ISSUER || "http://localhost:3000"}\n${userId}\n${passportPubkey}`),secret)).toString('base64url');
  return { passportPubkey, passportProof };
}
