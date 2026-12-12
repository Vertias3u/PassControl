import { latticeSignaturesRefused } from "@/lib/crypto/registry";
import { instanceIssuer, loadInstanceSigner, type InstanceSigner } from "./instanceKey";
import { instancePqConfigured, loadInstancePqKeys } from "./instanceKeysPq";
import { signCompactJws } from "./jws";
import { ALGS, decodeCanonical, deriveKeyPair, publicKeyToJwk, sign, type KeyPair } from "./pq";
import { bytesToBase64url, utf8ToBytes } from "../encoding";

export type InstanceArtifactSigner =
  | (InstanceSigner & { alg: "EdDSA" })
  | (KeyPair & { kid: string; nbf: number; exp: number });

let operationalCache: { raw: string; key: KeyPair } | undefined;

/** The unconfigured path preserves synchronous legacy signing. */
export function loadInstanceArtifactSigner(): InstanceArtifactSigner | null | Promise<InstanceArtifactSigner | null> {
  const emergency = latticeSignaturesRefused();
  if (emergency || instancePqConfigured()) return loadCertifiedSigner(emergency);
  const signer = loadInstanceSigner();
  return signer && { ...signer, alg: "EdDSA" };
}

async function loadCertifiedSigner(emergency: boolean): Promise<InstanceArtifactSigner | null> {
  try {
    const raw = emergency ? process.env.INSTANCE_PQ_EMERGENCY_SIGNING_KEY : process.env.INSTANCE_PQ_SIGNING_KEY;
    if (!raw) return null;
    const keys = await loadInstancePqKeys();
    const operational = emergency ? keys.emergencyOperational : keys.operational;
    const operationalWindow = emergency ? keys.emergencyOperationalWindow : keys.operationalWindow;
    if (!operational || !operationalWindow) return null;
    const { alg, kid, pub } = operational;
    if (operationalCache?.raw !== raw || operationalCache.key.alg !== alg) {
      const seed = decodeCanonical(raw, ALGS[alg].seedBytes);
      if (!seed) return null;
      try {
        operationalCache = { raw, key: deriveKeyPair(alg, seed) };
      } finally {
        seed.fill(0);
      }
    }
    const key = operationalCache.key;
    const jwk = publicKeyToJwk(key);
    if (!("pub" in jwk) || jwk.pub !== pub) return null;
    return { ...key, kid, ...operationalWindow };
  } catch {
    return null;
  }
}

/** The Ed25519 serializer is kept intact for byte-for-byte compatibility. */
export function signInstanceArtifact(
  signer: InstanceArtifactSigner,
  typ: string,
  claims: Record<string, unknown>,
  options?: { deterministic?: boolean },
): string {
  if (latticeSignaturesRefused() && signer.alg !== "SLH-DSA-SHA2-128s") {
    throw new Error("Emergency instance signing requires an SLH-DSA operational key.");
  }
  const issuer = instanceIssuer();
  if (!issuer || claims.iss == null) throw new Error("Instance issuer is required to sign an artifact");
  if (signer.alg === "EdDSA") return signCompactJws({ typ, claims, kid: signer.kid, seed: signer.seed });
  const iat = claims.iat as number;
  if (!Number.isSafeInteger(iat) || iat < signer.nbf || iat >= signer.exp || claims.iss !== issuer) {
    throw new Error("Instance certificate does not cover this artifact");
  }
  const encode = (value: unknown) => bytesToBase64url(utf8ToBytes(JSON.stringify(value)));
  const input = `${encode({ alg: signer.alg, typ, kid: signer.kid })}.${encode(claims)}`;
  return `${input}.${bytesToBase64url(sign(signer.alg, signer, utf8ToBytes(input), options))}`;
}
