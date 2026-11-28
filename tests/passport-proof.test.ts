import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { passportProofMessage, verifyPassportProof } from '@/lib/auth/passport-proof';
const privateKey = new Uint8Array(32).fill(1);
const key = Buffer.from(ed25519.getPublicKey(privateKey)).toString('base64url');
const G = 'https://gw.example';
const proof = Buffer.from(ed25519.sign(new TextEncoder().encode(`passcontrol:passport-proof:v2\n${G}\nu1\n${key}`), privateKey)).toString('base64url');
describe('passport ownership proof', () => {
  it('pins the exact UTF-8 message, without a final newline', () => {
    expect(new TextDecoder().decode(passportProofMessage('u1', key, G))).toBe(`passcontrol:passport-proof:v2\n${G}\nu1\n${key}`);
  });
  it('accepts a signature bound to the account and key', () => expect(verifyPassportProof('u1', key, proof, G)).toBe(true));
  it.each([undefined, null, '', '!', proof + '=', 'a'.repeat(86), 42])('refuses malformed proof %s', p => expect(verifyPassportProof('u1', key, p, G)).toBe(false));
  it('refuses another account', () => expect(verifyPassportProof('u2', key, proof, G)).toBe(false));
  it('refuses another key', () => expect(verifyPassportProof('u1', Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(2))).toString('base64url'), proof, G)).toBe(false));
  it('refuses a corrupted signature', () => expect(verifyPassportProof('u1', key, (proof[0] === 'a' ? 'b' : 'a') + proof.slice(1), G)).toBe(false));
});

// @ts-expect-error — the CLI ships plain ESM.
import { signPassportProof } from '../cli/passport-proof.mjs';
it('the CLI signer produces a proof the server verifies, bound to the returned account', () => {
  const signed = signPassportProof('u1',key,privateKey,G);
  expect(verifyPassportProof('u1',key,signed,G)).toBe(true);
  expect(verifyPassportProof('u2',key,signed,G)).toBe(false);
  expect(() => signPassportProof(undefined,key,privateKey,G)).toThrow('account id');
});
