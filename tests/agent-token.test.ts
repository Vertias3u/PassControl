import { certifyInstanceKey, deriveKeyPair, instanceKeyFromSeed, formatPassportId, INSTANCE_ALG, passIdFor, publicKeyToJwk, ROOT_ALG, sign } from "@/cli/pq-core.mjs";
import { instancePqFixture } from "./support/pq-instance-fixture";
import { loadInstanceArtifactTrust } from "@/lib/crypto/instance-artifact-trust";
import { verifyInstanceAgentToken } from "@/lib/crypto/instance-agent-token";
import { PUBLIC_API_META } from "@/lib/public-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";

import {
  agentWireFixture,
  agentWireSpellings,
  malformedAgentWireSignatures,
  malformedAgentWireSpellings,
  spellAgentWire,
} from "./helpers/ed25519-encoding";
import { bytesToBase64url, utf8ToBytes } from "@/lib/encoding";

const h = vi.hoisted(() => ({
  audit: vi.fn(),
  instanceRows: vi.fn(),
  passRow: vi.fn(),
  rateLimitMock: vi.fn(),
  claimNonceMock: vi.fn(),
  touchLastSeenMock: vi.fn(),
  maybeSingleMock: vi.fn(),
  readCurrentOwnerMock: vi.fn(),
  readKillStateMock: vi.fn(),
  isSuspendedMock: vi.fn(),
}));

// Idea 11: these tests are about other behaviour; the agent has no mission.
vi.mock("@/lib/mission/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mission/store")>()),
  readActiveMissionForAgent: async () => ({ kind: "none" }),
}));
vi.mock("@/lib/audit", () => ({ recordAdminAction: h.audit }));
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: (...a: unknown[]) => h.rateLimitMock(...a) }));
vi.mock("@/lib/state/redis", () => ({
  claimNonce: (...a: unknown[]) => h.claimNonceMock(...a),
  touchLastSeen: (...a: unknown[]) => h.touchLastSeenMock(...a),
  isSuspended: (...a: unknown[]) => h.isSuspendedMock(...a),
}));
vi.mock("@/lib/state/killswitch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/state/killswitch")>()),
  readKillState: (...a: unknown[]) => h.readKillStateMock(...a),
}));
vi.mock("@/lib/owner/current", () => ({
  readCurrentOwner: (...a: unknown[]) => h.readCurrentOwnerMock(...a),
}));
vi.mock("@/lib/supabase", () => ({
  serviceClient: () => {
    const b: any = { select: () => b, eq: () => b, maybeSingle: () => h.maybeSingleMock() };
    return { from: (table: string) => table === "instance_keys"
      ? { select: () => ({ order: () => ({ abortSignal: h.instanceRows }) }) } : table === "agent_passes" ? { ...b, select: () => {
        const pass = { eq: () => pass, maybeSingle: h.passRow };
        return pass;
      } } : b };
  },
}));

import { POST } from "@/app/api/auth/agent-token/route";
import { AGENT_TOKEN_TYP, signCompactJws, verifyCompactJws } from "@/lib/crypto/jws";
import { loadInstanceSigner } from "@/lib/crypto/instanceKey";

const PASSPORT_ID = formatPassportId(ROOT_ALG, deriveKeyPair(ROOT_ALG, new Uint8Array(48).fill(6)).publicKey);
const AGENT_KEY = deriveKeyPair(INSTANCE_ALG, new Uint8Array(32).fill(6));
const AGENT_PASS_JWK = publicKeyToJwk(AGENT_KEY);
const AGENT_PID = passIdFor(AGENT_PASS_JWK);
const INSTANCE_SEED = bytesToBase64url(new Uint8Array(32).fill(7));
const ISSUER = "https://gw.example.com";

function signedRequest(
  overrides: Record<string, unknown> = {},
  { tamper }: { tamper?: (payload: Record<string, unknown>) => Record<string, unknown> } = {}
) {
  const payload = {
    passport_id: PASSPORT_ID, pid: AGENT_PID,
    ts: Date.now(),
    nonce: crypto.randomUUID(),
    aud: "billing-service",
    ...overrides,
  };
  // Signed over the raw JSON bytes, then base64url'd for transport — the same
  // canonicalisation sdk/passcontrol.ts uses for the challenge.
  const payloadBytes = utf8ToBytes(JSON.stringify(payload));
  const algorithm = overrides.pid === undefined && "pid" in overrides && overrides.passport_id === PASSPORT_ID
    ? ROOT_ALG : INSTANCE_ALG;
  const signature = bytesToBase64url(algorithm === ROOT_ALG
    ? sign(ROOT_ALG, deriveKeyPair(ROOT_ALG, new Uint8Array(48).fill(6)), payloadBytes)
    : sign(INSTANCE_ALG, AGENT_KEY, payloadBytes));

  // Tampering re-encodes the payload but keeps the ORIGINAL signature — exactly
  // what an attacker on the path can do.
  const sent = bytesToBase64url(
    tamper ? utf8ToBytes(JSON.stringify(tamper(payload))) : payloadBytes
  );

  return new Request("https://gw.example.com/api/auth/agent-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ payload: sent, signature }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.INSTANCE_SIGNING_KEY = INSTANCE_SEED;
  process.env.PASSCONTROL_ISSUER = ISSUER;
  h.rateLimitMock.mockResolvedValue({ success: true, remaining: 10 });
  h.claimNonceMock.mockResolvedValue(true);
  h.touchLastSeenMock.mockResolvedValue(undefined);
  h.readCurrentOwnerMock.mockResolvedValue(null);
  h.readKillStateMock.mockResolvedValue({ platformKill: false, userKill: false, denylist: [] });
  h.isSuspendedMock.mockResolvedValue(false);
  h.passRow.mockResolvedValue({ error: null, data: {
    pub: AGENT_PASS_JWK.pub, nbf: new Date(Date.now() - 60000).toISOString(),
    exp: new Date(Date.now() + 3600000).toISOString(), pass_revocations: [],
  } });
  h.maybeSingleMock.mockResolvedValue({
    data: { id: "agent-1", user_id: "user-1", status: "active" },
    error: null,
  });
});

describe("minting an agent token", () => {
  it("issues an EdDSA token verifiable against the instance key", async () => {
    const res = await POST(signedRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.token_type).toBe("Bearer");

    const signer = loadInstanceSigner()!;
    const verified = verifyCompactJws(body.token, signer.publicKey, { typ: AGENT_TOKEN_TYP });
    expect(verified).not.toBeNull();
    expect(verified!.claims).toMatchObject({
      iss: ISSUER,
      sub: PASSPORT_ID,
      aud: "billing-service",
      agid: "agent-1",
    });
  });

  // Not VISA_ISS. The issuer is the origin a verifier resolves the JWKS from, so
  // it must be the deployment's real https origin.
  it("issues from the configured origin, not the visa issuer constant", async () => {
    const body = await (await POST(signedRequest())).json();
    const claims = verifyCompactJws(body.token, loadInstanceSigner()!.publicKey)!.claims;

    expect(claims.iss).toBe(ISSUER);
    expect(claims.iss).not.toBe("passport.gateway");
  });

  // An issuer an attacker can choose is an issuer they can point at a key set
  // they control. It must never come from a request header.
  it("never derives the issuer from a hostile Host header", async () => {
    process.env.PASSCONTROL_ISSUER = ISSUER;
    const req = new Request("https://evil.example.com/api/auth/agent-token", {
      method: "POST",
      headers: { "content-type": "application/json", host: "evil.example.com" },
      body: await signedRequest().text(),
    });

    const body = await (await POST(req)).json();
    const claims = verifyCompactJws(body.token, loadInstanceSigner()!.publicKey)!.claims;
    expect(claims.iss).toBe(ISSUER);
  });

  it("refuses to mint when no issuer is configured", async () => {
    delete process.env.PASSCONTROL_ISSUER;
    const res = await POST(signedRequest());

    expect(res.status).toBe(501);
    expect((await res.json()).error).toBe("signing_not_configured");
  });

  it("refuses to mint when no signing key is configured", async () => {
    delete process.env.INSTANCE_SIGNING_KEY;
    expect((await POST(signedRequest())).status).toBe(501);
  });

  it("carries a published owner", async () => {
    const owner = { kind: "domain", sub: "acme.com", tier: "domain", vat: null };
    h.readCurrentOwnerMock.mockResolvedValue(owner);

    const body = await (await POST(signedRequest())).json();
    const claims = verifyCompactJws(body.token, loadInstanceSigner()!.publicKey)!.claims;
    expect(claims.own).toEqual(owner);
  });

  // Scope and budget describe this agent's relationship with THIS proxy. A
  // counterparty has no business seeing them, and the tenant id even less.
  it("carries no tenant id, scope, or budget", async () => {
    const body = await (await POST(signedRequest())).json();
    const claims = verifyCompactJws(body.token, loadInstanceSigner()!.publicKey)!.claims;

    for (const claim of ["uid", "scope", "bt", "bc", "st", "sc"]) {
      expect(claims).not.toHaveProperty(claim);
    }
  });

  it.each(["pass", "passport", "rotation grace"])("caps a pass login at the %s deadline", async (bound) => {
    const deadline = new Date((Math.floor(Date.now() / 1000) + 5) * 1000).toISOString();
    const agent = { id: "agent-1", user_id: "user-1", status: "active" };
    if (bound === "pass") {
      h.passRow.mockResolvedValue({ error: null, data: {
        pub: AGENT_PASS_JWK.pub, nbf: new Date(Date.now() - 60000).toISOString(),
        exp: deadline, pass_revocations: [],
      } });
    } else if (bound === "passport") {
      h.maybeSingleMock.mockResolvedValue({ error: null, data: { ...agent, expires_at: deadline } });
    } else {
      h.maybeSingleMock.mockResolvedValueOnce({ error: null, data: null });
      h.maybeSingleMock.mockResolvedValueOnce({ error: null, data: { ...agent, previous_valid_until: deadline } });
    }
    const response = await POST(signedRequest({ ttl: 900 }));
    expect(response.status).toBe(200);
    const { token, expires_in } = await response.json();
    expect(expires_in).toBeGreaterThan(0);
    expect(expires_in).toBeLessThanOrEqual(5);
    expect(verifyCompactJws(token, loadInstanceSigner()!.publicKey)?.claims.exp).toBe(Date.parse(deadline) / 1000);
  });

  it("refuses a pass login for an expired passport", async () => {
    h.maybeSingleMock.mockResolvedValue({ error: null, data: {
      id: "agent-1", user_id: "user-1", status: "active", expires_at: new Date(Date.now() - 1000).toISOString(),
    } });
    const response = await POST(signedRequest());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "passport_expired" });
  });

  it.each([
    [30, 60],
    [300, 300],
    [99_999, 900],
  ])("clamps a requested ttl of %s to %s", async (requested, expected) => {
    const body = await (await POST(signedRequest({ ttl: requested }))).json();
    expect(body.expires_in).toBe(expected);
  });
});

describe("the audience is part of what the agent signs", () => {
  // THE security-critical shape. If `aud` travelled beside the signature rather
  // than inside it, anything on the path could retarget a token minted for one
  // counterparty at another.
  it("rejects a token whose audience was swapped after signing", async () => {
    const res = await POST(
      signedRequest({}, { tamper: (p) => ({ ...p, aud: "payroll-service" }) })
    );

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("bad_signature");
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["oversized", "a".repeat(300)],
    ["containing a space", "billing service"],
    ["containing a newline", "billing\nservice"],
  ])("rejects an audience that is %s", async (_label, aud) => {
    const res = await POST(signedRequest({ aud }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_audience");
  });

  // The gateway has no business knowing, or approving, who an agent talks to.
  it("accepts any well-formed audience without an allowlist", async () => {
    for (const aud of ["https://partner.example.com/api", "urn:acme:billing", "a"]) {
      expect((await POST(signedRequest({ aud }))).status).toBe(200);
    }
  });
});

describe("the same guarantees as the challenge route", () => {
  it("refuses a verified replay after the existing passport gates", async () => {
    h.claimNonceMock.mockResolvedValue(false);
    const res = await POST(signedRequest());

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("replay_detected");
    // Keep status/expiry refusal precedence; both current/retired lookups run
    // before verification and only a verified proof reaches the nonce claim.
    expect(h.maybeSingleMock).toHaveBeenCalledTimes(2);
  });

  // Cloud review 2026-11-03, CP5: a proof says which door it is for. (A challenge
  // proof has no aud, so it never got this far; one that names its purpose is
  // refused for saying so.)
  it.each(["challenge", "delegated"])("refuses a proof signed for %s", async (purpose) => {
    const res = await POST(signedRequest({ purpose }));
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("wrong_purpose");
  });

  it("mints for a proof signed for agent-token", async () => {
    expect((await POST(signedRequest({ purpose: "agent-token" }))).status).toBe(200);
  });

  it("rejects a stale timestamp", async () => {
    const res = await POST(signedRequest({ ts: Date.now() - 200_000 }));
    expect((await res.json()).error).toBe("stale_timestamp");
  });

  it("rejects a forged signature", async () => {
    const req = new Request("https://gw.example.com/api/auth/agent-token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        payload: bytesToBase64url(
          utf8ToBytes(
            JSON.stringify({
              passport_id: PASSPORT_ID, pid: AGENT_PID,
              ts: Date.now(),
              nonce: "n1",
              aud: "billing",
            })
          )
        ),
        signature: bytesToBase64url(new Uint8Array(64).fill(1)),
      }),
    });

    expect((await POST(req)).status).toBe(401);
  });

  it.each(["suspended", "revoked"])("refuses to mint for a %s agent", async (status) => {
    h.maybeSingleMock.mockResolvedValue({
      data: { id: "agent-1", user_id: "user-1", status },
      error: null,
    });
    const res = await POST(signedRequest());

    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("agent_not_active");
  });

  it("refuses an unknown passport", async () => {
    h.maybeSingleMock.mockResolvedValue({ data: null, error: null });
    expect((await POST(signedRequest())).status).toBe(401);
  });

  it("rate limits by client ip", async () => {
    h.rateLimitMock.mockResolvedValue({ success: false, remaining: 0 });
    const res = await POST(signedRequest());

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });

  it("requires a JSON content type", async () => {
    const res = await POST(
      new Request("https://gw.example.com/api/auth/agent-token", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      })
    );
    expect(res.status).toBe(415);
  });
});

// Cloud review 2026-11-03, CP1: the token is verified OFFLINE by a third party for up
// to 900 s, so the kill switch has to stop it at minting time; the proxy never sees it.
// Suspend and revoke already did (they change agents.status); the platform kill, the
// tenant kill and the denylist did not.
describe("the kill switch stops minting", () => {
  const killed = (state: Record<string, unknown>) =>
    h.readKillStateMock.mockResolvedValue({ platformKill: false, userKill: false, denylist: [], ...state });

  it.each([
    ["the platform kill", { platformKill: true }],
    ["the tenant's master kill", { userKill: true }],
    ["the denylist", { denylist: ["agent-1"] }],
  ])("refuses under %s, with the proxy's opaque code", async (_name, state) => {
    killed(state);
    const res = await POST(signedRequest());
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({ error: "blocked_suspended" });
    expect(body.token).toBeUndefined();
  });

  it("refuses an agent suspended in Redis", async () => {
    h.isSuspendedMock.mockResolvedValue(true);
    const res = await POST(signedRequest());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "blocked_suspended" });
  });

  it("reads the kill state of the agent's own tenant", async () => {
    await POST(signedRequest());
    expect(h.readKillStateMock).toHaveBeenCalledWith("user-1");
    expect(h.isSuspendedMock).toHaveBeenCalledWith("agent-1");
  });

  it("another agent on the denylist does not stop this one", async () => {
    killed({ denylist: ["agent-2"] });
    expect((await POST(signedRequest())).status).toBe(200);
  });

  it("says nothing about the kill state to a caller without the key", async () => {
    killed({ userKill: true });
    const res = await POST(signedRequest({}, { tamper: (p) => ({ ...p, aud: "swapped" }) }));
    expect(res.status).toBe(401);
  });
});

describe("the existing challenge contract is untouched", () => {
  // Every SDK, the CLI, the examples and the tests depend on this shape. It is
  // the drop-in contract, and this is the change that would have broken it.
  it("still answers /api/auth/challenge with visa, token_type, expires_in, jti", async () => {
    const source = await import("node:fs").then((fs) =>
      fs.readFileSync("app/api/auth/challenge/route.ts", "utf8")
    );
    expect(source).toMatch(
      /NextResponse\.json\(\{\s*visa: token,\s*token_type: "Bearer",\s*expires_in: expSeconds,\s*jti,/
    );
    // Expiry diagnostics are an additive, warning-window-only field. Outside
    // that window the object still serializes to the original four-field
    // contract asserted above.
    expect(source).toMatch(/\.\.\.\(passportExpiry \? \{ passport_expiry: passportExpiry \} : \{\}\)/);
  });
});


it("returns the minted token when last-seen rejects", async () => {
  h.touchLastSeenMock.mockRejectedValueOnce(new Error("Redis unavailable"));
  const res = await POST(signedRequest());
  expect(res.status).toBe(200);
  expect((await res.json()).token).toEqual(expect.any(String));
});

it("A9: v1 agent-token response and signed claims preserve all public names/types additively", async () => {
  h.readCurrentOwnerMock.mockResolvedValue({ kind: "domain", sub: "example.test", tier: "domain", vat: null });
  const body = await (await POST(signedRequest())).json();
  const meta = { apiVersion: "v1", notPermission: "A valid passport is not permission; the receiving service decides." };
  expect(body).toMatchObject({ ...meta, token: expect.any(String), token_type: "Bearer", expires_in: expect.any(Number), jti: expect.any(String), kid: expect.any(String) });
  const verified = verifyCompactJws(body.token, loadInstanceSigner()!.publicKey)!;
  expect(verified.header).toMatchObject({ alg: "EdDSA", typ: AGENT_TOKEN_TYP, kid: expect.any(String) });
  expect(verified.claims).toMatchObject({ ...meta, iss: ISSUER, sub: PASSPORT_ID, aud: "billing-service", jti: expect.any(String), iat: expect.any(Number), exp: expect.any(Number), agid: expect.any(String), ver: expect.any(Number), own: { kind: "domain", sub: expect.any(String), tier: "domain", vat: null } });
});

function agentTokenWireFixture() {
  return agentWireFixture(
    { passport_id: PASSPORT_ID, pid: AGENT_PID, ts: Date.now(), nonce: crypto.randomUUID(), aud: "billing-service" },
    (bytes) => sign(INSTANCE_ALG, AGENT_KEY, bytes),
  );
}

function postAgentTokenWire(body: { payload: string; signature: string }) {
  return POST(new Request("https://gw.example.com/api/auth/agent-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

it("accepts all four agent wire spellings for the same agent-token proof", async () => {
  const body = agentTokenWireFixture();
  for (const [label, encode] of agentWireSpellings) {
    const res = await postAgentTokenWire(spellAgentWire(body, encode));
    expect.soft(res.status, label).toBe(200);
  }
});

it.each(malformedAgentWireSpellings)("rejects an agent-token wire payload with %s", async (label, encode) => {
  const body = agentTokenWireFixture();
  const res = await postAgentTokenWire({ ...body, payload: encode(body.payload) });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: label === "empty input" ? "missing_fields" : "invalid_payload" });
  expect(h.claimNonceMock).not.toHaveBeenCalled();
});

// A 2,420-byte signature has a single padding character, so removing one is the valid unpadded form.
it.each(malformedAgentWireSignatures.filter(([label]) => label !== "partial padding"))("rejects an agent-token wire signature with %s", async (label, encode) => {
  const body = agentTokenWireFixture();
  const res = await postAgentTokenWire({ ...body, signature: encode(body.signature) });
  expect(res.status).toBe(label === "empty input" ? 400 : 401);
  expect(await res.json()).toMatchObject({ error: label === "empty input" ? "missing_fields" : "bad_signature" });
  expect(h.claimNonceMock).not.toHaveBeenCalled();
});

it("refuses to issue an Ed25519 token when PQ is configured but unavailable", async () => {
  vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", INSTANCE_SEED);
  try {
    expect((await POST(signedRequest())).status).toBe(501);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("preserves the complete v1 compact JWS bytes in legacy mode", async () => {
  const millis = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(millis);
  const jti = "49c45dc9-45f1-46c1-8c31-f1c3e7637e6a";
  const uuid = vi.spyOn(crypto, "randomUUID").mockReturnValue(jti);
  try {
    const { token, expires_in } = await (await POST(signedRequest())).json();
    const iat = Math.floor(millis / 1000);
    const { kid, seed } = loadInstanceSigner()!;
    expect(token).toBe(signCompactJws({ typ: AGENT_TOKEN_TYP, kid, seed, claims: {
      ...PUBLIC_API_META, iss: ISSUER, sub: PASSPORT_ID, aud: "billing-service", jti, iat,
      exp: iat + expires_in, agid: "agent-1", own: null, ver: 1,
    } }));
  } finally {
    clock.mockRestore(); uuid.mockRestore();
  }
});

it("issues a root-certified v2 token with the Ed25519 instance seed removed", async () => {
  const { root, opSeed, rows, op } = instancePqFixture(ISSUER, Math.floor(Date.now() / 1000) - 60);
  vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", opSeed);
  vi.stubEnv("INSTANCE_ROOT_THUMBPRINT", root.thumbprint);
  vi.stubEnv("INSTANCE_SIGNING_KEY", undefined);
  h.instanceRows.mockResolvedValue({ data: rows, error: null });
  try {
    const res = await POST(signedRequest());
    expect(res.status).toBe(200);
    const { token, kid } = await res.json();
    expect(kid).toBe(op.thumbprint);
    expect(verifyInstanceAgentToken(token, await loadInstanceArtifactTrust(), ISSUER, "billing-service", 900))
      .toMatchObject({ ver: 2, sub: PASSPORT_ID, agid: "agent-1" });
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("boarding-pass agent-token proof", () => {
  const passport = deriveKeyPair(ROOT_ALG, new Uint8Array(48).fill(10));
  const passportId = formatPassportId(ROOT_ALG, passport.publicKey);
  const key = deriveKeyPair(INSTANCE_ALG, new Uint8Array(32).fill(10));
  const jwk = publicKeyToJwk(key);
  const pid = passIdFor(jwk);

  it.each([
    { name: "missing pid", passId: undefined, row: "valid", status: 403, error: "root_login_disabled" },
    { name: "invalid pid", passId: "invalid", row: "valid", status: 401, error: "pass_unknown" },
    { name: "unknown pass", passId: pid, row: "missing", status: 401, error: "pass_unknown" },
    { name: "expired pass", passId: pid, row: "expired", status: 401, error: "pass_expired" },
    { name: "revoked pass", passId: pid, row: "revoked", status: 401, error: "pass_revoked" },
    { name: "valid", passId: pid, row: "valid", status: 200, error: undefined },
  ])("$name", async ({ passId, row, status, error }) => {
    h.passRow.mockResolvedValue({ error: null, data: row === "missing" ? null : {
      pub: jwk.pub, nbf: new Date(Date.now() - 60000).toISOString(),
      exp: new Date(Date.now() + (row === "expired" ? -1000 : 60000)).toISOString(),
      pass_revocations: row === "revoked" ? [{ revoked_at: new Date().toISOString() }] : [],
    } });
    const bytes = utf8ToBytes(JSON.stringify({
      passport_id: passportId, pid: passId, ts: Date.now(),
      nonce: crypto.randomUUID(), aud: "https://door.example", purpose: "agent-token",
    }));
    const response = await POST(new Request(ISSUER + "/api/auth/agent-token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload: bytesToBase64url(bytes), signature: bytesToBase64url(sign(INSTANCE_ALG, key, bytes)) }),
    }));
    expect(response.status).toBe(status);
    if (error) expect(await response.json()).toMatchObject({ error });
  });
});

it("refuses Ed25519 passport proofs before lookup", async () => {
  const passport_id = bytesToBase64url(ed25519.getPublicKey(new Uint8Array(32).fill(9)));
  const response = await POST(signedRequest({ passport_id, pid: undefined }));
  expect(response.status).toBe(426);
  expect(await response.json()).toMatchObject({ error: "passport_algorithm_retired" });
  expect(h.maybeSingleMock).not.toHaveBeenCalled();
});

it("uses the 8 KiB agent-token limit and the 16 KiB emergency limit", async () => {
  const request = signedRequest();
  const encoded = await request.text();
  const post = (padding: number) => POST(new Request(request.url, {
    method: "POST", headers: request.headers, body: encoded + " ".repeat(padding),
  }));
  expect((await post(8192 - encoded.length)).status).toBe(200);
  expect((await post(8193 - encoded.length)).status).toBe(413);
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  try {
    expect((await (await post(16384 - encoded.length)).json()).error).toBe("lattice_signatures_refused");
    expect((await post(16385 - encoded.length)).status).toBe(413);
  } finally { vi.unstubAllEnvs(); }
});

it("refuses an slh1. root signature at the agent-token door", async () => {
  const request = signedRequest({ passport_id: PASSPORT_ID, pid: undefined });
  const body = await request.clone().json();
  const boundedShape = new Request(request.url, { method: "POST", headers: request.headers,
    body: JSON.stringify({ ...body, signature: "short" }) });
  expect(await (await POST(boundedShape)).json()).toMatchObject({ error: "root_login_disabled" });
  expect(await (await POST(request)).json()).toMatchObject({ error: "payload_too_large" });
});

it("mints a certified SLH agent token for an emergency root proof and audits it", async () => {
  const issuer = "https://emergency.example";
  vi.stubEnv("PASSCONTROL_ISSUER", issuer);
  const nbf = Math.floor(Date.now() / 1000) - 60;
  const { root, rows, rootSeed } = instancePqFixture(issuer, nbf);
  const seed = Buffer.alloc(48, 37).toString("base64url");
  const { key, thumbprint } = instanceKeyFromSeed("instance", seed, { emergency: true });
  const certificate = certifyInstanceKey({ issuer, rootSeed, key, use: "instance", nbf, emergency: true });
  h.instanceRows.mockResolvedValue({ data: [...rows, { kid: thumbprint, alg: key.alg, pub: key.pub,
    use: "instance", nbf, exp: nbf + 400 * 86400, certificate, retired_at: null }], error: null });
  vi.stubEnv("INSTANCE_PQ_EMERGENCY_SIGNING_KEY", seed);
  vi.stubEnv("INSTANCE_ROOT_THUMBPRINT", root.thumbprint);
  vi.stubEnv("LATTICE_SIGNATURES", "refuse");
  const now = Math.floor(Date.now() / 1000);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  h.maybeSingleMock.mockResolvedValue({ error: null, data: {
    id: "agent-1", user_id: "user-1", status: "active", expires_at: new Date((now + 5) * 1000).toISOString(),
  } });
  try {
    expect(await (await POST(signedRequest())).json()).toMatchObject({ error: "lattice_signatures_refused" });
    const response = await POST(signedRequest({ passport_id: PASSPORT_ID, pid: undefined, purpose: "agent-token" }));
    expect(response.status).toBe(200);
    const { token, kid, expires_in } = await response.json();
    expect(expires_in).toBe(5);
    expect(kid).toBe(thumbprint);
    expect(verifyInstanceAgentToken(token, await loadInstanceArtifactTrust(), issuer, "billing-service", 900))
      .toMatchObject({ ver: 2, sub: PASSPORT_ID, pid: null, exp: now + 5 });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ root: true, pid: null }) }));
  } finally { clock.mockRestore(); vi.unstubAllEnvs(); }
});
