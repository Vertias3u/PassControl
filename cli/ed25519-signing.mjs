import { ed25519 } from "@noble/curves/ed25519";
import { passportProofMessage } from "./pq-core.mjs";

export { passportProofMessage };

export function signEd25519(message, seed) {
  return ed25519.sign(message, seed);
}

export function deriveEd25519PublicKey(seed) {
  return ed25519.getPublicKey(seed);
}

export function randomEd25519Seed() {
  return ed25519.utils.randomPrivateKey();
}

/** Sign the exact payload bytes sent to the challenge or agent-token endpoint. */
export function signPassportChallenge(payloadBytes, seed) {
  return signEd25519(payloadBytes, seed);
}

export function signPassportProofMessage(userId, passportPubkey, audience, seed) {
  return signEd25519(passportProofMessage(userId, passportPubkey, audience), seed);
}
