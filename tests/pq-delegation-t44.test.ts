import { describe, expect, it, vi } from "vitest";
import { checkDelegationChain, createDelegationLink, generateWorkerKey } from "@/cli/delegation.mjs";
import { createPassCertificate, deriveKeyPair, formatPassportId, INSTANCE_ALG, passIdFor, publicKeyToJwk, ROOT_ALG } from "@/cli/pq-core.mjs";
import { caseRevocation, passCases } from "./support/t44-cases";
import { verifyDelegationChain } from "@/lib/delegation/chain";

const now = 1_800_000_000;
const audience = "https://gateway.example";
const seed = new Uint8Array(48).fill(1);
const root = deriveKeyPair(ROOT_ALG, seed);
const passportId = formatPassportId(ROOT_ALG, root.publicKey);
const workerSeed = new Uint8Array(48).fill(2);
const worker = formatPassportId(ROOT_ALG, deriveKeyPair(ROOT_ALG, workerSeed).publicKey);
const key = deriveKeyPair(INSTANCE_ALG, new Uint8Array(32).fill(3));
const jwk = publicKeyToJwk(key);
const pass = { key, pid: passIdFor(jwk), nbf: now - 60, exp: now + 60 };
const certificate = createPassCertificate({ rootSeed: seed, iss: audience, key: jwk, nbf: pass.nbf, exp: pass.exp });
const scope = [{ provider: "openai", models: ["gpt-4o"] }];

const expired = createPassCertificate({ rootSeed: seed, iss: audience, key: jwk, nbf: now - 60, exp: now - 1 });
const foreign = createPassCertificate({ rootSeed: workerSeed, iss: audience, key: jwk, nbf: pass.nbf, exp: pass.exp });

describe("boarding-pass delegation verifier parity", () => {
  it.each(passCases.filter(row => row.artifact !== "request"))("$name", ({ name, ok }) => {
    const signedPass = name === "wrong pass ID" ? { ...pass, pid: "pass1." + "A".repeat(43) } : pass;
    const link = createDelegationLink({ pass: signedPass, signerKeyId: passportId, workerPublicKey: worker,
      audience, scope, capMicrocents: 0, ttlSeconds: name === "link outlives signing pass" ? 61 : 30,
      unchecked: name === "link outlives signing pass", nowMs: now * 1000 });
    const chain = [link];
    if (name === "excess padding") chain[0] += "=";
    if (name === "oversized artifact") chain[0] = "x".repeat(16385);
    if (name === "mixed legacy and PQ links") {
      const legacy = generateWorkerKey();
      chain.push(createDelegationLink({ signerPrivateKey: legacy.privateKey, workerPublicKey: legacy.publicKey,
        parentChain: [link], audience, scope, capMicrocents: 0, ttlSeconds: 30, unchecked: true, nowMs: now * 1000 }));
    }
    const input = { chain, audience, nowSeconds: name === "expired link" ? now + 31 : now,
      passes: new Map([[signedPass.pid, {
        certificate: name === "expired pass" ? expired : name === "pass from another passport" ? foreign : certificate,
        revokedAt: caseRevocation(name, now),
      }]]) };
    expect(checkDelegationChain({ ...input, rootPassportId: passportId }).ok).toBe(ok);
    expect(verifyDelegationChain({ ...input,
      root: { passportId, scope, expiresAtSeconds: null } }).ok).toBe(ok);
  });
});

it("clamps a newly signed link to the boarding pass expiry", () => {
  const link = createDelegationLink({
    pass, signerKeyId: passportId, workerPublicKey: worker, audience, scope,
    capMicrocents: 0, ttlSeconds: 100, nowMs: now * 1000,
  });
  const result = checkDelegationChain({
    chain: [link], rootPassportId: passportId, audience, nowSeconds: now,
    passes: new Map([[pass.pid, { certificate, revokedAt: null }]]),
  });
  expect(result).toMatchObject({ ok: true, leaf: { pid: pass.pid, exp: pass.exp } });
});

it("refuses mixing boarding-pass links and emergency root links in both modes", () => {
  const options = { audience, scope, capMicrocents: 0, ttlSeconds: 30, nowMs: now * 1000 };
  const boardingLink = createDelegationLink({ ...options, pass, signerKeyId: passportId, workerPublicKey: worker });
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  try {
    const workerRoot = deriveKeyPair(ROOT_ALG, workerSeed);
    const rootLink = createDelegationLink({ ...options, root: workerRoot, workerPublicKey: passportId,
      parentChain: [boardingLink], unchecked: true });
    const input = {
      chain: [boardingLink, rootLink], rootPassportId: passportId, audience, nowSeconds: now,
      passes: new Map([[pass.pid, { certificate, revokedAt: null }]]),
    };
    expect(checkDelegationChain(input)).toMatchObject({ ok: false, reason: "signature" });
    vi.stubEnv("LATTICE_SIGNATURES", undefined);
    expect(checkDelegationChain(input)).toMatchObject({ ok: false, reason: "signature" });
  } finally { vi.unstubAllEnvs(); }
});
