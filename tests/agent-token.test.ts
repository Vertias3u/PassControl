import { beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";

import { bytesToBase64url, utf8ToBytes } from "@/lib/encoding";

const h = vi.hoisted(() => ({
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
    return { from: () => b };
  },
}));

import { POST } from "@/app/api/auth/agent-token/route";
import { AGENT_TOKEN_TYP, verifyCompactJws } from "@/lib/crypto/jws";
import { loadInstanceSigner } from "@/lib/crypto/instanceKey";

const AGENT_SEED = ed25519.utils.randomPrivateKey();
const PASSPORT_ID = bytesToBase64url(ed25519.getPublicKey(AGENT_SEED));
const INSTANCE_SEED = bytesToBase64url(new Uint8Array(32).fill(7));
const ISSUER = "https://gw.example.com";

function signedRequest(
  overrides: Record<string, unknown> = {},
  { tamper }: { tamper?: (payload: Record<string, unknown>) => Record<string, unknown> } = {}
) {
  const payload = {
    passport_id: PASSPORT_ID,
    ts: Date.now(),
    nonce: crypto.randomUUID(),
    aud: "billing-service",
    ...overrides,
  };
  // Signed over the raw JSON bytes, then base64url'd for transport — the same
  // canonicalisation sdk/passcontrol.ts uses for the challenge.
  const payloadBytes = utf8ToBytes(JSON.stringify(payload));
  const signature = bytesToBase64url(ed25519.sign(payloadBytes, AGENT_SEED));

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
              passport_id: PASSPORT_ID,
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
