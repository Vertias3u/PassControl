import { certifyInstanceKey, instanceKeyFromSeed, rootFromSeed } from "@/cli/pq-root.mjs";
import { bytesToBase64url, utf8ToBytes } from "@/lib/encoding";
import { deriveKeyPair, jwkThumbprint, publicKeyToJwk, ROOT_ALG, sign, type KeyPair } from "@/lib/crypto/pq";

export function signedPqJws(
  key: KeyPair,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): string {
  const part = (value: unknown) => bytesToBase64url(utf8ToBytes(JSON.stringify(value)));
  const input = `${part(header)}.${part(claims)}`;
  return `${input}.${bytesToBase64url(sign(key.alg, key, utf8ToBytes(input)))}`;
}

export function instancePqFixture(issuer: string, nbf: number) {
  const rootSeed = Buffer.alloc(48, 41).toString("base64url");
  const opSeed = Buffer.alloc(32, 42).toString("base64url");
  const root = rootFromSeed(rootSeed);
  const op = instanceKeyFromSeed("instance", opSeed);
  const exp = nbf + 400 * 86_400;
  const pc_cert = certifyInstanceKey({ issuer, rootSeed, key: op.key, use: "instance", nbf });
  const entry = { ...op.key, kid: op.thumbprint, pc_cert };
  const rows = [
    { kid: root.thumbprint, alg: root.root.alg, pub: root.root.pub, use: "root", certificate: null },
    { kid: op.thumbprint, alg: op.key.alg, pub: op.key.pub, use: "instance", nbf, exp,
      retired_at: null, certificate: pc_cert },
  ];
  return { rootSeed, root, opSeed, op, rows, entry, exp };
}

export function slhInstanceFixture(issuer: string, nbf: number, rootSeed: string, use: "instance" | "checkpoint") {
  const root = rootFromSeed(rootSeed);
  const key = deriveKeyPair(ROOT_ALG, new Uint8Array(48).fill(use === "instance" ? 61 : 62));
  const rootKey = deriveKeyPair(ROOT_ALG, Buffer.from(rootSeed, "base64url"));
  const jwk = { ...publicKeyToJwk(key), alg: ROOT_ALG } as typeof root.root;
  const kid = jwkThumbprint(jwk);
  const exp = nbf + 400 * 86_400;
  const pc_cert = signedPqJws(rootKey, {
    alg: ROOT_ALG, typ: "passcontrol-instance-cert+jws", kid: root.thumbprint,
  }, { v: 1, iss: issuer, key: jwk, kid, use, nbf, exp });
  return { signer: { ...key, kid, nbf, exp }, entry: { ...jwk, kid, pc_cert,
    ...(use === "checkpoint" ? { pc_use: use } : {}) } };
}
