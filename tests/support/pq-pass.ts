import { sha256 } from "@noble/hashes/sha256";
import { deriveKeyPair, formatPassportId, passIdFor, publicKeyToJwk, sign } from "@/lib/crypto/pq";
import { bytesToBase64url, utf8ToBytes } from "@/lib/encoding";

export function pqPass(tag = 7) {
  const rootSeed = new Uint8Array(48).fill(tag);
  const root = deriveKeyPair("SLH-DSA-SHA2-128s", rootSeed);
  const key = deriveKeyPair("ML-DSA-44", new Uint8Array(32).fill(tag));
  const jwk = publicKeyToJwk(key);
  const passportId = formatPassportId(root.alg, root.publicKey);
  const pid = passIdFor(jwk);
  const signBytes = (bytes: Uint8Array) => bytesToBase64url(sign(key.alg, key, bytes));
  return { rootSeed, passportId, pid, key, jwk, signBytes };
}

export const testPass = pqPass();
export const testPassBinding = {
  passportId: testPass.passportId, pid: testPass.pid, expiresAt: 4_000_000_000,
};

export function pqSenderProof(
  visa: string,
  method: string,
  url: string,
  pass = testPass,
  fields: Record<string, unknown> = {},
) {
  const target = new URL(url);
  const bytes = utf8ToBytes(JSON.stringify({
    htm: method, htu: `${target.origin}${target.pathname}`, iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomUUID(), vh: bytesToBase64url(sha256(utf8ToBytes(visa))), ...fields,
  }));
  return `${bytesToBase64url(bytes)}.${pass.signBytes(bytes)}`;
}

export function pqChallenge(fields: Record<string, unknown> = {}, pass = testPass) {
  const bytes = utf8ToBytes(JSON.stringify({
    passport_id: pass.passportId, pass_id: pass.pid, ts: Date.now(),
    nonce: crypto.randomUUID(), purpose: "challenge", ...fields,
  }));
  return { payload: bytesToBase64url(bytes), signature: pass.signBytes(bytes) };
}

/** A PostgREST pass query fixture for route tests that focus on other gates. */
export function passQuery(...passes: (ReturnType<typeof pqPass> & { certificate?: string })[]) {
  const filters = new Map<string, unknown>();
  const query = {
    select: () => query,
    eq: (field: string, value: unknown) => { filters.set(field, value); return query; },
    maybeSingle: async () => {
      const pass = passes.find(p => p.pid === filters.get("pid"));
      return { data: pass ? { pub: pass.jwk.pub,
        nbf: new Date(Date.now() - 3_600_000).toISOString(),
        exp: new Date(Date.now() + 3_600_000).toISOString(), certificate: pass.certificate, pass_revocations: [],
      } : null, error: null };
    },
  };
  return query;
}
