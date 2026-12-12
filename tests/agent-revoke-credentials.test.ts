import { beforeEach, expect, it, vi } from "vitest";
import { createDelegationLink } from "@/cli/delegation.mjs";
import { createPassCertificate, deriveKeyPair, formatPassportId, INSTANCE_ALG, passIdFor, publicKeyToJwk, ROOT_ALG, sign as signPq } from "@/cli/pq-core.mjs";
import { ed25519 } from "@noble/curves/ed25519";

const m = vi.hoisted(() => ({
  db: null as unknown,
  passCache: new Map<string, unknown>(),
  suspend: vi.fn(),
  purge: vi.fn(),
  claimNonce: vi.fn(),
  touchLastSeen: vi.fn(),
  rateLimit: vi.fn(),
  readRecord: vi.fn(),
  recordFirst: vi.fn(),
  createLedger: vi.fn(),
}));
// Idea 11: these tests are about other behaviour; the agent has no mission.
vi.mock("@/lib/mission/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mission/store")>()),
  readActiveMissionForAgent: async () => ({ kind: "none" }),
}));
vi.mock("@vercel/functions", () => ({ waitUntil: () => undefined }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => m.db }));
vi.mock("@/lib/state/redis", () => ({ claimNonce: (...a: unknown[]) => m.claimNonce(...a), touchLastSeen: (...a: unknown[]) => m.touchLastSeen(...a), suspendAgent: (...a: unknown[]) => m.suspend(...a), purgeAgentCaches: (...a: unknown[]) => m.purge(...a),
  redis: () => ({
    set: async (key: string, value: unknown) => { m.passCache.set(key, value); return "OK"; },
    mget: async (...keys: string[]) => keys.map(key => m.passCache.get(key) ?? null),
    smembers: async () => [],
  }),
}));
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
import { authenticateGatewayRequest, enforceSenderConstraint } from "@/lib/gateway/authenticate";
import { readKillState } from "@/lib/state/killswitch";
import { passKillOptions, passRevocationKey } from "@/lib/state/pass-revocation";
import { DELEGATION_TYP } from "@/lib/delegation/chain";

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const enc = (v: unknown) => b64(new TextEncoder().encode(JSON.stringify(v)));
const key = (seed: number) => {
  const priv = new Uint8Array(32).fill(seed);
  return { priv, id: b64(ed25519.getPublicKey(priv)) };
};
const root = key(1);
const worker = key(2);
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
function challenge(priv: Uint8Array, passportId: string, over: Record<string, unknown> = {}) {
  const payload = enc({ passport_id: passportId, ts: Date.now(), nonce: crypto.randomUUID(), ...over });
  return { payload, signature: b64(ed25519.sign(Buffer.from(payload, "base64url"), priv)) };
}
const post = (body: unknown, padding = "") =>
  POST(new Request("https://gw.example/api/auth/delegated", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) + padding }));
const AGENT = { id: "agent-1", user_id: "user-1", status: "active", allowed_scopes: [{ provider: "anthropic", models: ["claude-*"] }], budget_tokens: null, budget_cents: null, spent_tokens: 0, spent_microcents: 0, expires_at: null };

beforeEach(() => {
  m.passCache.clear();
  for (const f of [m.claimNonce, m.touchLastSeen, m.rateLimit, m.readRecord, m.recordFirst, m.createLedger, m.suspend, m.purge]) f.mockReset();
  process.env.VISA_SECRET = "test-secret-test-secret-test-secret-32";
  process.env.VISA_TTL_SECONDS = "300";
  process.env.PASSCONTROL_ISSUER = AUD;

  m.claimNonce.mockResolvedValue(true);
  m.touchLastSeen.mockResolvedValue(undefined);
  m.rateLimit.mockResolvedValue({ success: true, remaining: 1 });
  m.readRecord.mockResolvedValue({ watermarkSeconds: null, revoked: [] });
  m.recordFirst.mockImplementation(async (_db: unknown, rows: { jti: string }[]) => rows.map((r) => r.jti));
  m.createLedger.mockResolvedValue(undefined);
});

import { revokeAgent } from "@/lib/fleet";
import { authenticateDirectAgentKey, generateDirectAgentKey } from "@/lib/auth/direct-key";

// One mutable agent row is shared by the real revoke mutation, direct-key
// verifier and delegation exchange. The fake applies the real query predicates.
function database(passportId = root.id, workers: Record<string, unknown>[] = [], passes: Record<string, unknown>[] = []) {
  const row: Record<string, unknown> = { ...AGENT, passport_pubkey: passportId, previous_passport_pubkey: null };
  const from = (table: string) => {
    const filters: [string, unknown][] = [];
    let update: Record<string, unknown> | undefined;
    const result = () => {
      const rows = table === "agents" ? [row, ...workers] : table === "agent_passes" ? passes : [];
      const match = rows.find(candidate => filters.every(([key, value]) => candidate[key] === value));
      if (!match) return { data: null, error: null };
      if (update) Object.assign(match, update);
      return { data: { ...match }, error: null };
    };
    const q = {
      select: () => q,
      eq: (key: string, value: unknown) => { filters.push([key, value]); return q; },
      update: (value: Record<string, unknown>) => { update = value; return q; },
      maybeSingle: async () => result(),
    };
    return q;
  };
  // Deliberately return revoked rows too: the TS verifier must refuse even
  // if an older RPC returns one. This does not replace a live SQL RPC check.
  const rpc = vi.fn(async (name: string, args?: { p_passport: string; p_pid: string }) => {
    if (name === "public_pass_certificate") {
      const match = passes.find(r => r.passport_pubkey === args?.p_passport && r.pid === args?.p_pid);
      return { data: match ? { certificate: match.certificate, revoked_at: match.pass_revocations ? new Date().toISOString() : null } : null, error: null };
    }
    return { data: [{ key_id: "key-1", agent_id: row.id, user_id: row.user_id, agent_status: row.status, allowed_scopes: row.allowed_scopes, budget_tokens: null, budget_cents: null }], error: null };
  });
  return { from, rpc };
}
it("refuses the agent's existing Direct Agent Key after revoke", async () => {
  const db = database();
  const key = generateDirectAgentKey();
  expect(await authenticateDirectAgentKey(db as never, key)).toMatchObject({ agentId: AGENT.id });
  expect(await revokeAgent(db as never, AGENT.user_id, AGENT.id)).toEqual({ ok: true, value: { id: AGENT.id } });
  expect(m.suspend).toHaveBeenCalledWith(AGENT.id);
  expect(m.purge).toHaveBeenCalledWith(AGENT.id, expect.any(Array));
  expect(await authenticateDirectAgentKey(db as never, key)).toBeNull();
});
it("refuses an existing Ed25519 signed delegation, before and after revoking its root agent", async () => {
  const db = database();
  m.db = db;
  const chain = [link1()];
  const before = await post({ ...challenge(worker.priv, worker.id), chain });
  expect(before.status).toBe(426);
  expect(await before.json()).toMatchObject({ error: "passport_algorithm_retired" });
  expect((await revokeAgent(db as never, AGENT.user_id, AGENT.id)).ok).toBe(true);
  const after = await post({ ...challenge(worker.priv, worker.id), chain });
  expect(after.status).toBe(426);
  expect(await after.json()).toMatchObject({ error: "passport_algorithm_retired" });
  expect(m.claimNonce).not.toHaveBeenCalled();
  expect(m.recordFirst).not.toHaveBeenCalled();
});

function pqIdentity(seed: number, agentId: string, userId: string) {
  const rootSeed = new Uint8Array(48).fill(seed);
  const passportId = formatPassportId(ROOT_ALG, deriveKeyPair(ROOT_ALG, rootSeed).publicKey);
  const key = deriveKeyPair(INSTANCE_ALG, new Uint8Array(32).fill(seed));
  const jwk = publicKeyToJwk(key);
  const nbf = now() - 10, exp = nbf + 3600;
  const pid = passIdFor(jwk);
  return {
    passportId, key, pass: { key, pid, nbf, exp },
    row: { user_id: userId, agent_id: agentId, passport_pubkey: passportId, pid, pub: jwk.pub,
      nbf: new Date(nbf * 1000).toISOString(), exp: new Date(exp * 1000).toISOString(),
      pass_revocations: null,
      certificate: createPassCertificate({ rootSeed, iss: AUD, key: jwk, nbf, exp }) },
  };
}

it("a revoked root refuses an existing delegation", async () => {
  const signer = pqIdentity(11, AGENT.id, AGENT.user_id);
  const actor = pqIdentity(12, "worker-1", "worker-owner");
  const db = database(signer.passportId, [{ ...AGENT, id: "worker-1", user_id: "worker-owner",
    passport_pubkey: actor.passportId }], [signer.row, actor.row]);
  m.db = db;
  const chain = [createDelegationLink({ pass: signer.pass, signerKeyId: signer.passportId,
    workerPublicKey: actor.passportId, audience: AUD, scope: [{ provider: "anthropic", models: ["claude-haiku-4-5"] }],
    capMicrocents: 5_000_000, ttlSeconds: 100 })];
  const exchangeBody = () => {
    const payload = enc({ passport_id: actor.passportId, pass_id: actor.pass.pid,
      ts: Date.now(), nonce: crypto.randomUUID(), purpose: "delegated" });
    return { payload, signature: b64(signPq(INSTANCE_ALG, actor.key, Buffer.from(payload, "base64url"))), chain };
  };
  const body = exchangeBody();
  const size = Buffer.byteLength(JSON.stringify(body));
  expect(chain[0]!.length).toBeLessThanOrEqual(8192);
  expect(size).toBeLessThan(24 * 1024);
  const paddingAtCap = " ".repeat(24 * 1024 - size);
  expect((await post(body, paddingAtCap + " ")).status).toBe(413);
  const before = await post(body, paddingAtCap);
  expect(before.status).toBe(200);
  const { visa } = await before.json();
  const request = new Request(AUD + "/api/v1/anthropic/v1/messages", { headers: { authorization: `Bearer ${visa}` } });
  const result = await authenticateGatewayRequest(request, "anthropic", "api.proxy", { acceptDelegated: true });
  if (!result.ok || result.principal.kind !== "passport") throw new Error("Expected delegated passport visa");
  const { principal } = result;
  expect(principal.delegation?.links).toMatchObject([{ pid: signer.pass.pid, sub: signer.passportId }]);
  m.passCache.set(`killswitch:loaded:${AGENT.user_id}`, 1);
  m.passCache.set(`killswitch:passes-loaded:${AGENT.user_id}`, 1);
  const options = passKillOptions(principal);
  expect((await readKillState(principal.userId, options)).passRevoked).toBe(false);

  const revokedAt = new Date().toISOString();
  Object.assign(signer.row, { pass_revocations: [{ revoked_at: revokedAt }] });
  m.passCache.set(passRevocationKey({ passportId: signer.passportId, pid: signer.pass.pid }), 1);
  const kill = await readKillState(principal.userId, options);
  const denied = await enforceSenderConstraint(request, visa, principal, { senderConstraintMode: "off" } as never, kill);
  expect(denied.ok).toBe(false);
  if (!denied.ok) expect(denied.response.status).toBe(403);
  const revokedPass = await post(exchangeBody());
  expect(revokedPass.status).toBe(403);
  expect(await revokedPass.json()).toMatchObject({ error: "delegation_revoked" });
  expect((await revokeAgent(db as never, AGENT.user_id, AGENT.id)).ok).toBe(true);
  const after = await post(exchangeBody());
  expect(after.status).toBe(403);
  expect(await after.json()).toMatchObject({ error: "agent_not_active" });
  expect(m.recordFirst).toHaveBeenCalledTimes(1);
});
