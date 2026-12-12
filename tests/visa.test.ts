import { createHmac } from "node:crypto";
import { testPassBinding } from "./support/pq-pass";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { SignJWT, type JWTHeaderParameters, type JWTPayload } from "jose";
import { bytesToBase64url, utf8ToBytes } from "../lib/encoding";
import { mintVisa, verifyVisa, VISA_AUD, VISA_ISS, VISA_VER } from "../lib/auth/visa";

const STRONG_SECRET = "test-secret-test-secret-test-secret-32";
const FIXED_TIME = new Date("2026-01-01T00:00:00Z");
// Pin the PQ visa wire format with an independent Node HMAC at FIXED_TIME.
const PQ_VISA_CLAIMS: JWTPayload = {
  agid: "aid",
  uid: "uid",
  scope: [],
  bt: null,
  bc: null,
  st: 0,
  sc: 0,
  ver: 5,
  pid: testPassBinding.pid,
  cnf: { jkt: testPassBinding.pid.slice(6) },
  iss: "passport.gateway",
  aud: "llm-proxy",
  sub: testPassBinding.passportId,
  jti: "j1",
  iat: 1767225600,
  exp: 1767225900,
};
const PQ_SIGNING_INPUT = [{ alg: "HS256", typ: "JWT" }, PQ_VISA_CLAIMS]
  .map((part) => bytesToBase64url(utf8ToBytes(JSON.stringify(part))))
  .join(".");
const PQ_VISA = `${PQ_SIGNING_INPUT}.${createHmac("sha256", STRONG_SECRET).update(PQ_SIGNING_INPUT).digest("base64url")}`;

describe("work visa", () => {
  const base = {
    ...testPassBinding,
    agentId: "aid",
    userId: "uid",
    jti: "j1",
    scope: [] as { provider: string; models: string[] }[],
    budgetTokens: null,
    budgetCents: null,
    spentTokens: 0,
    spentMicrocents: 0,
  };

  beforeAll(() => {
    process.env.VISA_SECRET = STRONG_SECRET;
    process.env.VISA_TTL_SECONDS = "300";
  });

  beforeEach(() => {
    process.env.VISA_SECRET = STRONG_SECRET;
    delete process.env.VISA_SECRET_PREV;
    // These cases pin the unconfigured (legacy-namespace) visa; the suite sets an issuer for proofs.
    delete process.env.PASSCONTROL_ISSUER;
    process.env.VISA_TTL_SECONDS = "300";
  });

  it("verifies the PQ visa wire format and mints the same bytes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(FIXED_TIME);
      await expect(verifyVisa(PQ_VISA)).resolves.toMatchObject({
        agid: base.agentId,
        uid: base.userId,
        sub: base.passportId,
        jti: base.jti,
      });
      await expect(mintVisa(base)).resolves.toEqual({ token: PQ_VISA, expSeconds: 300 });

      vi.setSystemTime(FIXED_TIME.getTime() + 299_000);
      await expect(verifyVisa(PQ_VISA)).resolves.toMatchObject({ jti: base.jti });
      vi.setSystemTime(FIXED_TIME.getTime() + 300_000);
      await expect(verifyVisa(PQ_VISA)).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  const headerCases: { name: string; header: JWTHeaderParameters; expires: boolean; accepted: boolean }[] = [
    { name: "accepts a visa without typ", header: { alg: "HS256" }, expires: true, accepted: true },
    { name: "accepts a different typ", header: { alg: "HS256", typ: "visa+jwt" }, expires: true, accepted: true },
    { name: "refuses HS384", header: { alg: "HS384", typ: "JWT" }, expires: true, accepted: false },
    {
      name: "refuses an unrecognized critical header",
      header: { alg: "HS256", typ: "JWT", crit: ["fixture"], fixture: true },
      expires: true,
      accepted: false,
    },
    { name: "refuses a visa without exp", header: { alg: "HS256", typ: "JWT" }, expires: false, accepted: false },
  ];

  it.each(headerCases)("$name", async ({ header, expires, accepted }) => {
    const { exp: _exp, ...claims } = PQ_VISA_CLAIMS;
    const visa = new SignJWT(claims).setProtectedHeader(header);
    if (expires) visa.setExpirationTime("300s");
    const token = await visa.sign(utf8ToBytes(STRONG_SECRET), header.crit ? { crit: { fixture: true } } : undefined);

    expect(await verifyVisa(token)).toEqual(accepted ? expect.objectContaining({ jti: base.jti }) : null);
  });

  it("mints and verifies a visa with correct claims", async () => {
    const scope = [{ provider: "anthropic", models: ["claude-*"] }];
    const { token, expSeconds } = await mintVisa({
      ...base,
      scope,
      budgetTokens: 1000,
      budgetCents: 5,
      spentTokens: 42,
      spentMicrocents: 12_345,
    });
    expect(expSeconds).toBe(300);
    const claims = await verifyVisa(token);
    expect(claims).not.toBeNull();
    expect(claims!.sub).toBe(base.passportId);
    expect(claims!.agid).toBe("aid");
    expect(claims!.uid).toBe("uid");
    expect(claims!.jti).toBe("j1");
    expect(claims!.scope).toEqual(scope);
    expect(claims!.bt).toBe(1000);
    expect(claims!.bc).toBe(5);
    expect(claims!.st).toBe(42);
    expect(claims!.sc).toBe(12_345);
    expect(claims!.ver).toBe(VISA_VER);
    expect(claims!.cnf).toEqual({ jkt: base.pid.slice(6) });
  });

  it.each([1, 2, 3, 4])("refuses legacy visa version %i", async (ver) => {
    const legacy = await new SignJWT({
      agid: base.agentId,
      uid: base.userId,
      scope: base.scope,
      bt: base.budgetTokens,
      bc: base.budgetCents,
      st: base.spentTokens,
      sc: base.spentMicrocents,
      pid: base.pid,
      cnf: { jkt: base.pid.slice(6) },
      ver,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(VISA_ISS)
      .setAudience(VISA_AUD)
      .setSubject(base.passportId)
      .setJti(`legacy-v${ver}`)
      .setIssuedAt()
      .setExpirationTime("300s")
      .sign(utf8ToBytes(STRONG_SECRET));

    await expect(verifyVisa(legacy)).resolves.toBeNull();
  });

  it("rejects a visa missing the owner claim", async () => {
    const claims = await verifyVisa("not.a.jwt");
    expect(claims).toBeNull();
  });

  it("rejects a tampered visa", async () => {
    const { token } = await mintVisa(base);
    const tampered = token.slice(0, -3) + "AAA";
    expect(await verifyVisa(tampered)).toBeNull();
  });

  it("clamps TTL to the 300–900s range", async () => {
    process.env.VISA_TTL_SECONDS = "60";
    const { expSeconds } = await mintVisa(base);
    expect(expSeconds).toBe(300);
    process.env.VISA_TTL_SECONDS = "300";
  });

  it("rejects a primary VISA_SECRET shorter than 32 bytes", async () => {
    process.env.VISA_SECRET = "secret";
    await expect(mintVisa(base)).rejects.toThrow("VISA_SECRET must be at least 32 bytes");
  });

  it("rejects a previous rotation secret shorter than 32 bytes", async () => {
    process.env.VISA_SECRET_PREV = "short-prev";
    await expect(verifyVisa("not.a.jwt")).rejects.toThrow("VISA_SECRET_PREV must be at least 32 bytes");
  });

  it("accepts current and previous secrets when both are at least 32 bytes", async () => {
    process.env.VISA_SECRET = STRONG_SECRET;
    process.env.VISA_SECRET_PREV = "previous-secret-previous-secret-32";

    const { token } = await mintVisa(base);
    await expect(verifyVisa(token)).resolves.toMatchObject({
      sub: base.passportId,
      agid: "aid",
      uid: "uid",
    });
  });
});
