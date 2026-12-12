export function signEd25519(message: Uint8Array, seed: Uint8Array): Uint8Array;
export function deriveEd25519PublicKey(seed: Uint8Array): Uint8Array;
export function randomEd25519Seed(): Uint8Array;
export function signPassportChallenge(payloadBytes: Uint8Array, seed: Uint8Array): Uint8Array;
export function passportProofMessage(userId: string, passportPubkey: string, audience: string): Uint8Array;
export function signPassportProofMessage(userId: string, passportPubkey: string, audience: string, seed: Uint8Array): Uint8Array;
