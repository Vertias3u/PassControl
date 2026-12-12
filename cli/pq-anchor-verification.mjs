import { acceptSignature } from "./artifact-policy.mjs";
import { decodeEd25519PublicKey, decodeEd25519Signature, verifyEd25519Zip215False } from "./ed25519-verification.mjs";
import { ALGS, ROOT_ALG, decodeCanonical, decodeJson, edThumbprint, exactMembers, normalizeAnchorIssuer,
  rootThumbprint, signingInput, verifySignature } from "./pq-core.mjs";

export const ED_ALG = "EdDSA";
export const HEADER_TYPE = "passcontrol-pq-anchor+jws";
export const CLAIMS_TYPE = "passcontrol-pq-root-anchor";
export const STATEMENT = "The Ed25519 key ed25519_kid, which signs this issuer's receipts, names root as this issuer's post-quantum instance root.";
const KEY_BYTES = ALGS[ROOT_ALG].publicKeyBytes;

const invalid = (reason) => ({ ok: false, reason });

// Without the issuer's published key list an anchor proves only that it agrees
// with itself: anyone can make a self-consistent anchor that NAMES an issuer using
// keys they generated. So a caller must either supply that issuer's JWKS or say
// `offline: true` explicitly, and the result says which one it got.
export function verifyAnchor(anchor, options = {}) {
  const hasJwks = Object.hasOwn(options, "jwks");
  const offline = options.offline === true;
  if (hasJwks === offline) {
    return invalid(hasJwks
      ? "Pass the issuer's JWKS or offline, not both."
      : "No issuer key list was supplied, so this cannot show the anchor came from its issuer. Pass the issuer's JWKS, or offline: true to check internal consistency only.");
  }
  try {
    if (!exactMembers(anchor, ["payload", "signatures"]) ||
        !Array.isArray(anchor.signatures) || anchor.signatures.length !== 2) {
      return invalid("Expected a JWS payload and two signatures.");
    }

    // Both the payload and each protected header require unique JSON members.
    const claims = decodeJson(anchor.payload);
    if (!exactMembers(claims, ["typ", "v", "iss", "iat", "root", "root_thumbprint", "ed25519", "ed25519_kid", "statement"]) ||
        claims.typ !== CLAIMS_TYPE || claims.v !== 1 || claims.statement !== STATEMENT ||
        !Number.isSafeInteger(claims.iat) || typeof claims.iss !== "string" ||
        normalizeAnchorIssuer(claims.iss) !== claims.iss) {
      return invalid("The anchor claims have an invalid format.");
    }

    const { root, ed25519: edKey } = claims;
    const rootPublic = exactMembers(root, ["kty", "alg", "pub"]) && root.kty === "AKP" && root.alg === ROOT_ALG
      ? decodeCanonical(root.pub, KEY_BYTES) : null;
    const edPublic = exactMembers(edKey, ["kty", "crv", "x"]) && edKey.kty === "OKP" && edKey.crv === "Ed25519"
      ? decodeEd25519PublicKey(edKey.x) : null;
    if (!rootPublic || claims.root_thumbprint !== rootThumbprint(root.pub)) {
      return invalid("The instance root key and thumbprint do not match.");
    }
    if (!edPublic || claims.ed25519_kid !== edThumbprint(edKey.x)) {
      return invalid("The Ed25519 public key and key ID do not match.");
    }

    const headers = new Map();
    for (const entry of anchor.signatures) {
      if (!exactMembers(entry, ["protected", "signature"])) return invalid("Invalid JWS signature entry.");
      const header = decodeJson(entry.protected);
      if (!exactMembers(header, ["alg", "kid", "typ"]) || header.typ !== HEADER_TYPE ||
          (header.alg !== ED_ALG && header.alg !== ROOT_ALG) || headers.has(header.alg)) {
        return invalid("Invalid JWS protected header. Expected one signature for each algorithm.");
      }
      headers.set(header.alg, { ...entry, kid: header.kid });
    }

    const ed = headers.get(ED_ALG);
    const slh = headers.get(ROOT_ALG);
    if (ed.kid !== claims.ed25519_kid || slh.kid !== claims.root_thumbprint) {
      return invalid("The protected key IDs do not match the anchor claims.");
    }
    const edSig = decodeEd25519Signature(ed.signature);
    const slhSig = decodeCanonical(slh.signature, ALGS[ROOT_ALG].signatureBytes);
    if (acceptSignature({ artifact: "anchor", alg: "EdDSA" }) || !edSig || !verifyEd25519Zip215False(edSig, signingInput(ed.protected, anchor.payload), edPublic)) {
      return invalid("The Ed25519 signature failed verification.");
    }
    if (acceptSignature({ artifact: "anchor", alg: ROOT_ALG }) || !verifySignature(ROOT_ALG, { alg: ROOT_ALG, publicKey: rootPublic }, signingInput(slh.protected, anchor.payload), slhSig)) {
      return invalid("The SLH-DSA signature failed verification.");
    }

    if (hasJwks) {
      const keys = options.jwks?.keys;
      if (!Array.isArray(keys) || !keys.some((key) =>
        key?.kid === ed.kid && key.kty === "OKP" && key.crv === "Ed25519" && key.x === edKey.x
      )) {
        return invalid("The Ed25519 key does not match the supplied JWKS.");
      }
    }
    return { ok: true, claims, issuerBound: hasJwks };
  } catch {
    return invalid("Malformed anchor JSON, encoding or signature.");
  }
}
