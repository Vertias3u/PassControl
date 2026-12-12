import { ARCHIVE_SEAL_MAX_CHARS, ARCHIVE_SEAL_TYP, validArchiveSealClaims } from "./archive-verification.mjs";
import { instanceRootOrigin } from "./artifact-jwks.mjs";
import { getRandomValues } from "node:crypto";
import { deriveEd25519PublicKey, signEd25519 } from "./ed25519-signing.mjs";
import {
  ALGS, ROOT_ALG, b64url,
  decodeCanonical, deriveRoot, edThumbprint, encodeJson, instanceKeyAlgorithm, instanceKeyFromSeed, normalizeAnchorIssuer,
  rootJwk, rootThumbprint, sign, signingInput,
} from "./pq-core.mjs";

export { certifyInstanceKey, instanceKeyFromSeed, normalizeAnchorIssuer, verifyInstanceCert } from "./pq-core.mjs";

import { ED_ALG, HEADER_TYPE, CLAIMS_TYPE, STATEMENT } from "./pq-anchor-verification.mjs";
export { verifyAnchor } from "./pq-anchor-verification.mjs";

const KEY_BYTES = ALGS[ROOT_ALG].publicKeyBytes;
const ROOT_SEED_BYTES = ALGS[ROOT_ALG].seedBytes;

export function rootFromSeed(seed) {
  const { publicKey, secretKey } = deriveRoot(seed);
  try {
    const root = rootJwk(publicKey);
    return { root, thumbprint: rootThumbprint(root.pub) };
  } finally {
    secretKey.fill(0);
  }
}

/** Offline ceremony. The root is never passed to an operational signer. */
export function signArchiveSeal({ issuer, root, leafCount, cutover, ed25519Kids, rootSeed, pin }) {
  const iss = instanceRootOrigin(issuer);
  const claims = { v: 1, iss, root, leaf_count: leafCount, cutover, ed25519_kids: ed25519Kids };
  if (!validArchiveSealClaims(claims, iss)) throw new Error("Invalid archive seal claims.");
  if (!decodeCanonical(pin, 32)) throw new Error("Set INSTANCE_ROOT_THUMBPRINT to the pinned public root thumbprint.");
  const { publicKey, secretKey } = deriveRoot(rootSeed);
  try {
    const kid = rootThumbprint(rootJwk(publicKey).pub);
    if (kid !== pin) throw new Error("The root seed does not match INSTANCE_ROOT_THUMBPRINT.");
    const header = encodeJson({ alg: ROOT_ALG, typ: ARCHIVE_SEAL_TYP, kid });
    const payload = encodeJson(claims);
    const encodedSignatureLength = Math.ceil(ALGS[ROOT_ALG].signatureBytes * 4 / 3);
    if (header.length + payload.length + encodedSignatureLength + 2 > ARCHIVE_SEAL_MAX_CHARS)
      throw new Error("The archive seal exceeds the verifier's size limit.");
    const signature = sign(ROOT_ALG, { alg: ROOT_ALG, secretKey }, signingInput(header, payload));
    return `${header}.${payload}.${b64url(signature)}`;
  } finally {
    secretKey.fill(0);
  }
}

export function generateRootKey() {
  const bytes = getRandomValues(new Uint8Array(ROOT_SEED_BYTES));
  try {
    const seed = b64url(bytes);
    return { seed, ...rootFromSeed(seed) };
  } finally {
    bytes.fill(0);
  }
}

export function generateInstanceKey(use, { emergency = false } = {}) {
  const { seedBytes } = ALGS[emergency && use === "instance" ? ROOT_ALG : instanceKeyAlgorithm(use)];
  const bytes = getRandomValues(new Uint8Array(seedBytes));
  try {
    const seed = b64url(bytes);
    return { seed, ...instanceKeyFromSeed(use, seed, { emergency }) };
  } finally {
    bytes.fill(0);
  }
}

function decodeInstanceSeed(value) {
  // Match the server's base64/base64url normalisation and padding rules.
  try {
    const base64 = value.trim().replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const decoded = atob(padded);
    if (decoded.length === KEY_BYTES) return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
  } catch {
    // Replace decoder errors with a message that carries no input.
  }
  throw new Error("The instance signing seed must be 32 bytes encoded as base64url or base64.");
}

export function createAnchor({ issuer, rootSeed, ed25519Seed, iat = Math.floor(Date.now() / 1000) }) {
  const iss = normalizeAnchorIssuer(issuer);
  if (!iss) throw new Error("The issuer must be an HTTPS URL without credentials, query or fragment, or an HTTP loopback origin.");
  if (!Number.isSafeInteger(iat)) throw new Error("The issuance time must be integer Unix seconds.");

  const edSecret = decodeInstanceSeed(ed25519Seed);
  try {
    const { publicKey, secretKey } = deriveRoot(rootSeed);
    try {
      const root = rootJwk(publicKey);
      const rootKid = rootThumbprint(root.pub);
      const x = b64url(deriveEd25519PublicKey(edSecret));
      const edKid = edThumbprint(x);
      const payload = encodeJson({
        typ: CLAIMS_TYPE,
        v: 1,
        iss,
        iat,
        root,
        root_thumbprint: rootKid,
        ed25519: { kty: "OKP", crv: "Ed25519", x },
        ed25519_kid: edKid,
        statement: STATEMENT,
      });
      const edHeader = encodeJson({ alg: ED_ALG, kid: edKid, typ: HEADER_TYPE });
      const rootHeader = encodeJson({ alg: ROOT_ALG, kid: rootKid, typ: HEADER_TYPE });
      return {
        payload,
        signatures: [
          { protected: edHeader, signature: b64url(signEd25519(signingInput(edHeader, payload), edSecret)) },
          {
            protected: rootHeader,
            signature: b64url(sign(ROOT_ALG, { alg: ROOT_ALG, secretKey }, signingInput(rootHeader, payload))),
          },
        ],
      };
    } catch {
      throw new Error("Could not sign the anchor.");
    } finally {
      secretKey.fill(0);
    }
  } finally {
    edSecret.fill(0);
  }
}
