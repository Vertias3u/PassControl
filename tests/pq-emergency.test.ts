import { afterEach, describe, expect, it, vi } from "vitest";
import * as registry from "@/lib/crypto/registry";
import { verifySenderProof } from "@/lib/auth/visa";
import { verifyAgentRequest } from "@/sdk/agent-request";
import { loadInstanceArtifactSigner } from "@/lib/crypto/instance-artifact-signer";
import { AGENT_TOKEN_VERSION, CRL_VERSION, MANDATE_VERSION, RECEIPT_VERSION } from "@/cli/artifact-policy.mjs";

afterEach(() => vi.unstubAllEnvs());

describe("lattice emergency", () => {
  it("accepts only unset and refuse at first read", () => {
    vi.stubEnv("LATTICE_SIGNATURES", undefined);
    expect(registry.latticeSignaturesRefused()).toBe(false);
    vi.stubEnv("LATTICE_SIGNATURES", "refuse");
    expect(registry.latticeSignaturesRefused()).toBe(true);
    for (const invalid of ["", "REFUSE", "refues"]) {
      vi.stubEnv("LATTICE_SIGNATURES", invalid);
      expect(() => registry.latticeSignaturesRefused()).toThrow("LATTICE_SIGNATURES");
    }
  });

  it("pauses sender proofs and request signatures before key or replay reads", async () => {
    vi.stubEnv("LATTICE_SIGNATURES", "refuse");
    expect(verifySenderProof({
      proof: null, method: "POST", url: "https://example.test/", visa: "", passPublicKey: new Uint8Array(),
    })).toEqual({ ok: false, reason: "lattice_signatures_refused" });
    const transport = vi.fn();
    const result = await verifyAgentRequest(new Request("https://example.test"), { fetch: transport });
    expect(result).toMatchObject({ ok: false, reason: "lattice_signatures_refused", message: expect.stringMatching(/paused/i) });
    expect(transport).not.toHaveBeenCalled();
  });

  it("refuses lattice-signed receipts and accepts the SLH receipt wire version", () => {
    const artifact = RECEIPT_VERSION;
    const alg = "ML-DSA-44";
    vi.stubEnv("LATTICE_SIGNATURES", undefined);
    expect(registry.acceptSignature({ artifact, alg, version: 6 })).toBeNull();
    vi.stubEnv("LATTICE_SIGNATURES", "refuse");
    expect(registry.acceptSignature({ artifact, alg, version: 6 })).toBe("lattice_signatures_refused");
    expect(registry.acceptSignature({ artifact, alg: "SLH-DSA-SHA2-128s", version: 6 })).toBeNull();
  });

  it("refuses to load a legacy signer when the emergency seed is absent", async () => {
    vi.stubEnv("LATTICE_SIGNATURES", "refuse");
    vi.stubEnv("INSTANCE_PQ_EMERGENCY_SIGNING_KEY", undefined);
    vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", undefined);
    vi.stubEnv("INSTANCE_ROOT_THUMBPRINT", undefined);
    vi.stubEnv("CHECKPOINT_SIGNING_KEY", undefined);
    vi.stubEnv("INSTANCE_SIGNING_KEY", Buffer.alloc(32, 1).toString("base64url"));
    expect(await loadInstanceArtifactSigner()).toBeNull();
  });
});

describe("legacy lifetime policy", () => {
  it.each([
    [AGENT_TOKEN_VERSION, 1, 900],
    [CRL_VERSION, 1, 300],
    [MANDATE_VERSION, "eu.vertias.passcontrol.mandate.act.1", 604800],
    ["delegation_link", undefined, 86400],
    ["sender_proof", undefined, 30],
    ["request_signature", undefined, 300],
  ] as const)("uses the live lifetime for %j", (artifact, version, lifetime) => {
    const cutover = 1000;
    vi.stubEnv("LATTICE_SIGNATURES", undefined);
    const input = { artifact, version, alg: "EdDSA", iat: cutover + lifetime };
    expect(registry.acceptSignature({ ...input, policy: { cutover } })).toBeNull();
    expect(registry.acceptSignature({ ...input, iat: input.iat + 1, policy: { cutover } })).toBe("legacy_after_cutover");
    expect(registry.acceptSignature(input)).toBeNull();
  });
});

it("issues a root visa only while the emergency is active", async () => {
  const { mintVisa, verifyVisa } = await import("@/lib/auth/visa");
  vi.stubEnv("VISA_SECRET", "test-root-visa-secret-32-characters");
  const input = {
    passportId: "slh1.11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo", pid: null,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    agentId: "agent", userId: "user", jti: "visa", scope: [],
    budgetTokens: null, budgetCents: null, spentTokens: 0, spentMicrocents: 0,
  };
  vi.stubEnv("LATTICE_SIGNATURES", undefined);
  await expect(mintVisa(input)).rejects.toThrow();
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  const { token } = await mintVisa(input);
  const claims = await verifyVisa(token);
  expect(claims).toMatchObject({ sub: input.passportId, pid: null });
  expect(claims).not.toHaveProperty("cnf");
  vi.stubEnv("LATTICE_SIGNATURES", undefined);
  expect(await verifyVisa(token)).toBeNull();
});

it("derives the live agent-token cutover from a seal signed by the pinned root", async () => {
  const { verifyAgent } = await import("@/sdk/verify");
  const { signCompactJws, AGENT_TOKEN_TYP } = await import("@/lib/crypto/jws");
  const { publicJwk } = await import("@/lib/crypto/instanceKey");
  const { deriveKeyPair, publicKeyToJwk, jwkThumbprint, ROOT_ALG } = await import("@/cli/pq-core.mjs");
  const { deriveEd25519PublicKey } = await import("@/cli/ed25519-signing.mjs");
  const { signedPqJws } = await import("./support/pq-instance-fixture");
  const iss = "https://archive.example";
  const aud = "https://audience.example";
  const iat = Math.floor(Date.now() / 1000) - 5;
  const seed = new Uint8Array(32).fill(17);
  const legacy = publicJwk(deriveEd25519PublicKey(seed));
  const root = deriveKeyPair(ROOT_ALG, new Uint8Array(48).fill(11));
  const rootKey = publicKeyToJwk(root);
  const kid = jwkThumbprint(rootKey);
  const seal = signedPqJws(root, { alg: ROOT_ALG, typ: "passcontrol-archive-seal+jws", kid }, {
    v: 1, iss, root: null, leaf_count: 0, cutover: iat - 900, ed25519_kids: [],
  });
  const transport: typeof fetch = async input => {
    if (String(input) === iss + "/.well-known/jwks.json") {
      return Response.json({ keys: [legacy, { ...rootKey, kid, pc_use: "root" }] });
    }
    if (String(input) === iss + "/.well-known/passcontrol-archive-seal.json") return Response.json({ jws: seal });
    return new Response(null, { status: 404 });
  };
  const makeToken = (when: number) => signCompactJws({ seed, typ: AGENT_TOKEN_TYP, kid: legacy.kid, claims: {
    iss, aud, iat: when, exp: when + 60, sub: "passport", jti: "token", agid: "agent", ver: 1,
  } });
  const options = { audience: aud, trustedIssuers: [iss], pinnedRoots: { [iss]: kid }, fetch: transport };
  expect(await verifyAgent(makeToken(iat), options)).toMatchObject({ ok: true });
  expect(await verifyAgent(makeToken(iat + 1), options)).toEqual({ ok: false, reason: "legacy_after_cutover" });
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  expect(await verifyAgent(makeToken(iat), options)).toEqual({ ok: false, reason: "lattice_signatures_refused" });
});
