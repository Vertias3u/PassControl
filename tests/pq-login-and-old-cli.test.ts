import { RELEASE_VERSION } from "@/lib/version";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import {
  createPassCertificate, deriveKeyPair, formatPassportId, passIdFor,
  passPop, publicKeyToJwk, sign,
} from "@/lib/crypto/pq";
import { bytesToBase64url, utf8ToBytes } from "@/lib/encoding";
import { POST as challenge } from "@/app/api/auth/challenge/route";
import { POST as register } from "@/app/api/auth/passes/route";
// @ts-expect-error The released JavaScript CLI has no TypeScript declarations.
import { formatChallengeError } from "@/cli/config.mjs";
// @ts-expect-error Exercise the released JavaScript client unchanged.
import { createVisaClient } from "@/cli/visa-client.mjs";
import { PassControl } from "@/sdk/passcontrol";
import { decodeJwt, SignJWT } from "jose";
import { verifyVisa, visaIdentity } from "@/lib/auth/visa";
import { jwkThumbprint } from "@/lib/crypto/ed25519";
import { isPassportIdShape } from "@/lib/verify/passport";

const h = vi.hoisted(() => ({
  agent: {} as Record<string, unknown>, pass: null as Record<string, unknown> | null,
  revoked: false, unavailable: false, set: vi.fn(), audit: vi.fn(), from: vi.fn(),
  claimNonce: vi.fn(async () => true),
}));
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));
vi.mock("@/lib/state/redis", () => ({
  claimNonce: (...a: unknown[]) => h.claimNonce(...(a as [])), redis: () => ({ set: h.set }), touchLastSeen: async () => undefined,
}));
vi.mock("@/lib/ratelimit", () => ({
  rateLimit: async () => ({ success: true }), rateLimitFailClosed: async () => ({ success: true }),
}));
vi.mock("@/lib/mission/store", () => ({
  readActiveMissionForAgent: async () => ({ kind: "none" }), missionInForce: () => false,
}));
vi.mock("@/lib/break-glass", () => ({
  readLiveGrant: async () => null, unionScopes: (scope: unknown) => scope,
}));
vi.mock("@/lib/audit", () => ({ recordAdminAction: h.audit }));
vi.mock("@/lib/supabase", () => ({
  serviceClient: () => ({
    from: h.from,
    rpc: async (_name: string, args: Record<string, unknown>) => {
      h.pass = Object.fromEntries(Object.entries(args).map(([k, v]) => [k.slice(2), v]));
      h.pass = { ...h.pass, agent_id: args.p_agent_id, user_id: args.p_user_id, passport_pubkey: args.p_passport };
      return { data: "created", error: null };
    },
  }),
}));

const origin = "https://pq-login.test";
const rootSeed = new Uint8Array(48).fill(11);
const root = deriveKeyPair("SLH-DSA-SHA2-128s", rootSeed);
const pass = deriveKeyPair("ML-DSA-44", new Uint8Array(32).fill(15));
const passJwk = publicKeyToJwk(pass);
const passportId = formatPassportId(root.alg, root.publicKey);
const pid = passIdFor(passJwk);
const epoch = 1_800_000_000;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const post = (body: unknown, path = "challenge") => new Request(`${origin}/api/auth/${path}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
function signedChallenge(fields: Record<string, unknown> = {}) {
  const bytes = utf8ToBytes(JSON.stringify({
    passport_id: passportId, pass_id: pid, purpose: "challenge", ts: Date.now(),
    nonce: crypto.randomUUID(), ...fields,
  }));
  return post({ payload: bytesToBase64url(bytes), signature: bytesToBase64url(sign(pass.alg, pass, bytes)) });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch * 1000);
  vi.stubEnv("VISA_SECRET", "test-secret-".repeat(4));
  vi.stubEnv("PASSCONTROL_ISSUER", origin);
  h.agent = { id: "agent", user_id: "owner", status: "active", passport_pubkey: passportId,
    passport_owned_at: iso(epoch - 100), allowed_scopes: [] };
  h.pass = { pid, pub: passJwk.pub, user_id: "owner", agent_id: "agent", passport_pubkey: passportId,
    nbf: iso(epoch - 1), exp: iso(epoch + 80) };
  h.revoked = false;
  h.unavailable = false;
  h.audit.mockClear();
  h.claimNonce.mockReset().mockResolvedValue(true);
  h.set.mockReset().mockResolvedValue("OK");
  h.from.mockReset().mockImplementation((table: string) => {
    const filters: [string, unknown][] = [];
    const query = {
      select: () => query, limit: () => query,
      eq: (field: string, value: unknown) => { filters.push([field, value]); return query; },
      maybeSingle: async () => {
        if (table === "agent_passes" && h.unavailable) return { error: new Error("offline"), data: null };
        const row = table === "agents" ? h.agent : table === "agent_passes" ? h.pass : null;
        return { error: null, data: row && filters.every(([k, v]) => row[k] === v)
          ? { ...row, pass_revocations: h.revoked ? [{ revoked_at: iso(epoch) }] : [] } : null };
      },
    };
    return query;
  });
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it("registers a pass, logs in, binds the visa and audit to that pass, and expires the cache with it", async () => {
  h.pass = null;
  const certificate = createPassCertificate({ iss: origin, rootSeed, key: passJwk, nbf: epoch - 1, exp: epoch + 80 });
  const registered = await register(post({ certificate, pop: passPop(certificate, pass) }, "passes"));
  expect(registered.status).toBe(201);
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.expires_in).toBe(80);
  expect(decodeJwt(body.visa)).toMatchObject({ sub: passportId, exp: epoch + 80, pid, cnf: { jkt: pid.slice(6) }, ver: 5 });
  expect(h.set).toHaveBeenCalledWith(`pass:${pid}`, passJwk.pub, { exat: epoch + 80 });
  expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ pid }) }));
}, 15_000);

it.each([
  ["missing pass", "pass_unknown", () => { h.pass = null; }],
  ["cross-tenant pass", "pass_unknown", () => { h.pass!.user_id = "another-owner"; }],
  ["cross-agent pass", "pass_unknown", () => { h.pass!.agent_id = "another-agent"; }],
  ["wrong-root pass", "pass_unknown", () => { h.pass!.passport_pubkey = "different-root"; }],
  ["expired pass", "pass_expired", () => { h.pass!.exp = iso(epoch); }],
  ["future nbf pass", "pass_expired", () => { h.pass!.nbf = iso(epoch + 1); }],
  ["revoked pass", "pass_revoked", () => { h.revoked = true; }],
])("returns 401 %s (%s) without consuming the nonce", async (_label, code, arrange) => {
  arrange();
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: code });
  expect(h.claimNonce).not.toHaveBeenCalled();
});

it("returns 401 pass_unknown for a malformed pass_id without consuming the nonce", async () => {
  const response = await challenge(signedChallenge({ pass_id: "not-a-pass-id" }));
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "pass_unknown" });
  expect(h.claimNonce).not.toHaveBeenCalled();
});

it("returns 401 bad_signature without consuming the nonce", async () => {
  const bytes = utf8ToBytes(JSON.stringify({
    passport_id: passportId, pass_id: pid, purpose: "challenge", ts: Date.now(), nonce: crypto.randomUUID(),
  }));
  const badSig = sign(pass.alg, pass, bytes);
  badSig[0] = (badSig[0] ?? 0) ^ 0xff;
  const response = await challenge(post({ payload: bytesToBase64url(bytes), signature: bytesToBase64url(badSig) }));
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "bad_signature" });
  expect(h.claimNonce).not.toHaveBeenCalled();
});

it("fails closed with 503 when the pass record is unreadable without consuming the nonce", async () => {
  h.unavailable = true;
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "authentication_unavailable" });
  expect(h.claimNonce).not.toHaveBeenCalled();
});

it("rejects a root login without a signed pass ID", async () => {
  const response = await challenge(signedChallenge({ pass_id: undefined }));
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "root_login_disabled" });
  expect(h.from).not.toHaveBeenCalled();
});

it("returns a readable 426 with the release version to a legacy client", async () => {
  const seed = new Uint8Array(32).fill(7);
  const bytes = utf8ToBytes(JSON.stringify({
    passport_id: bytesToBase64url(ed25519.getPublicKey(seed)),
    purpose: "challenge", ts: Date.now(), nonce: crypto.randomUUID(),
  }));
  const response = await challenge(post({
    payload: bytesToBase64url(bytes), signature: bytesToBase64url(ed25519.sign(bytes, seed)),
  }));
  expect(response.status).toBe(426);
  const detail = await response.text();
  expect(JSON.parse(detail)).toMatchObject({
    error: "passport_algorithm_retired", message: expect.stringContaining(`CLI ${RELEASE_VERSION} or later`),
  });
  expect(formatChallengeError(426, detail)).toMatch(/Upgrade.*post-quantum passport/);
  expect(h.from).not.toHaveBeenCalled();
});

it("refuses Ed25519 direct passports in the CLI and SDK before fetching", async () => {
  const seed = new Uint8Array(32).fill(7);
  const fetch = vi.fn();
  const options = { gateway: origin, passportId: bytesToBase64url(ed25519.getPublicKey(seed)),
    passportSecret: bytesToBase64url(seed), fetch };
  expect(() => createVisaClient(options)).toThrow(/Ed25519 passports are retired.*passcontrol login/i);
  const sdk = new PassControl(options);
  await expect(sdk.getVisa()).rejects.toThrow(/Ed25519 passports are retired.*passcontrol login/i);
  await expect(sdk.fetch(origin + "/api/v1/self")).rejects.toThrow(/Ed25519 passports are retired.*passcontrol login/i);
  expect(fetch).not.toHaveBeenCalled();
});

it("refuses a correctly signed v4 mission visa", async () => {
  const sub = bytesToBase64url(ed25519.getPublicKey(new Uint8Array(32).fill(17)));
  const { issuer, audience } = visaIdentity();
  const visa = await new SignJWT({
    ver: 4, uid: "owner", agid: "agent", scope: [], bt: null, bc: null, st: 0, sc: 0,
    cnf: { jkt: jwkThumbprint(sub) }, mid: "00000000-0000-4000-8000-000000000001", mis: "a".repeat(64),
  }).setProtectedHeader({ alg: "HS256" }).setIssuer(issuer).setAudience(audience)
    .setSubject(sub).setJti("legacy").setExpirationTime(epoch + 80)
    .sign(utf8ToBytes("test-secret-".repeat(4)));
  await expect(verifyVisa(visa)).resolves.toBeNull();
});

it("accepts the PQ root ID on the public verify surface", () => {
  expect(isPassportIdShape(passportId)).toBe(true);
});

it("clamps a visa minted in rotation grace to the previous root deadline", async () => {
  h.agent.previous_passport_pubkey = passportId;
  h.agent.passport_pubkey = formatPassportId(root.alg, new Uint8Array(32).fill(29));
  h.agent.previous_valid_until = iso(epoch + 21);
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ expires_in: 21 });
});

it("fails closed if a stored public key does not match the pass thumbprint", async () => {
  h.pass!.pub = publicKeyToJwk(deriveKeyPair("ML-DSA-44", new Uint8Array(32).fill(28))).pub;
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "authentication_unavailable" });
});

it("refuses a pass with under a second left with 401 pass_expired without consuming the nonce", async () => {
  vi.setSystemTime(epoch * 1000 + 250);
  h.pass!.exp = new Date(epoch * 1000 + 800).toISOString();
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "pass_expired" });
  expect(h.claimNonce).not.toHaveBeenCalled();
});

it("refuses a retired root with under a second of grace left with 401 pass_expired without consuming the nonce", async () => {
  vi.setSystemTime(epoch * 1000 + 250);
  h.agent.previous_passport_pubkey = passportId;
  h.agent.passport_pubkey = formatPassportId(root.alg, new Uint8Array(32).fill(29));
  h.agent.previous_valid_until = new Date(epoch * 1000 + 800).toISOString();
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "pass_expired" });
  expect(h.claimNonce).not.toHaveBeenCalled();
});

it("uses one nowSeconds across the deadline check and mintVisa so a tick past a second boundary never 500s", async () => {
  vi.setSystemTime(epoch * 1000 + 900);
  h.pass!.exp = iso(epoch + 1);
  h.claimNonce.mockImplementationOnce(async () => {
    vi.setSystemTime((epoch + 1) * 1000 + 100);
    return true;
  });
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ expires_in: 1 });
});

it.each([[5, 200], [-1, 403]])("bounds a pass visa when the passport has %s seconds left", async (left, status) => {
  h.agent.expires_at = iso(epoch + left);
  const response = await challenge(signedChallenge());
  expect(response.status).toBe(status);
  const body = await response.json();
  if (status === 200) {
    expect(body.expires_in).toBe(left);
    expect(decodeJwt(body.visa).exp).toBe(epoch + left);
  } else {
    expect(body.error).toBe("passport_expired");
  }
});

it("bounds an emergency root visa by passport expiry and rotation grace", async () => {
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  h.agent.previous_passport_pubkey = passportId;
  h.agent.passport_pubkey = formatPassportId(root.alg, new Uint8Array(32).fill(29));
  h.agent.expires_at = iso(epoch + 12);
  h.agent.previous_valid_until = iso(epoch + 5);
  const bytes = utf8ToBytes(JSON.stringify({
    passport_id: passportId, purpose: "challenge", ts: Date.now(), nonce: crypto.randomUUID(),
  }));
  const response = await challenge(post({
    payload: bytesToBase64url(bytes), signature: bytesToBase64url(sign(root.alg, root, bytes)),
  }));
  expect(response.status).toBe(200);
  const { visa, expires_in } = await response.json();
  expect(expires_in).toBe(5);
  expect(decodeJwt(visa)).toMatchObject({ pid: null, exp: epoch + 5 });
}, 15_000);
