import type { ArchiveSealClaims } from "@/cli/archive-verification.mjs";
import { acceptCompactSignature, MANDATE_VERSION, type ArtifactVersion } from "@/cli/artifact-policy.mjs";
import { decodeJson, exactMembers } from "@/cli/pq-core.mjs";
import { utf8ToBytes } from "../../encoding";
import { verifyCompactJws, type VerifiedJws } from "../jws";
import { ALGS, ROOT_ALG, acceptInstanceKey, decodeCanonical, jwkToPublicKey, verifySignature as verifyPqSignature,
  type InstanceJwk, type RootJwk } from "../pq";

export type InstanceArtifactTrust = {
  legacy: readonly { kid?: string; publicKey: Uint8Array }[];
  pqUnavailable?: boolean;
  archive?: ArchiveSealClaims;
  archiveUnavailable?: boolean;
  pq?: {
    issuer: string;
    rootKey: RootJwk;
    rootThumbprint: string;
    keys: readonly (InstanceJwk & { kid: string; pc_cert: string; pc_use?: string; retiredAt?: number })[];
  };
};

export function decodeInstanceArtifact(token: string): VerifiedJws | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return null;
    const header = decodeJson(parts[0]);
    const claims = decodeJson(parts[1]);
    if (!isRecord(header) || !isRecord(claims)) return null;
    return { header, claims };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Verify against the server’s locally configured instance trust. */
export function verifyInstanceArtifact(
  token: string,
  trust: InstanceArtifactTrust,
  profile: {
    typ: string;
    version: "ver" | "v" | "vct";
    legacy: readonly (number | string)[];
    pq: number | string;
    expectedIssuer?: string;
    wire?: ArtifactVersion;
  },
): VerifiedJws | null {
  const decoded = decodeInstanceArtifact(token);
  if (!decoded) return null;
  const { header, claims } = decoded;
  if (header.typ !== profile.typ || typeof header.kid !== "string" || !header.kid ||
      ["crit", "b64", "jku", "x5u"].some(name => Object.hasOwn(header, name))) return null;
  const version = claims[profile.version];
  const wireProfile = profile.wire ?? (profile.version === "vct" ? MANDATE_VERSION
    : { claim: profile.version, max: Number(profile.pq) });
  if (header.alg === "EdDSA" && trust.archiveUnavailable) return null;
  if (acceptCompactSignature(header, claims, wireProfile, {
    cutover: claims.iss === trust.archive?.iss ? trust.archive?.cutover : undefined,
  })) return null;
  if (profile.legacy.some(old => old === version)) {
    if (profile.expectedIssuer !== undefined && claims.iss !== profile.expectedIssuer) return null;
    const key = trust.legacy.find(key => (!key.kid || key.kid === header.kid) &&
      verifyCompactJws(token, key.publicKey, { typ: profile.typ }));
    return key ? decoded : null;
  }
  const pq = trust.pq;
  const alg = header.alg;
  const iat = claims.iat as number;
  if (version !== profile.pq || !pq || claims.iss !== pq.issuer ||
      (profile.expectedIssuer !== undefined && claims.iss !== profile.expectedIssuer) ||
      !exactMembers(header, ["alg", "typ", "kid"]) ||
      (alg !== "ML-DSA-44" && alg !== ROOT_ALG) || !Number.isSafeInteger(iat)) return null;
  const entry = pq.keys.find(key => key.kid === header.kid && key.alg === alg);
  if (!entry || (entry.retiredAt !== undefined && iat > entry.retiredAt) ||
      !acceptInstanceKey(entry, { ...pq, use: "instance", at: iat }).ok) return null;
  const key = jwkToPublicKey(entry);
  const lastDot = token.lastIndexOf(".");
  const signature = decodeCanonical(token.slice(lastDot + 1), ALGS[alg].signatureBytes);
  if (!key || !signature || !verifyPqSignature(alg, key, utf8ToBytes(token.slice(0, lastDot)), signature)) return null;
  return decoded;
}
