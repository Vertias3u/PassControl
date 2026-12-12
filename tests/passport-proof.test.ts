import { describe, expect, it, vi } from 'vitest';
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

import { signPassportProof } from '../cli/passport-proof.mjs';
it('the CLI requires an account and refuses a retired passport before signing', () => {
  expect(() => signPassportProof(undefined as never, key, privateKey as never, G)).toThrow('account id');
  expect(() => signPassportProof('u1', key, privateKey as never, G)).toThrow(/Ed25519 passports are retired/);
});

it.each([
  ['identity', 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
  ['all zero', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
  ['non-point', 'AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
])('rejects the %s passport before signature verification', (_, passport) => {
  const verify = vi.spyOn(ed25519, 'verify');
  try {
    expect(verifyPassportProof('u1', passport, proof, G)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
  } finally {
    verify.mockRestore();
  }
});

import { ROOT_ALG, deriveKeyPair, formatPassportId, sign } from '@/lib/crypto/pq';
import { bytesToBase64url } from '@/lib/encoding';
import { validateAgentInput } from '@/lib/validate';

it('validates a PQ passport and verifies its account- and origin-bound SLH-DSA ownership proof', () => {
  const root = deriveKeyPair(ROOT_ALG, new Uint8Array(48).fill(17));
  const passport = formatPassportId(root.alg, root.publicKey);
  const proof = bytesToBase64url(sign(root.alg, root, passportProofMessage('u1', passport, G)));
  expect(validateAgentInput({ name: 'PQ agent', passportPubkey: passport, scopes: [] }).passportPubkey).toBe(passport);
  expect(verifyPassportProof('u1', passport, proof, G)).toBe(true);
  for (const [user, audience, signature] of [['u2', G, proof], ['u1', 'https://other.example', proof], ['u1', G, proof + '=']] as const) {
    expect(verifyPassportProof(user, passport, signature, audience)).toBe(false);
  }
}, 30_000);

it.each(['', 'pc_slh1_'])('signs a post-quantum ownership proof with root secret label %j', (label) => {
  const seed = new Uint8Array(48).fill(18);
  const root = deriveKeyPair(ROOT_ALG, seed);
  const passport = formatPassportId(root.alg, root.publicKey);
  const proof = signPassportProof('u1', passport, label + bytesToBase64url(seed), G);
  expect(verifyPassportProof('u1', passport, proof, G)).toBe(true);
  expect(verifyPassportProof('u2', passport, proof, G)).toBe(false);
}, 30_000);

it("refuses a legacy registration proof in the emergency", () => {
  const identity = ed25519.getPublicKey(new Uint8Array(32).fill(5));
  const passport = Buffer.from(identity).toString("base64url");
  const issuer = "https://gateway.example";
  const signed = Buffer.from(ed25519.sign(passportProofMessage("account", passport, issuer), new Uint8Array(32).fill(5))).toString("base64url");
  expect(verifyPassportProof("account", passport, signed, issuer)).toBe(true);
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  try {
    expect(verifyPassportProof("account", passport, signed, issuer)).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});
