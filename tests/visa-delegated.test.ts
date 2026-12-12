import { pqPass, testPass, testPassBinding } from "./support/pq-pass";
// Bet D slice 3 (plans/delegation-design.md §5, §13): the delegated visa, ver 6.
// `sub` stays the ROOT passport, so every passport-keyed check (kill, suspend,
// denylist, budget) applies to the whole tree; the worker's key goes in `act` and
// `cnf`, so only the worker can make a sender proof. No v1/v2 rule is loosened.
import { beforeEach, describe, expect, it } from "vitest";
import { SignJWT, decodeJwt } from "jose";
import { mintDelegatedVisa, mintVisa, verifyVisa, VISA_AUD, VISA_DELEGATED_VER, VISA_ISS } from "../lib/auth/visa";

const SECRET = "test-secret-test-secret-test-secret-32";
const ROOT = testPass.passportId;
const workerPass = pqPass(9);
const WORKER = workerPass.passportId;
const NOW = Math.floor(Date.now() / 1000);
const DC = [{ sub: ROOT, pid: testPass.pid, dlg: "jti-0000000000000001", cap: 50_000_000, iat: NOW - 10, exp: NOW + 3600 }];
const base = {
  ...testPassBinding,
  agentId: "aid",
  userId: "uid",
  jti: "visa-1",
  scope: [{ provider: "anthropic", models: ["claude-haiku-4-5"] }],
  budgetTokens: null,
  budgetCents: null,
  spentTokens: 0,
  spentMicrocents: 0,
};
const delegated = {
  ...base,
  actor: WORKER,
  pid: workerPass.pid,
  delegationJti: "jti-0000000000000001",
  depth: 1,
  chainHash: "c".repeat(43),
  links: DC,
};

beforeEach(() => {
  process.env.VISA_SECRET = SECRET;
  delete process.env.VISA_SECRET_PREV;
  process.env.VISA_TTL_SECONDS = "300";
});

/** Sign arbitrary claims with the real secret: a forged-but-validly-signed visa. */
async function forge(claims: Record<string, unknown>) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(VISA_ISS)
    .setAudience(VISA_AUD)
    .setSubject(ROOT)
    .setJti("visa-x")
    .setIssuedAt()
    .setExpirationTime("300s")
    .sign(new TextEncoder().encode(SECRET));
}
const body = { pid: workerPass.pid, agid: "aid", uid: "uid", scope: [], bt: null, bc: null, st: 0, sc: 0 };
const act = { sub: WORKER, dlg: "jti-0000000000000001", dep: 1, ch: "c".repeat(43) };

describe("mintDelegatedVisa", () => {
  it("names the root passport as sub, the worker in act and cnf, the caps in dc", async () => {
    const { token } = await mintDelegatedVisa(delegated);
    const claims = await verifyVisa(token);
    expect(claims).toMatchObject({
      sub: ROOT,
      agid: "aid",
      ver: VISA_DELEGATED_VER,
      cnf: { jkt: workerPass.pid.slice(6) },
      act: { sub: WORKER, dlg: "jti-0000000000000001", dep: 1, ch: "c".repeat(43) },
      dc: DC,
    });
  });

  it("uses the visa root as the first link's signing passport", async () => {
    const { sub: _root, ...first } = DC[0]!;
    const { token } = await mintDelegatedVisa({ ...delegated, links: [first] });
    expect(await verifyVisa(token)).toMatchObject({
      sub: ROOT, pid: workerPass.pid, dc: [first],
    });
  });

  it("never outlives the delegation it was minted under", async () => {
    const { token, expSeconds } = await mintDelegatedVisa({ ...delegated, links: [{ ...DC[0]!, exp: NOW + 60 }] });
    const exp = decodeJwt(token).exp!;
    expect(exp).toBeLessThanOrEqual(NOW + 61);
    expect(expSeconds).toBeLessThanOrEqual(61);
  });

  it("refuses to mint a malformed delegation rather than signing it", async () => {
    await expect(mintDelegatedVisa({ ...delegated, links: [] })).rejects.toThrow();
    await expect(mintDelegatedVisa({ ...delegated, actor: "nope" })).rejects.toThrow();
    await expect(mintDelegatedVisa({ ...delegated, delegationJti: "jti-other0000000000" })).rejects.toThrow();
  });
});

describe("verifyVisa: the v6 branch", () => {
  it("refuses a v6 whose cnf binds the ROOT key: only the worker may prove", async () => {
    expect(await verifyVisa(await forge({ ...body, ver: 6, cnf: { jkt: testPass.pid.slice(6) }, act, dc: DC }))).toBeNull();
  });
  it("refuses a v6 without act, or without dc", async () => {
    expect(await verifyVisa(await forge({ ...body, ver: 6, cnf: { jkt: workerPass.pid.slice(6) }, dc: DC }))).toBeNull();
    expect(await verifyVisa(await forge({ ...body, ver: 6, cnf: { jkt: workerPass.pid.slice(6) }, act }))).toBeNull();
  });
  it.each([
    ["a bad worker key", { act: { ...act, sub: "nope" } }],
    ["a depth that disagrees with dc", { act: { ...act, dep: 2 } }],
    ["a leaf that is not dc's last link", { act: { ...act, dlg: "jti-9999999999999999" } }],
    ["a non-integer cap", { dc: [{ ...DC[0]!, cap: 1.5 }] }],
  ])("refuses a v6 with %s", async (_l, over) => {
    expect(await verifyVisa(await forge({ ...body, ver: 6, cnf: { jkt: workerPass.pid.slice(6) }, act, dc: DC, ...over }))).toBeNull();
  });
  it("refuses a standard visa bound to a different pass", async () => {
    expect(await verifyVisa(await forge({ ...body, ver: 5, pid: testPass.pid, cnf: { jkt: workerPass.pid.slice(6) } }))).toBeNull();
    expect(await verifyVisa(await forge({ ...body, ver: 5, pid: testPass.pid, cnf: { jkt: workerPass.pid.slice(6) }, act, dc: DC }))).toBeNull();
  });
  it("refuses act or dc on a standard visa with a correct cnf", async () => {
    expect(await verifyVisa(await forge({ ...body, ver: 5, pid: testPass.pid, cnf: { jkt: testPass.pid.slice(6) }, act }))).toBeNull();
    expect(await verifyVisa(await forge({ ...body, ver: 5, pid: testPass.pid, cnf: { jkt: testPass.pid.slice(6) }, dc: DC }))).toBeNull();
    expect(await verifyVisa(await forge({ ...body, ver: 1, act }))).toBeNull();
  });
  it("an ordinary visa still verifies, with no act", async () => {
    const claims = await verifyVisa((await mintVisa(base)).token);
    expect(claims?.ver).toBe(5);
    expect(claims?.act).toBeUndefined();
  });
});

// Review #3 (1.9.0): verifyVisa refuses any scope claim validateScopes refuses, so a
// mint that signs one hands the agent a visa that fails on every call and looks like
// a broken passport. Both mints refuse to sign what verifyVisa would not accept.
describe("a scope verifyVisa would refuse is never signed", () => {
  const bad: [string, unknown][] = [
    ["an unknown provider", [{ provider: "not-a-provider", models: ["m-1"] }]],
    ["an unusable model pattern", [{ provider: "anthropic", models: [""] }]],
    ["a non-array scope", { provider: "anthropic", models: ["claude-*"] }],
  ];
  it.each(bad)("mintVisa refuses %s", async (_label, scope) => {
    await expect(mintVisa({ ...base, scope: scope as never })).rejects.toThrow("malformed scope for a visa");
  });
  it.each(bad)("mintDelegatedVisa refuses %s", async (_label, scope) => {
    await expect(mintDelegatedVisa({ ...delegated, scope: scope as never })).rejects.toThrow("malformed scope for a visa");
  });
  it("still signs a well-formed scope that verifyVisa accepts", async () => {
    const { token } = await mintVisa(base);
    expect((await verifyVisa(token))?.scope).toEqual(base.scope);
  });
});
