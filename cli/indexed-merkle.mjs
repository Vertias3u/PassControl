import { sha256 } from "@noble/hashes/sha256";

export function checkpointLeaf(jws) {
  const bytes = new TextEncoder().encode(jws);
  const input = new Uint8Array(1 + bytes.length);
  input.set(bytes, 1);
  return sha256(input);
}

function parent(left, right) {
  const input = new Uint8Array(65);
  input[0] = 1;
  input.set(left, 1);
  input.set(right, 33);
  return sha256(input);
}

/** Exact ceil(log2(size)) throughout the safe integer range. */
export function proofDepth(size) {
  return size === 1 ? 0 : (size - 1).toString(2).length;
}

/** The index and width determine which siblings exist and where they go. */
export function verifyIndexedMerkleProof(leaf, leafIndex, treeSize, proof, root) {
  if (!Number.isSafeInteger(treeSize) || !Number.isSafeInteger(leafIndex) ||
      leafIndex < 0 || leafIndex >= treeSize ||
      !(leaf instanceof Uint8Array) || leaf.length !== 32 || !(root instanceof Uint8Array) || root.length !== 32 ||
      !Array.isArray(proof) || proof.length > proofDepth(treeSize)) return false;

  let node = leaf;
  let step = 0;
  let at = leafIndex;
  let width = treeSize;
  while (width > 1) {
    const isRight = at % 2 === 1;
    if (isRight || at + 1 < width) {
      const sibling = proof[step++]?.hash;
      if (!(sibling instanceof Uint8Array) || sibling.length !== 32) return false;
      node = isRight ? parent(sibling, node) : parent(node, sibling);
    }
    at = Math.floor(at / 2);
    width = Math.ceil(width / 2);
  }
  return step === proof.length && node.every((byte, index) => byte === root[index]);
}
