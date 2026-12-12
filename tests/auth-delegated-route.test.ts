// Live checks use boarding passes. Legacy wire cases exercise the upgrade refusal.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDelegationLink } from "@/cli/delegation.mjs";
import { createPassCertificate, deriveKeyPair, formatPassportId, INSTANCE_ALG, passIdFor, publicKeyToJwk, ROOT_ALG, sign as signRoot } from "@/cli/pq-core.mjs";
import { signedPqJws } from "./support/pq-instance-fixture";
import { verifyVisa } from "@/lib/auth/visa";
import { ed25519 } from "@noble/curves/ed25519";
import {
  agentWireFixture,
  agentWireSpellings,
  malformedAgentWireSignatures,
  malformedAgentWireSpellings,
  spellAgentWire,
} from "./helpers/ed25519-encoding";
import { sha256 } from "@noble/hashes/sha256";

const m = vi.hoisted(() => ({
  audit: vi.fn(),
  serviceClient: vi.fn(),
  find: vi.fn(),
  claimNonce: vi.fn(),
  touchLastSeen: vi.fn(),
  rateLimit: vi.fn(),
  readRecord: vi.fn(),
  recordFirst: vi.fn(),
  createLedger: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({ recordAdminAction: m.audit }));
vi.mock("@vercel/functions", () => ({ waitUntil: () => undefined }));
vi.mock("@/lib/supabase", () => ({ serviceClient: m.serviceClient }));
vi.mock("@/lib/auth/passport", () => ({ findAuthenticatablePassport: (...a: unknown[]) => m.find(...a) }));
vi.mock("@/lib/state/redis", () => ({ claimNonce: (...a: unknown[]) => m.claimNonce(...a), touchLastSeen: (...a: unknown[]) => m.touchLastSeen(...a) }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: (...a: unknown[]) => m.rateLimit(...a) }));
vi.mock("@/lib/observability", () => ({ captureError: async () => {}, captureSecurityEvent: async () => {}, logFailOpen: () => {} }));
vi.mock("@/lib/passport-source-observation", () => ({ passportSourceFingerprint: async () => "fp" }));
vi.mock("@/lib/crypto/derived-auth-hmac", () => ({ AUTH_HMAC_LABELS: { challengeRateLimit: "x" }, authHmacKey: async () => ({}) }));
vi.mock("@/lib/state/holds", () => ({ createDelegationLedger: (...a: unknown[]) => m.createLedger(...a) }));
vi.mock("@/lib/delegation/store", async (orig) => ({
  ...(await orig<typeof import("@/lib/delegation/store")>()),
  readDelegationRecord: (...a: unknown[]) => m.readRecord(...a),
  recordFirstExchanges: (...a: unknown[]) => m.recordFirst(...a),
}));

import { POST } from "@/app/api/auth/delegated/route";
import { DELEGATION_TYP } from "@/lib/delegation/chain";

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const enc = (v: unknown) => b64(new TextEncoder().encode(JSON.stringify(v)));
const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  return { priv, id: b64(ed25519.getPublicKey(priv)) };
};
const root = key(1);
const worker = key(2);
const sub2 = key(3);
const AUD = "https://gw.example";
const now = () => Math.floor(Date.now() / 1000);
function sign(priv: Uint8Array, payload: Record<string, unknown>) {
  const input = `${enc({ alg: "EdDSA", typ: DELEGATION_TYP })}.${enc(payload)}`;
  return `${input}.${b64(ed25519.sign(new TextEncoder().encode(input), priv))}`;
}
const link1 = (over: Record<string, unknown> = {}) =>
  sign(root.priv, {
    iss: root.id, sub: worker.id, aud: AUD, jti: "jti-0000000000000001", iat: now() - 10, exp: now() + 3600,
    dep: 1, max: 2, scope: [{ provider: "anthropic", models: ["claude-haiku-4-5"] }], cap: 5_000_000, ...over,
  });
const link2 = (first: string) =>
  sign(worker.priv, {
    iss: worker.id, sub: sub2.id, aud: AUD, jti: "jti-0000000000000002", iat: now() - 5, exp: now() + 1800,
    dep: 2, max: 2, ph: b64(sha256(new TextEncoder().encode(first))), scope: [{ provider: "anthropic", models: ["claude-haiku-4-5"] }], cap: 1_000_000,
  });
function challenge(priv: Uint8Array, passportId: string, over: Record<string, unknown> = {}) {
  const payload = enc({ passport_id: passportId, ts: Date.now(), nonce: crypto.randomUUID(), ...over });
  return { payload, signature: b64(ed25519.sign(Buffer.from(payload, "base64url"), priv)) };
}
const passWindow = { nbf: now() - 60, exp: now() + 7200 };
const passRows = new Map<string, object>();
function boardingIdentity(fill: number) {
  const rootSeed = new Uint8Array(48).fill(fill);
  const passport = deriveKeyPair(ROOT_ALG, rootSeed);
  const id = formatPassportId(ROOT_ALG, passport.publicKey);
  const key = deriveKeyPair(INSTANCE_ALG, new Uint8Array(32).fill(fill));
  const jwk = publicKeyToJwk(key);
  const pid = passIdFor(jwk);
  passRows.set(pid, {
    pub: jwk.pub, nbf: new Date(passWindow.nbf * 1000).toISOString(), exp: new Date(passWindow.exp * 1000).toISOString(),
    pass_revocations: [], certificate: createPassCertificate({ rootSeed, iss: AUD, key: jwk, ...passWindow }),
  });
  return { id, key, pid };
}
const pqRoot = boardingIdentity(21);
const pqWorker = boardingIdentity(22);
const pqLink = (over: Record<string, unknown> = {}) => signedPqJws(pqRoot.key,
  { alg: INSTANCE_ALG, typ: DELEGATION_TYP }, {
    iss: pqRoot.id, sub: pqWorker.id, aud: AUD, jti: "jti-0000000000000001", iat: now() - 10, exp: now() + 3600,
    dep: 1, max: 2, scope: [{ provider: "anthropic", models: ["claude-haiku-4-5"] }], cap: 5_000_000, pid: pqRoot.pid, ...over,
  });
function pqChallenge(over: Record<string, unknown> = {}, signer = pqWorker.key) {
  const payload = enc({ passport_id: pqWorker.id, pass_id: pqWorker.pid, ts: Date.now(), nonce: crypto.randomUUID(), ...over });
  return { payload, signature: b64(signRoot(INSTANCE_ALG, signer, Buffer.from(payload, "base64url"))) };
}

const post = (body: unknown) =>
  POST(new Request("https://gw.example/api/auth/delegated", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
const AGENT = { id: "agent-1", user_id: "user-1", status: "active", allowed_scopes: [{ provider: "anthropic", models: ["claude-*"] }], budget_tokens: null, budget_cents: null, spent_tokens: 0, spent_microcents: 0, expires_at: null };

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset();
  m.serviceClient.mockImplementation(() => ({ from: () => {
    let pid: string;
    const query = {
      select: () => query,
      eq: (field: string, value: string) => {
        if (field === "pid") pid = value;
        return query;
      },
      maybeSingle: async () => ({ data: passRows.get(pid) ?? null, error: null }),
    };
    return query;
  } }));
  process.env.VISA_SECRET = "test-secret-test-secret-test-secret-32";
  process.env.VISA_TTL_SECONDS = "300";
  process.env.PASSCONTROL_ISSUER = AUD;
  m.find.mockResolvedValue({ ok: true, agent: AGENT });
  m.claimNonce.mockResolvedValue(true);
  m.touchLastSeen.mockResolvedValue(undefined);
  m.rateLimit.mockResolvedValue({ success: true, remaining: 1 });
  m.readRecord.mockResolvedValue({ watermarkSeconds: null, revoked: [] });
  m.recordFirst.mockImplementation(async (_db: unknown, rows: { jti: string }[]) => rows.map((r) => r.jti));
  m.createLedger.mockResolvedValue(undefined);
});

describe("POST /api/auth/delegated: the exchange", () => {
  it("returns an upgrade refusal for a valid worker and does not issue a visa", async () => {
    const res = await post({ ...challenge(worker.priv, worker.id), chain: [link1()] });
    expect(res.status).toBe(426);
    expect(await res.json()).toMatchObject({ error: "passport_algorithm_retired" });
    expect(m.find).not.toHaveBeenCalled();
  });

  it("does not record links or create ledgers for a retired two-link chain", async () => {
    const l1 = link1();
    const res = await post({ ...challenge(sub2.priv, sub2.id), chain: [l1, link2(l1)] });
    expect(res.status).toBe(426);
    expect(m.recordFirst).not.toHaveBeenCalled();
    expect(m.createLedger).not.toHaveBeenCalled();
  });

  it("the token alone does nothing: a challenge signed by any key but the leaf's is refused", async () => {
    const forged = pqChallenge({}, pqRoot.key);
    const res = await post({ ...forged, chain: [pqLink()] });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "bad_signature" });
    expect(m.claimNonce).not.toHaveBeenCalled();
    expect(m.recordFirst).not.toHaveBeenCalled();
  });

  // Cloud review 2026-11-03, CP5: a proof says which door it is for.
  it.each([
    ["an agent-token proof (aud)", { aud: "billing-service" }],
    ["a proof signed for the challenge", { purpose: "challenge" }],
    ["a proof signed for agent-token", { purpose: "agent-token" }],
  ])("refuses %s", async (_, over) => {
    const res = await post({ ...challenge(worker.priv, worker.id, over), chain: [link1()] });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("wrong_purpose");
  });

  it("reaches the upgrade refusal for a proof signed for delegated", async () => {
    const res = await post({ ...challenge(worker.priv, worker.id, { purpose: "delegated" }), chain: [link1()] });
    expect(res.status).toBe(426);
  });

  it("burns the nonce and checks the clock, as the challenge does", async () => {
    m.claimNonce.mockResolvedValueOnce(false);
    expect(await (await post({ ...pqChallenge(), chain: [pqLink()] })).json()).toEqual({ error: "replay_detected" });
    const stale = pqChallenge({ ts: Date.now() - 10 * 60_000 });
    expect((await post({ ...stale, chain: [pqLink()] })).status).toBe(401);
  });

  it("refuses a parent the passport lookup refuses (suspended, revoked, expired)", async () => {
    m.find.mockResolvedValueOnce({ ok: true, agent: AGENT })
      .mockResolvedValueOnce({ ok: false, status: 403, code: "agent_not_active", agentId: "agent-1" });
    const res = await post({ ...pqChallenge(), chain: [pqLink()] });
    expect(res.status).toBe(403);
    expect(m.recordFirst).not.toHaveBeenCalled();
  });

  it("refuses a chain wider than the agent's CURRENT scope, with one code", async () => {
    m.find.mockResolvedValue({ ok: true, agent: { ...AGENT, allowed_scopes: [{ provider: "openai", models: ["gpt-*"] }] } });
    const res = await post({ ...pqChallenge(), chain: [pqLink()] });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_delegation" });
  });

  // Review #3 (1.9.0): a chain narrowed from a malformed agent scope verifies, but the
  // visa it would mint fails verifyVisa on every call. Refused at the door instead.
  it("refuses with agent_scope_invalid when the agent's own scope is malformed", async () => {
    m.find.mockResolvedValue({ ok: true, agent: { ...AGENT, allowed_scopes: [{ provider: "not-a-provider", models: ["m-*"] }] } });
    const res = await post({ ...pqChallenge(), chain: [pqLink({ scope: [{ provider: "not-a-provider", models: ["m-1"] }] })] });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "agent_scope_invalid" });
    expect(m.recordFirst).not.toHaveBeenCalled();
  });

  it("refuses a revoked link, and fails CLOSED when the record cannot be read", async () => {
    m.readRecord.mockResolvedValueOnce({ watermarkSeconds: null, revoked: ["jti-0000000000000001"] });
    const revoked = await post({ ...pqChallenge(), chain: [pqLink()] });
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toEqual({ error: "delegation_revoked" });
    m.readRecord.mockResolvedValueOnce({ watermarkSeconds: now(), revoked: [] });
    expect((await post({ ...pqChallenge(), chain: [pqLink()] })).status).toBe(403);
    m.readRecord.mockRejectedValueOnce(new Error("db down"));
    const down = await post({ ...pqChallenge(), chain: [pqLink()] });
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: "delegation_state_unavailable" });
    expect(m.recordFirst).not.toHaveBeenCalled();
  });

  it("refuses a legacy exchange without consulting the ledger writer", async () => {
    m.recordFirst.mockRejectedValueOnce(new Error("record unavailable"));
    m.createLedger.mockRejectedValueOnce(new Error("ledger unavailable"));
    expect((await post({ ...challenge(worker.priv, worker.id), chain: [link1()] })).status).toBe(426);
    expect(m.recordFirst).not.toHaveBeenCalled();
    expect(m.createLedger).not.toHaveBeenCalled();
  });

  it("is unavailable on an instance with no issuer: a chain's audience cannot be checked", async () => {
    delete process.env.PASSCONTROL_ISSUER;
    const res = await post({ ...pqChallenge(), chain: [pqLink()] });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "delegation_unavailable" });
  });

  it("bounds input before any lookup", async () => {
    const big = await POST(new Request("https://gw.example/api/auth/delegated", { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(50_000) }));
    expect(big.status).toBe(413);
    const three = await post({ ...challenge(worker.priv, worker.id), chain: ["a.b.c", "a.b.c", "a.b.c"] });
    expect(three.status).toBe(400);
    expect(m.find).not.toHaveBeenCalled();
  });
});


it("does not update last-seen for a retired exchange", async () => {
  m.touchLastSeen.mockRejectedValueOnce(new Error("Redis unavailable"));
  const res = await post({ ...challenge(worker.priv, worker.id), chain: [link1()] });
  expect(res.status).toBe(426);
  expect(m.touchLastSeen).not.toHaveBeenCalled();
});

function delegatedWireFixture() {
  return agentWireFixture(
    { passport_id: worker.id, ts: Date.now(), nonce: crypto.randomUUID() },
    (bytes) => ed25519.sign(bytes, worker.priv),
  );
}

it("recognizes all four legacy worker proof spellings before the upgrade refusal", async () => {
  const body = delegatedWireFixture();
  const chain = [link1()];
  for (const [label, encode] of agentWireSpellings) {
    const res = await post({ ...spellAgentWire(body, encode), chain });
    expect.soft(res.status, label).toBe(426);
  }
});

it.each(malformedAgentWireSpellings)("rejects a delegated worker wire payload with %s", async (label, encode) => {
  const body = delegatedWireFixture();
  const res = await post({ ...body, payload: encode(body.payload), chain: [link1()] });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: label === "empty input" ? "missing_fields" : "invalid_payload" });
  expect(m.claimNonce).not.toHaveBeenCalled();
});

it.each(malformedAgentWireSignatures)("rejects a delegated worker wire signature with %s", async (label, encode) => {
  const body = delegatedWireFixture();
  const res = await post({ ...body, signature: encode(body.signature), chain: [link1()] });
  expect(res.status).toBe(label === "empty input" ? 400 : 426);
  expect(await res.json()).toMatchObject({ error: label === "empty input" ? "missing_fields" : "passport_algorithm_retired" });
  expect(m.claimNonce).not.toHaveBeenCalled();
});

it("takes a root-signed chain only in the emergency and issues a root visa", async () => {
  const parent = deriveKeyPair(ROOT_ALG, new Uint8Array(48).fill(17));
  const child = deriveKeyPair(ROOT_ALG, new Uint8Array(48).fill(18));
  const passport = formatPassportId(ROOT_ALG, child.publicKey);
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  try {
    const link = createDelegationLink({ root: parent, workerPublicKey: passport, audience: AUD,
      scope: [{ provider: "anthropic", models: ["claude-haiku-4-5"] }], capMicrocents: 500, ttlSeconds: 100 });
    const payload = enc({ passport_id: passport, purpose: "delegated", ts: Date.now(), nonce: crypto.randomUUID() });
    const signature = b64(signRoot(ROOT_ALG, child, Buffer.from(payload, "base64url")));
    const body = { payload, signature, chain: [link] };
    const accepted = await post(body);
    expect(accepted.status).toBe(200);
    const { visa } = await accepted.json();
    expect(await verifyVisa(visa)).toMatchObject({ pid: null, act: { sub: passport }, dc: [{ pid: null }] });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ root: true, pid: null }) }));
    expect((await post({ ...body, chain: ["A".repeat(16384)] })).status).not.toBe(400);
    expect((await post({ ...body, chain: ["A".repeat(16385)] })).status).toBe(400);
    vi.stubEnv("LATTICE_SIGNATURES", undefined);
    expect(await verifyVisa(visa)).toBeNull();
    expect(await (await post(body)).json()).toMatchObject({ error: "invalid_delegation" });
  } finally { vi.unstubAllEnvs(); }
});

it.each([[undefined, 24576], ["refuse", 49152]] as const)("bounds delegated body in %s mode", async (mode, cap) => {
  vi.stubEnv("LATTICE_SIGNATURES", mode);
  try {
    const request = (size: number) => POST(new Request(AUD + "/api/auth/delegated", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}".padEnd(size),
    }));
    expect((await request(cap)).status).toBe(400);
    expect((await request(cap + 1)).status).toBe(413);
  } finally { vi.unstubAllEnvs(); }
});

it("applies the lifetime boundary on both legacy delegation verifiers", async () => {
  const { checkDelegationChain } = await import("@/cli/delegation.mjs");
  const { verifyDelegationChain } = await import("@/lib/delegation/chain");
  const iat = now() - 10;
  const chain = [link1({ iat })];
  const base = { chain, audience: AUD, nowSeconds: now() };
  for (const [cutover, ok] of [[iat - 86400, true], [iat - 86401, false]] as const) {
    expect(checkDelegationChain({ ...base, rootPassportId: root.id, policy: { cutover } }).ok).toBe(ok);
    expect(verifyDelegationChain({ ...base, policy: { cutover }, root: {
      passportId: root.id, scope: AGENT.allowed_scopes, expiresAtSeconds: null,
    } }).ok).toBe(ok);
  }
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  try {
    expect(checkDelegationChain({ ...base, rootPassportId: root.id }).ok).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

it.each([undefined, "refuse"])("retires Ed25519 delegated login before Redis or DB work (%s)", async mode => {
  vi.stubEnv("LATTICE_SIGNATURES", mode);
  try {
    const response = await post({ ...delegatedWireFixture(), signature: "invalid", chain: [link1()] });
    expect.soft(response.status).toBe(426);
    expect.soft(await response.json()).toMatchObject({ error: "passport_algorithm_retired" });
    expect.soft(m.rateLimit).not.toHaveBeenCalled();
    expect.soft(m.serviceClient).not.toHaveBeenCalled();
    expect.soft(m.claimNonce).not.toHaveBeenCalled();
    expect.soft(m.find).not.toHaveBeenCalled();
    expect.soft(m.readRecord).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it("recognizes the retired wire format before Ed25519 point validation", async () => {
  const payload = enc({ passport_id: b64(new Uint8Array(32)), ts: Date.now(), nonce: crypto.randomUUID() });
  const result = await post({ payload, signature: "unverified", chain: [link1()] });
  expect(result.status).toBe(426);
  expect(await result.json()).toMatchObject({ error: "passport_algorithm_retired" });
  expect(m.serviceClient).not.toHaveBeenCalled();
});
