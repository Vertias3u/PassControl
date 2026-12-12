import { instanceRootOrigin, loopbackInstanceOrigin } from "./artifact-jwks.mjs";
import { acceptSignature } from "./artifact-policy.mjs";
import { sha256 } from "@noble/hashes/sha256";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { decodeEd25519PublicKey, verifyEd25519Strict } from "./ed25519-verification.mjs";
import { ed25519JwkThumbprint } from "./ed25519-thumbprint.mjs";

export const ROOT_ALG = "SLH-DSA-SHA2-128s"; // draft-ietf-cose-sphincs-plus-11
export const INSTANCE_ALG = "ML-DSA-44";
export const MAX_PASS_CERTIFICATE_CHARS = 16384;
const LEGACY_ALG = "Ed25519";
const CERT_TYPE = "passcontrol-instance-cert+jws";
const PASS_TYPE = "passcontrol-pass+jws";
const CERT_LIFETIME = 400 * 86400;
const PASS_MAX_LIFETIME = 25 * 3600;
const PASS_START_SKEW = 300;
const KEY_BYTES = 32;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
export function passportProofMessage(userId, passportPubkey, audience) {
  return encoder.encode(`passcontrol:passport-proof:v2\n${audience}\n${userId}\n${passportPubkey}`);
}

const invalid = (reason) => ({ ok: false, reason });

export const ALGS = Object.freeze({
  [LEGACY_ALG]: Object.freeze({ publicKeyBytes: 32, signatureBytes: 64, seedBytes: 32 }),
  [INSTANCE_ALG]: Object.freeze({ publicKeyBytes: 1312, signatureBytes: 2420, seedBytes: 32 }),
  [ROOT_ALG]: Object.freeze({ publicKeyBytes: 32, signatureBytes: 7856, seedBytes: 48 }),
});

function algorithmSpec(alg) {
  if (typeof alg !== "string" || !Object.hasOwn(ALGS, alg)) throw new Error("Unknown signature algorithm.");
  return ALGS[alg];
}

// The ACVP harness uses this dispatch for FIPS interfaces outside the protocol.
export function pqPrimitiveFor(alg) {
  algorithmSpec(alg);
  if (alg === INSTANCE_ALG) return ml_dsa44;
  if (alg === ROOT_ALG) return slh_dsa_sha2_128s;
  throw new Error("Ed25519 is verify-only.");
}

const isBytes = (value, length = value?.length) =>
  value instanceof Uint8Array && value.length === length;

export function deriveKeyPair(alg, seed) {
  const primitive = pqPrimitiveFor(alg);
  const { seedBytes } = ALGS[alg];
  if (!isBytes(seed, seedBytes)) throw new Error(`The ${alg} seed must be ${seedBytes} bytes.`);
  return { alg, ...primitive.keygen(seed) };
}

export function sign(alg, secret, message, { deterministic = false } = {}) {
  const primitive = pqPrimitiveFor(alg);
  if (secret?.alg !== alg) throw new Error("The secret key algorithm does not match the signing algorithm.");
  const length = primitive.lengths.secretKey;
  if (!isBytes(secret.secretKey, length)) throw new Error(`The ${alg} secret key must be ${length} bytes.`);
  if (!isBytes(message)) throw new Error("The signing input must be bytes.");
  // Keep hedged signing by default. Public documents that need stable bytes
  // can opt into the algorithm's deterministic mode.
  return primitive.sign(message, secret.secretKey, deterministic ? { extraEntropy: false } : undefined);
}

export function verifySignature(alg, key, message, signature) {
  const { publicKeyBytes, signatureBytes } = algorithmSpec(alg);
  if (key?.alg !== alg || !isBytes(key.publicKey, publicKeyBytes) ||
      !isBytes(signature, signatureBytes) || !isBytes(message)) return false;
  try {
    if (alg === LEGACY_ALG) {
      return verifyEd25519Strict(signature, message, key.publicKey);
    }
    return pqPrimitiveFor(alg).verify(signature, message, key.publicKey);
  } catch {
    return false;
  }
}

export function b64url(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const encodeJson = (value) => b64url(encoder.encode(JSON.stringify(value)));
export const signingInput = (header, payload) => encoder.encode(`${header}.${payload}`);

export function decodeCanonical(value, length) {
  if (typeof value !== "string" || !value) return null;
  if (length !== undefined && value.length !== Math.ceil(length * 4 / 3)) return null;
  if (/[^A-Za-z0-9_-]/.test(value) || value.length % 4 === 1) return null;
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  return b64url(bytes) === value ? bytes : null;
}

function countJsonMembers(value) {
  if (value === null || typeof value !== "object") return 0;
  const children = Object.values(value);
  return children.reduce((count, child) => count + countJsonMembers(child), Array.isArray(value) ? 0 : children.length);
}

export function decodeJson(value) {
  const bytes = decodeCanonical(value);
  if (!bytes) return null;
  const json = utf8.decode(bytes);
  const parsed = JSON.parse(json);
  // Match whole JSON strings so punctuation inside quoted values is ignored.
  // The following colon identifies a member name, including duplicates.
  const members = [...json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter((token) => token[1]).length;
  return members === countJsonMembers(parsed) ? parsed : null;
}

export function exactMembers(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

export function akpThumbprint({ alg, kty, pub }) {
  // RFC 7638 and RFC 9964 order the required AKP members as alg, kty, pub.
  return b64url(sha256(encoder.encode(JSON.stringify({ alg, kty, pub }))));
}

export function rootThumbprint(pub) {
  return akpThumbprint({ alg: ROOT_ALG, kty: "AKP", pub });
}

export function edThumbprint(x) {
  return ed25519JwkThumbprint(x);
}

export function normalizeAnchorIssuer(value) {
  if (typeof value !== "string" || !/^https:\/\//i.test(value)) return loopbackInstanceOrigin(value);
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(url.href)) return null;
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function deriveRoot(seed) {
  const bytes = decodeCanonical(seed, ALGS[ROOT_ALG].seedBytes);
  if (!bytes) throw new Error("The instance root seed must be 48 bytes encoded as unpadded base64url.");
  try {
    return deriveKeyPair(ROOT_ALG, bytes);
  } catch {
    throw new Error("Could not derive the instance root key.");
  } finally {
    bytes.fill(0);
  }
}

export function rootJwk(publicKey) {
  return publicKeyToJwk({ alg: ROOT_ALG, publicKey });
}

export function instanceKeyAlgorithm(use) {
  if (use === "instance") {
    return INSTANCE_ALG;
  }
  if (use === "checkpoint") {
    return ROOT_ALG;
  }
  throw new Error('The key use must be "instance" or "checkpoint".');
}

export function instanceKeyFromSeed(use, seed, { emergency = false } = {}) {
  const alg = emergency && use === "instance" ? ROOT_ALG : instanceKeyAlgorithm(use);
  const { seedBytes } = ALGS[alg];
  const bytes = decodeCanonical(seed, seedBytes);
  if (!bytes) throw new Error(`The ${use} seed must be ${seedBytes} bytes encoded as unpadded base64url.`);
  try {
    const { publicKey, secretKey } = deriveKeyPair(alg, bytes);
    secretKey.fill(0);
    const key = publicKeyToJwk({ alg, publicKey });
    return { key, thumbprint: akpThumbprint(key) };
  } catch {
    throw new Error(`Could not derive the ${use} key.`);
  } finally {
    bytes.fill(0);
  }
}

function checkInstanceJwk(key, use, allowFallback = false) {
  if (use !== "instance" && use !== "checkpoint") throw new Error('The key use must be "instance" or "checkpoint".');
  const alg = use === "checkpoint" || (allowFallback && key?.alg === ROOT_ALG) ? ROOT_ALG : INSTANCE_ALG;
  const publicBytes = ALGS[alg].publicKeyBytes;
  if (!exactMembers(key, ["kty", "alg", "pub"]) || key.kty !== "AKP") {
    throw new Error("Expected a public AKP JWK with kty, alg and pub.");
  }
  if (key.alg !== alg) throw new Error(`The public key algorithm for use "${use}" must be ${alg}.`);
  if (!decodeCanonical(key.pub, publicBytes)) throw new Error(`The public JWK must contain ${publicBytes} bytes encoded as unpadded base64url.`);
}

export function certifyInstanceKey({ issuer, rootSeed, key, use, emergency = false, nbf = Math.floor(Date.now() / 1000) }) {
  const iss = normalizeAnchorIssuer(issuer);
  if (!iss) throw new Error("The issuer must be an HTTPS URL without credentials, query or fragment, or an HTTP loopback origin.");
  if (!Number.isSafeInteger(nbf) || !Number.isSafeInteger(nbf + CERT_LIFETIME)) {
    throw new Error("The validity times must be integer Unix seconds.");
  }
  if (emergency && (use !== "instance" || key?.alg !== ROOT_ALG)) {
    throw new Error("An emergency certificate requires an SLH-DSA instance key.");
  }
  checkInstanceJwk(key, use, emergency);
  const publicJwk = { kty: key.kty, alg: key.alg, pub: key.pub };
  const exp = nbf + CERT_LIFETIME;
  const { publicKey, secretKey } = deriveRoot(rootSeed);
  try {
    const kid = akpThumbprint(publicJwk);
    const rootKid = rootThumbprint(b64url(publicKey));
    if (kid === rootKid) throw new Error("The instance root key cannot be certified as an operational or checkpoint key.");
    const header = encodeJson({ alg: ROOT_ALG, typ: CERT_TYPE, kid: rootKid });
    const payload = encodeJson({ v: 1, iss, key: publicJwk, kid, use, nbf, exp });
    const signature = sign(ROOT_ALG, { alg: ROOT_ALG, secretKey }, signingInput(header, payload));
    return `${header}.${payload}.${b64url(signature)}`;
  } finally {
    secretKey.fill(0);
  }
}

export function verifyInstanceCert(cert, options) {
  const result = verifyInstanceCertificate(cert, options, options?.emergency === true);
  if (result.ok && options?.emergency && (result.claims.use !== "instance" || result.claims.key.alg !== ROOT_ALG)) {
    return invalid("Expected an emergency SLH-DSA instance certificate.");
  }
  return result;
}

function decodeInstanceRoot(rootKey, pin) {
  if (rootKey == null) return null;
  const fields = ["kty", "alg", "pub"];
  if (Object.hasOwn(rootKey, "kid")) {
    if (rootKey.kid !== pin) return null;
    fields.push("kid");
  }
  if (Object.hasOwn(rootKey, "pc_use")) {
    if (rootKey.pc_use !== "root") return null;
    fields.push("pc_use");
  }
  if (!exactMembers(rootKey, fields)) return null;
  const root = jwkToPublicKey(rootKey);
  return root?.alg === ROOT_ALG ? root : null;
}

function verifyInstanceCertificate(cert, options, allowFallback) {
  const { rootKey, rootThumbprint: pin, issuer, use, at } = options ?? {};
  if (!decodeCanonical(pin, KEY_BYTES)) return invalid("Expected a root thumbprint of 43 unpadded base64url characters.");

  try {
    if (typeof cert !== "string") return invalid("Expected a compact JWS certificate.");
    const parts = cert.split(".");
    if (parts.length !== 3) return invalid("Expected a compact JWS certificate with three parts.");
    const [protectedHeader, payload, signature] = parts;
    const header = decodeJson(protectedHeader);
    if (header && Object.hasOwn(header, "crit")) return invalid("The protected header cannot contain crit.");
    if (!exactMembers(header, ["alg", "typ", "kid"])) return invalid("The protected header must contain exactly these members: alg, typ and kid.");
    if (header.typ !== CERT_TYPE) return invalid(`The protected typ must be ${CERT_TYPE}.`);
    if (header.alg !== ROOT_ALG) return invalid(`The protected algorithm must be ${ROOT_ALG}.`);
    if (header.kid !== pin) return invalid("The protected key ID does not match the pinned root thumbprint.");

    const root = decodeInstanceRoot(rootKey, pin);
    if (!root) return invalid("Expected the instance root public JWK.");
    if (rootThumbprint(rootKey.pub) !== pin) return invalid("The instance root public JWK does not match the pinned thumbprint.");

    const claims = decodeJson(payload);
    if (!exactMembers(claims, ["v", "iss", "key", "kid", "use", "nbf", "exp"])) {
      return invalid("The certificate payload must contain exactly these members: v, iss, key, kid, use, nbf and exp.");
    }
    if (claims.v !== 1) return invalid("The certificate version must be 1.");
    if (typeof claims.iss !== "string" || normalizeAnchorIssuer(claims.iss) !== claims.iss) {
      return invalid("The certificate issuer must be a normalized HTTPS URL or an HTTP loopback origin.");
    }
    if (issuer !== undefined && claims.iss !== issuer) return invalid("The certificate issuer does not match the expected issuer.");
    if (use !== undefined && claims.use !== use) return invalid("The certificate use does not match the expected use.");
    try {
      checkInstanceJwk(claims.key, claims.use, allowFallback);
    } catch (error) {
      return invalid(error.message);
    }
    if (claims.kid !== akpThumbprint(claims.key)) return invalid("The certificate key ID does not match the public JWK thumbprint.");
    if (claims.kid === pin) return invalid("The instance root key cannot be certified as an operational or checkpoint key.");
    if (!Number.isSafeInteger(claims.nbf) || !Number.isSafeInteger(claims.exp)) {
      return invalid("The certificate validity times must be integer Unix seconds.");
    }
    if (claims.exp !== claims.nbf + CERT_LIFETIME) return invalid("The certificate must expire 400 days after its start.");
    if (at !== undefined) {
      if (!Number.isSafeInteger(at)) return invalid("The artifact time must be integer Unix seconds.");
      if (at < claims.nbf) return invalid("The certificate is not yet valid at the artifact time.");
      if (at >= claims.exp) return invalid("The certificate has expired at the artifact time.");
    }

    const sig = decodeCanonical(signature, ALGS[ROOT_ALG].signatureBytes);
    if (acceptSignature({ artifact: "certificate", alg: ROOT_ALG }) ||
        !verifySignature(ROOT_ALG, root, signingInput(protectedHeader, payload), sig)) {
      return invalid("The certificate's SLH-DSA signature failed verification.");
    }
    return { ok: true, claims };
  } catch {
    return invalid("Malformed certificate JSON, encoding or signature.");
  }
}

/** Check an operational JWKS entry at the signed artifact time against a pinned root. */
export function acceptInstanceKey(entry, options) {
  if (entry?.pc_use === "root") return invalid("The instance root key cannot sign operational artifacts.");
  if (typeof options?.issuer !== "string") return invalid("An expected issuer is required.");
  if (options.use !== "instance" && options.use !== "checkpoint") return invalid("An expected certificate use is required.");
  if (!Number.isSafeInteger(options.at)) return invalid("The artifact time must be integer Unix seconds.");
  if (entry != null && Object.hasOwn(entry, "use") && entry.use !== "sig") {
    return invalid('The JWKS entry use must be "sig" when present.');
  }
  if (options.use === "checkpoint" ? entry?.pc_use !== "checkpoint" : entry != null && Object.hasOwn(entry, "pc_use")) {
    return invalid("The JWKS entry pc_use does not match the expected use.");
  }
  const result = verifyInstanceCertificate(entry?.pc_cert, options, true);
  if (!result.ok) return result;
  const { key, kid } = result.claims;
  if (entry.kty !== key.kty || entry.alg !== key.alg || entry.pub !== key.pub) {
    return invalid("The certificate public JWK does not match the JWKS entry.");
  }
  if (entry.kid !== kid) return invalid("The certificate key ID does not match the JWKS entry.");
  return result;
}

export function publicKeyToJwk({ alg, publicKey }) {
  const { publicKeyBytes } = algorithmSpec(alg);
  if (!isBytes(publicKey, publicKeyBytes)) throw new Error(`The ${alg} public key must be ${publicKeyBytes} bytes.`);
  const encoded = b64url(publicKey);
  return alg === LEGACY_ALG ? { kty: "OKP", crv: LEGACY_ALG, x: encoded } : { kty: "AKP", alg, pub: encoded };
}

export function jwkToPublicKey(jwk) {
  if (jwk?.kty === "OKP" && jwk.crv === LEGACY_ALG &&
      (!Object.hasOwn(jwk, "alg") || jwk.alg === "EdDSA" || jwk.alg === LEGACY_ALG)) {
    const publicKey = decodeEd25519PublicKey(jwk.x);
    return publicKey && { alg: LEGACY_ALG, publicKey };
  }
  if (jwk?.kty === "AKP" && (jwk.alg === INSTANCE_ALG || jwk.alg === ROOT_ALG)) {
    const publicKey = decodeCanonical(jwk.pub, ALGS[jwk.alg].publicKeyBytes);
    return publicKey && { alg: jwk.alg, publicKey };
  }
  return null;
}

export function jwkThumbprint(jwk) {
  if (!jwkToPublicKey(jwk)) throw new Error("Expected a supported canonical public JWK.");
  return jwk.kty === "AKP" ? akpThumbprint(jwk) : edThumbprint(jwk.x);
}

// Canonical DER for the two fixed-width SPKIs: SEQUENCE, AlgorithmIdentifier
// with absent parameters, and a BIT STRING with zero unused bits.
// RFC 9881 (2.16.840.1.101.3.4.3.17) and RFC 9909 (2.16.840.1.101.3.4.3.20).
const SPKI_PREFIX = {
  [INSTANCE_ALG]: Uint8Array.of(0x30, 0x82, 0x05, 0x32, 0x30, 0x0b, 0x06, 0x09,
    0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x11, 0x03, 0x82, 0x05, 0x21, 0x00),
  [ROOT_ALG]: Uint8Array.of(0x30, 0x30, 0x30, 0x0b, 0x06, 0x09,
    0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x14, 0x03, 0x21, 0x00),
};

function joinBytes(prefix, suffix) {
  const result = new Uint8Array(prefix.length + suffix.length);
  result.set(prefix);
  result.set(suffix, prefix.length);
  return result;
}

export function encodeSpki({ alg, publicKey }) {
  const { publicKeyBytes } = algorithmSpec(alg);
  const prefix = SPKI_PREFIX[alg];
  if (!prefix) throw new Error("Expected a PQ public key for SPKI.");
  if (!isBytes(publicKey, publicKeyBytes)) throw new Error(`The ${alg} public key must be ${publicKeyBytes} bytes.`);
  return joinBytes(prefix, publicKey);
}

export function decodeSpki(der) {
  if (!isBytes(der)) return null;
  for (const [alg, prefix] of Object.entries(SPKI_PREFIX)) {
    if (der.length === prefix.length + ALGS[alg].publicKeyBytes && prefix.every((byte, i) => byte === der[i])) {
      return { alg, publicKey: Uint8Array.from(der.subarray(prefix.length)) };
    }
  }
  return null;
}

export function parsePassportId(id) {
  if (typeof id !== "string") return null;
  const slh = id.startsWith("slh1.");
  const alg = slh ? ROOT_ALG : LEGACY_ALG;
  const publicKey = slh
    ? decodeCanonical(id.slice(5), ALGS[alg].publicKeyBytes)
    : decodeEd25519PublicKey(id);
  return publicKey ? { alg, publicKey } : null;
}

export function formatPassportId(alg, publicKey) {
  if (alg !== LEGACY_ALG && alg !== ROOT_ALG) throw new Error("Unsupported passport algorithm.");
  if (!isBytes(publicKey, ALGS[alg].publicKeyBytes)) throw new Error(`The ${alg} passport public key must be 32 bytes.`);
  return (alg === ROOT_ALG ? "slh1." : "") + b64url(publicKey);
}

export function parsePassId(id) {
  if (typeof id !== "string" || !id.startsWith("pass1.")) return null;
  const thumbprint = id.slice(6);
  return decodeCanonical(thumbprint, 32) ? thumbprint : null;
}

function decodePassJwk(key) {
  return exactMembers(key, ["kty", "alg", "pub"]) && key.alg === INSTANCE_ALG ? jwkToPublicKey(key) : null;
}

export function passIdFor(key) {
  if (!decodePassJwk(key)) throw new Error("Expected a canonical ML-DSA-44 public AKP JWK.");
  return "pass1." + akpThumbprint(key);
}

function passValidityError(nbf, exp) {
  if (!Number.isSafeInteger(nbf) || !Number.isSafeInteger(exp)) return "The validity times must be integer Unix seconds.";
  if (nbf >= exp) return "The certificate start must be before its expiry.";
  if (exp - nbf > PASS_MAX_LIFETIME) return "The certificate lifetime must be at most 25 hours.";
  return null;
}

function isGatewayOrigin(iss) {
  return typeof iss === "string" && instanceRootOrigin(iss) === iss;
}

export function createPassCertificate({ rootSeed, iss, key, nbf, exp = nbf + 86400, expectedPassportId }) {
  if (!isGatewayOrigin(iss)) throw new Error("Expected a canonical gateway origin.");
  const pid = passIdFor(key);
  const reason = passValidityError(nbf, exp);
  if (reason) throw new Error(reason);
  const root = deriveKeyPair(ROOT_ALG, rootSeed);
  try {
    const sub = formatPassportId(ROOT_ALG, root.publicKey);
    if (expectedPassportId !== undefined && sub !== expectedPassportId) {
      throw new Error("The post-quantum passport secret does not match the passport ID.");
    }
    const header = encodeJson({ alg: ROOT_ALG, typ: PASS_TYPE, kid: sub });
    const payload = encodeJson({ v: 1, iss, sub, pid, key: { kty: key.kty, alg: key.alg, pub: key.pub }, nbf, exp, purpose: "agent-pass" });
    return `${header}.${payload}.${b64url(sign(ROOT_ALG, root, signingInput(header, payload)))}`;
  } finally {
    root.secretKey.fill(0);
  }
}

export function verifyPassCertificate(certificate, options) {
  const { iss, now } = options ?? {};
  if (typeof certificate !== "string") return invalid("Expected a compact JWS certificate.");
  if (certificate.length > MAX_PASS_CERTIFICATE_CHARS) return invalid(`The pass certificate must be at most ${MAX_PASS_CERTIFICATE_CHARS} characters.`);
  const parts = certificate.split(".");
  if (parts.length !== 3) return invalid("Expected a compact JWS certificate with three parts.");
  const [protectedHeader, payload, signature] = parts;

  try {
    const header = decodeJson(protectedHeader);
    if (!exactMembers(header, ["alg", "typ", "kid"])) return invalid("The protected header must contain exactly alg, typ and kid.");
    if (header.typ !== PASS_TYPE) return invalid(`The protected typ must be ${PASS_TYPE}.`);
    if (header.alg !== ROOT_ALG) return invalid(`The protected algorithm must be ${ROOT_ALG}.`);

    const claims = decodeJson(payload);
    if (!exactMembers(claims, ["v", "iss", "sub", "pid", "key", "nbf", "exp", "purpose"])) {
      return invalid("The certificate payload must contain exactly v, iss, sub, pid, key, nbf, exp and purpose.");
    }
    if (claims.v !== 1) return invalid("The certificate version must be 1.");
    if (header.kid !== claims.sub) return invalid("The protected key ID must match the passport ID.");
    const root = parsePassportId(claims.sub);
    if (root?.alg !== ROOT_ALG) return invalid("Expected an SLH-DSA passport ID.");
    if (!isGatewayOrigin(iss) || claims.iss !== iss) return invalid("The certificate issuer does not match the expected issuer.");
    if (!decodePassJwk(claims.key)) return invalid("Expected a canonical ML-DSA-44 public AKP JWK.");
    if (claims.pid !== "pass1." + akpThumbprint(claims.key)) return invalid("The pass ID does not match the JWK thumbprint.");

    const reason = passValidityError(claims.nbf, claims.exp);
    if (reason) return invalid(reason);
    if (!Number.isSafeInteger(now)) return invalid("The supplied now must be integer Unix seconds.");
    if (claims.nbf - now > PASS_START_SKEW) return invalid("The certificate start is more than 300 seconds in the future.");
    if (claims.exp <= now) return invalid("The certificate has expired.");
    if (claims.purpose !== "agent-pass") return invalid("The certificate purpose must be agent-pass.");

    const sig = decodeCanonical(signature, ALGS[ROOT_ALG].signatureBytes);
    if (acceptSignature({ artifact: "certificate", alg: ROOT_ALG }) ||
        !verifySignature(ROOT_ALG, root, signingInput(protectedHeader, payload), sig)) {
      return invalid("The certificate's SLH-DSA signature failed verification.");
    }
    return { ok: true, claims };
  } catch {
    return invalid("Malformed certificate JSON, encoding or signature.");
  }
}

/** Authenticate a directory pass at the time its holder signed an artifact. */
export function verifyArtifactPass(record, { issuer, passport, pid, created }) {
  if (!record || typeof record.certificate !== "string" ||
      record.certificate.length > MAX_PASS_CERTIFICATE_CHARS || !Number.isSafeInteger(created)) return null;
  const revokedAt = record.revokedAt;
  if (revokedAt !== null && (!Number.isFinite(revokedAt) || created >= revokedAt)) return null;
  // Certificate verification defaults to live use with an exclusive expiry.
  // Artifact timestamps use an inclusive certificate window.
  try {
    const claims = decodeJson(record.certificate.split(".")[1]);
    if (created < claims.nbf || created > claims.exp) return null;
    const verified = verifyPassCertificate(record.certificate, { iss: issuer, now: Math.min(created, claims.exp - 1) });
    return verified.ok && verified.claims.sub === passport && verified.claims.pid === pid
      ? verified.claims : null;
  } catch {
    return null;
  }
}

const POP_DOMAIN = encoder.encode("passcontrol-pass-pop\0");
const popInput = (certificate) => joinBytes(POP_DOMAIN, sha256(encoder.encode(certificate)));

export function passPop(certificate, secret) {
  if (typeof certificate !== "string") throw new Error("Expected a compact JWS certificate.");
  return b64url(sign(secret.alg, secret, popInput(certificate)));
}

export function verifyPassPop(certificate, pop, options) {
  const rootSignature = decodeCanonical(pop, ALGS[ROOT_ALG].signatureBytes);
  const alg = rootSignature ? ROOT_ALG : INSTANCE_ALG;
  const refusal = acceptSignature({ artifact: "pass_registration", alg });
  if (refusal) return invalid(refusal);
  const result = verifyPassCertificate(certificate, options);
  if (!result.ok) return result;
  const publicKey = rootSignature ? parsePassportId(result.claims.sub) : decodePassJwk(result.claims.key);
  const signature = rootSignature ?? decodeCanonical(pop, ALGS[alg].signatureBytes);
  if (!verifySignature(alg, publicKey, popInput(certificate), signature)) {
    return invalid("The pass proof of possession failed verification.");
  }
  return result;
}

// Body/read-back/JWKS limits are bytes, header/token/receipt lengths are
// characters, and sessionReceipts is a count. null represents a paused feature.
export const SIZE_BUDGETS = Object.freeze({
  challengeBody: Object.freeze({ [INSTANCE_ALG]: 8192, [ROOT_ALG]: 16384 }),
  agentTokenBody: Object.freeze({ [INSTANCE_ALG]: 8192, [ROOT_ALG]: 16384 }),
  delegatedBody: Object.freeze({ [INSTANCE_ALG]: 24576, [ROOT_ALG]: 49152 }),
  delegationLink: Object.freeze({ [INSTANCE_ALG]: 8192, [ROOT_ALG]: 16384 }),
  senderProof: Object.freeze({ [INSTANCE_ALG]: 5120, [ROOT_ALG]: null }),
  requestSignatureHeader: Object.freeze({ [INSTANCE_ALG]: 8192, [ROOT_ALG]: null }),
  passRegistrationBody: Object.freeze({ [INSTANCE_ALG]: 32768, [ROOT_ALG]: 32768 }),
  receiptReadback: Object.freeze({ [INSTANCE_ALG]: 16384, [ROOT_ALG]: 32768 }),
  endingReceipt: Object.freeze({ [INSTANCE_ALG]: 32768, [ROOT_ALG]: 32768 }),
  jwks: Object.freeze({ [INSTANCE_ALG]: 262144, [ROOT_ALG]: 262144 }),
  doorToken: Object.freeze({ [INSTANCE_ALG]: 65536, [ROOT_ALG]: 65536 }),
  sessionReceipts: Object.freeze({ [INSTANCE_ALG]: 800, [ROOT_ALG]: 300 }),
});

export function budgetFor(name, alg) {
  if (!Object.hasOwn(SIZE_BUDGETS, name)) throw new Error("Unknown size budget.");
  algorithmSpec(alg);
  if (alg === LEGACY_ALG) throw new Error("No PQ size budget is defined for Ed25519.");
  return SIZE_BUDGETS[name][alg];
}
