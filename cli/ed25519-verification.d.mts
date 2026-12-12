export function decodeEd25519PublicKey(value: unknown): Uint8Array | null;
export function decodeEd25519Signature(value: unknown): Uint8Array | null;
export function decodeAgentWireBase64(value: unknown, expectedBytes?: number): Uint8Array | null;
export function decodePassportIdForWorkspaceRestore(value: unknown): Uint8Array | null;
export function verifyEd25519Zip215False(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
export function verifyEd25519Strict(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
export function verifyEd25519WithCanonicalPublicKey(signature: Uint8Array, message: Uint8Array, x: unknown): boolean;
