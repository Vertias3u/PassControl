import { createPrivateKey, sign as nativeSign } from "node:crypto";
import { bytesToBase64url, utf8ToBytes } from "@/lib/encoding";
import { instanceIssuer } from "./instanceKey";
import { loadInstancePqKeys } from "./instanceKeysPq";
import { ALGS, ROOT_ALG, decodeCanonical, deriveKeyPair, publicKeyToJwk, sign } from "./pq";

type CheckpointClaims = {
  v: 1;
  iss: string;
  seq: number;
  prev: string | null;
  tree_size: number;
  root: string;
  covered_until: number;
  built_at: number;
};

// RFC 9909 PKCS#8 prefix for id-slh-dsa-sha2-128s with a 64-byte raw
// private key (SK.seed || SK.prf || PK.seed || PK.root).
const PKCS8_PREFIX = Buffer.from("3052020100300b06096086480165030403140440", "hex");

export async function signCheckpoint(claims: CheckpointClaims): Promise<string> {
  const raw = process.env.CHECKPOINT_SIGNING_KEY;
  const { checkpoint, checkpointWindow } = await loadInstancePqKeys();
  const at = claims.built_at;
  if (!raw || !checkpoint || !checkpointWindow || claims.iss !== instanceIssuer() ||
      at < checkpointWindow.nbf || at >= checkpointWindow.exp) {
    throw new Error("No certified checkpoint signing key for the build time");
  }

  const seed = decodeCanonical(raw, ALGS[ROOT_ALG].seedBytes);
  if (!seed) throw new Error("Invalid checkpoint signing seed");
  try {
    const key = deriveKeyPair(ROOT_ALG, seed);
    try {
      if (publicKeyToJwk(key).pub !== checkpoint.pub) throw new Error("Checkpoint key mismatch");
      const encode = (value: object) => bytesToBase64url(utf8ToBytes(JSON.stringify(value)));
      const input = `${encode({ alg: ROOT_ALG, typ: "passcontrol-checkpoint+jws", kid: checkpoint.kid })}.${encode(claims)}`;
      const message = utf8ToBytes(input);
      const der = Buffer.concat([PKCS8_PREFIX, key.secretKey]);
      try {
        const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
        return `${input}.${bytesToBase64url(nativeSign(null, message, privateKey))}`;
      } catch {
        // Older OpenSSL runtimes can still sign with the registry's noble implementation.
        return `${input}.${bytesToBase64url(sign(ROOT_ALG, key, message))}`;
      } finally {
        der.fill(0);
      }
    } finally {
      key.secretKey.fill(0);
    }
  } finally {
    seed.fill(0);
  }
}
