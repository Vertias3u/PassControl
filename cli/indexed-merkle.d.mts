export function proofDepth(size: number): number;
export function checkpointLeaf(jws: string): Uint8Array;
export function verifyIndexedMerkleProof(
  leaf: Uint8Array, leafIndex: number, treeSize: number,
  proof: readonly { hash: Uint8Array }[], root: Uint8Array,
): boolean;
