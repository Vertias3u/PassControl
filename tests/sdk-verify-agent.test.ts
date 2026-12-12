import { afterEach, expect, it, vi } from "vitest";
// These tests exercise the Ed25519 verification logic with Cloud's issuer, as
// before T0.3. With Cloud's PQ root pinned in cli/cloud-root.json, a hosted
// Ed25519 artifact needs an archive proof instead (tests/cloud-root-ed25519-cutover.test.ts),
// so the embedded pin is blanked here to keep that logic covered.
vi.mock("@/cli/cloud-root.json", () => ({ default: { issuer: "https://passcontrol.vertias.eu", thumbprint: "" } }));
import { ed25519 } from "@noble/curves/ed25519";
import { createHmac } from "node:crypto";
import * as sdk from "@/sdk/verify";
import { signCompactJws } from "@/lib/crypto/jws";
import { buildRevocationListClaims } from "@/lib/revocation-list";
import { withNonzeroTrailingBits } from "./helpers/ed25519-encoding";
const issuer = "https://passcontrol.vertias.eu";
const seed = new Uint8Array(32).fill(6);
const pub = ed25519.getPublicKey(seed);
const key = { kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: "ours", x: Buffer.from(pub).toString("base64url") };
const now = () => Math.floor(Date.now() / 1000);
const claims = (extra = {}) => ({ iss: issuer, sub: "passport", agid: "agent", own: null, aud: "door", iat: now(), exp: now() + 300, jti: "unique", ver: 1, ...extra });
const token = (extra = {}, kid = "ours", typ = "passcontrol-agent+jwt") => signCompactJws({ seed, kid, typ, claims: claims(extra) });
const transport = () => vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ keys: [key] }, { headers: { etag: '"keys"' } }));
const check = (t = token(), fetch = transport(), options = {}) => sdk.verifyAgent(t, { audience: "door", fetch, ...options });
afterEach(() => vi.useRealTimers());
it("B1: exported door helper defaults to the hosted issuer and returns identity, not permission", async () => {
  expect(await check()).toEqual({ ok: true, passport: "passport", owner: null, tier: "unverified", issuer,
    notPermission: "A valid passport is not permission; the receiving service decides." });
});
it("B2: an unknown issuer never fetches, even when it signs a claimed verified owner", async () => {
  const f = transport();
  expect(await check(token({ iss: "https://fake.test", own: { kind: "idv", sub: "fake", tier: "idv", vat: null } }), f)).toEqual({ ok: false, reason: "untrusted_issuer" });
  expect(f).not.toHaveBeenCalled();
});
it("B3: explicitly trusted self-host can verify, and the returned owner is narrowed", async () => {
  const f = transport();
  expect(await check(token({ iss: "https://self.test", own: { kind: "domain", sub: "example.test", tier: "domain", vat: null, secret: "drop" } }), f, { trustedIssuers: ["https://self.test"] }))
    .toMatchObject({ ok: true, issuer: "https://self.test", tier: "domain", owner: { kind: "domain", sub: "example.test", tier: "domain", vat: null } });
  const result = await check(token({ own: { kind: "domain", sub: "example.test", tier: "domain", vat: null, secret: "drop" } }));
  expect(JSON.stringify(result)).not.toContain("drop");
  expect(f.mock.calls[0]?.[0]).toBe("https://self.test/.well-known/jwks.json");
});
const impostors = [
  "https://passcontrol-vertias.eu", "https://passcontrol.vertias.eu.evil.com", "http://passcontrol.vertias.eu",
  "https://pаsscontrol.vertias.eu", "https://passcontrol.vеrtias.eu", "https://passcоntrol.vertias.eu",
  "https://рasscontrol.vertias.eu", "https://passсontrol.vertias.eu", "https://passcontrol.хertias.eu",
  "https://pаssсontrol.vertias.eu", "https://xn--psscontrol-zqi.vertias.eu", "https://ｐａｓｓｃｏｎｔｒｏｌ.vertias.eu",
  "https://passcontrol.vertıas.eu", "https://passcontrol.vertias.eu.", "https://passcontrol.vertias.eu:8443",
  "https://x@passcontrol.vertias.eu", "https://passcontrol.vertias.eu/path", "https://passcontrol.vertias.eu?x=y",
  "https://passcontrol.vertias.eu#x", "https://169.254.169.254", "https://localhost", "https://10.0.0.1",
];
it.each(impostors)("B4: refuses issuer %s without network", async (iss) => {
  const f = transport();
  expect(await check(token({ iss }), f)).toEqual({ ok: false, reason: "untrusted_issuer" });
  expect(f).not.toHaveBeenCalled();
});
it.each(["https://pаsscontrol.vertias.eu", "https://xn--psscontrol-zqi.vertias.eu", "http://self.test", "https://x@self.test"])("B5: invalid trusted entry %s cannot bypass origin rules", async (iss) => {
  const f = transport();
  expect(await check(token({ iss }), f, { trustedIssuers: [iss] })).toEqual({ ok: false, reason: "untrusted_issuer" });
  expect(f).not.toHaveBeenCalled();
});
it("B6: key fetches use only the trusted origin, no redirects and a signal", async () => {
  const f = transport(); await check(token(), f);
  expect(f).toHaveBeenCalledWith(`${issuer}/.well-known/jwks.json`, expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }));
});
it.each([301, 302, 307, 308])("B7: HTTP %s redirect refused", async (status) => {
  const f = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status, headers: { location: "https://169.254.169.254" } }));
  expect(await check(token(), f)).toEqual({ ok: false, reason: "jwks_unreachable" }); expect(f).toHaveBeenCalledTimes(1);
});
it("B8: followed redirect response refused even from an injected fetch", async () => {
  const res = Response.json({ keys: [key] }); Object.defineProperty(res, "redirected", { value: true });
  expect(await check(token(), vi.fn<typeof fetch>().mockResolvedValue(res))).toEqual({ ok: false, reason: "jwks_unreachable" });
});
it.each([true, false])("B9: oversized JWKS refused, advertised=%s", async (advertised) => {
  const payload = JSON.stringify({ keys: [key], padding: "x".repeat(300_000) });
  const f = vi.fn<typeof fetch>().mockResolvedValue(new Response(payload, { headers: advertised ? { "content-length": String(payload.length) } : {} }));
  expect(await check(token(), f)).toEqual({ ok: false, reason: "jwks_unreachable" });
});
it("B10: timeout also covers a fetch that ignores abort", async () => {
  vi.useFakeTimers(); const pending = check(token(), vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {})));
  await vi.advanceTimersByTimeAsync(3001);
  expect(await pending).toEqual({ ok: false, reason: "jwks_unreachable" });
});
it("B11: timeout covers a stalled response body", async () => {
  vi.useFakeTimers(); const pending = check(token(), vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({ start() {} }))));
  await vi.advanceTimersByTimeAsync(3001); expect(await pending).toEqual({ ok: false, reason: "jwks_unreachable" });
});
it("B12: second call uses memory cache; expired cache revalidates with ETag", async () => {
  vi.useFakeTimers(); const f = transport(); const t = token({ exp: now() + 900 });
  expect((await check(t, f)).ok).toBe(true); expect((await check(t, f)).ok).toBe(true); expect(f).toHaveBeenCalledTimes(1);
  f.mockImplementation(async () => new Response(null, { status: 304 }));
  await vi.advanceTimersByTimeAsync(300001);
  expect((await check(t, f, { maxAgeSeconds: 900 })).ok).toBe(true);
  expect(new Headers(f.mock.calls[1]?.[1]?.headers).get("if-none-match")).toBe('"keys"');
});
it.each(["none", "HS256", "RS256"])("B13: refuses %s algorithm", async (alg) => {
  const header = Buffer.from(JSON.stringify({ alg, typ: "passcontrol-agent+jwt", kid: "ours" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims())).toString("base64url");
  const unsigned = `${header}.${payload}`;
  const signature = alg === "HS256" ? createHmac("sha256", pub).update(unsigned).digest("base64url") : "";
  expect((await check(`${unsigned}.${signature}`)).ok).toBe(false);
});
it("B14: kid must be published exactly, no missing kid wildcard", async () => {
  const f = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ keys: [{ ...key, kid: undefined }] }));
  expect(await check(token(), f)).toEqual({ ok: false, reason: "unknown_key" });
  expect(await check(token({}, "unknown"))).toEqual({ ok: false, reason: "unknown_key" });
});
it("B15: wrong audience refused", async () => { expect(await check(token({ aud: "another-door" }))).toEqual({ ok: false, reason: "wrong_audience" }); });
it("B16: expired token refused", async () => { expect(await check(token({ iat: now() - 301, exp: now() - 1 }))).toEqual({ ok: false, reason: "expired" }); });
it("B17: not-yet-valid token refused", async () => { expect(await check(token({ nbf: now() + 60 }))).toEqual({ ok: false, reason: "not_yet_valid" }); });
it("B18: old token refused at caller's maximum age", async () => { expect(await check(token({ iat: now() - 121 }), transport(), { maxAgeSeconds: 120 })).toEqual({ ok: false, reason: "too_old" }); });
it("B19: future issue date refused", async () => { expect(await check(token({ iat: now() + 60 }))).toEqual({ ok: false, reason: "not_yet_valid" }); });
it("B20: malformed or mistyped claims fail closed", async () => {
  for (const extra of [{ iat: undefined }, { iat: "1" }, { exp: null }, { sub: null }, { ver: 999 }, { nbf: "tomorrow" }, { own: { tier: "invented" } }]) expect((await check(token(extra))).ok).toBe(false);
});
const listToken = (extra = {}, typ = "passcontrol-crl+jws") => signCompactJws({ seed, kid: "ours", typ,
  claims: { ...buildRevocationListClaims({ issuer, entries: [] }), ...extra } });
function listFetch(list: string) { return vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).endsWith("jwks.json") ? Response.json({ keys: [key] }) : new Response(list, { headers: { etag: '"list"' } })); }
it("B21: optional signed revocation check rejects a revoked passport and caches the list", async () => {
  const f = listFetch(listToken({ entries: [{ id: "passport", notValidAfter: new Date(Date.now() - 1000).toISOString() }] }));
  const opts = { revocation: { maxAgeSeconds: 300 } };
  expect(await check(token(), f, opts)).toEqual({ ok: false, reason: "revoked" });
  expect(await check(token(), f, opts)).toEqual({ ok: false, reason: "revoked" }); expect(f).toHaveBeenCalledTimes(2);
});
it("B22: fresh list allows an unrevoked passport; future retirement is not yet revoked", async () => {
  expect((await check(token(), listFetch(listToken()), { revocation: { maxAgeSeconds: 300 } })).ok).toBe(true);
  expect((await check(token(), listFetch(listToken({ entries: [{ id: "passport", notValidAfter: new Date(Date.now() + 60000).toISOString() }] })), { revocation: { maxAgeSeconds: 300 } })).ok).toBe(true);
});
it("B23: signed list older than requested freshness refused", async () => {
  expect(await check(token(), listFetch(listToken({ iat: now() - 301 })), { revocation: { maxAgeSeconds: 300 } })).toEqual({ ok: false, reason: "stale_revocations" });
});
it("B24: invalid signature, type, issuer or shape cannot stand in for a list", async () => {
  for (const list of [listToken().slice(0, -8) + 'AAAAAAAA', listToken({}, "passcontrol-agent+jwt"), listToken({ iss: "https://fake.test" }), listToken({ entries: null }), listToken({ entries: [{ id: "passport", notValidAfter: "bad" }] })]) {
    expect((await check(token(), listFetch(list), { revocation: { maxAgeSeconds: 300 } })).ok).toBe(false);
  }
});
it("B25: revocation failure is closed and distinguishable from revocation", async () => {
  const f = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).endsWith("jwks.json") ? Response.json({ keys: [key] }) : new Response(null, { status: 503 }));
  expect(await check(token(), f, { revocation: { maxAgeSeconds: 300 } })).toEqual({ ok: false, reason: "revocation_unavailable" });
});
it("B29: malformed signature encoding returns a refusal instead of throwing", async () => {
  for (const signature of ["%", "a"]) {
    const t = token().split(".").slice(0, 2).join(".") + "." + signature;
    await expect(check(t)).resolves.toMatchObject({ ok: false });
  }
});
it("B30: no token signature can be accepted with a missing or wrong key id", async () => {
  const t = token().split('.');
  t[0] = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "passcontrol-agent+jwt" })).toString("base64url");
  expect(await check(t.join('.'))).toEqual({ ok: false, reason: "unknown_key" });
});
it("B31: cached revocation freshness is checked on every use, including after a 304", async () => {
  vi.useFakeTimers(); const f = listFetch(listToken()); const opts = { revocation: { maxAgeSeconds: 60 } };
  expect((await check(token(), f, opts)).ok).toBe(true);
  await vi.advanceTimersByTimeAsync(61000);
  expect(await check(token(), f, opts)).toEqual({ ok: false, reason: "stale_revocations" });
});
it("B32: revocation JWKS key id and critical-header rules are strict too", async () => {
  const parts = listToken().split('.');
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "passcontrol-crl+jws" })).toString("base64url");
  const signed = `${header}.${parts[1]}`;
  const list = `${signed}.${Buffer.from(ed25519.sign(new TextEncoder().encode(signed), seed)).toString("base64url")}`;
  expect(await check(token(), listFetch(list), { revocation: { maxAgeSeconds: 300 } })).toEqual({ ok: false, reason: "revocation_unavailable" });
});
it("B33: a late 304 after timeout cannot refresh the key cache", async () => {
  vi.useFakeTimers(); const f = transport(); const t = token({ exp: now() + 900 });
  const opts = { maxAgeSeconds: 900 };
  expect((await check(t, f, opts)).ok).toBe(true);
  await vi.advanceTimersByTimeAsync(300001);
  let resolve!: (r: Response) => void;
  f.mockImplementation(() => new Promise((r) => { resolve = r; }));
  const pending = check(t, f, opts);
  await vi.advanceTimersByTimeAsync(3001);
  expect(await pending).toEqual({ ok: false, reason: "jwks_unreachable" });
  resolve(new Response(null, { status: 304 }));
  await vi.advanceTimersByTimeAsync(0);
  f.mockResolvedValue(new Response(null, { status: 503 }));
  expect(await check(t, f, opts)).toEqual({ ok: false, reason: "jwks_unreachable" });
});
it("B34: a cached list revalidated with 304 cannot extend its signed freshness", async () => {
  vi.useFakeTimers(); const f = listFetch(listToken()); const t = token({ exp: now() + 900 });
  const opts = { maxAgeSeconds: 900, revocation: { maxAgeSeconds: 300 } };
  expect((await check(t, f, opts)).ok).toBe(true);
  await vi.advanceTimersByTimeAsync(301000);
  f.mockImplementation(async () => new Response(null, { status: 304 }));
  expect(await check(t, f, opts)).toEqual({ ok: false, reason: "stale_revocations" });
});

it('subscription door identity needs only a passport token and JWKS; no provider key or visa fetch', async () => {
  const f = transport();
  const sub = Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(18))).toString('base64url');
  const t = token({ sub, aud: 'https://shop.example' });
  expect(await sdk.verifyAgent(t, { audience: 'https://shop.example', fetch: f })).toMatchObject({ ok: true, passport: sub });
  expect(f.mock.calls.map(([url]) => String(url))).toEqual([`${issuer}/.well-known/jwks.json`]);
  expect(await sdk.verifyAgent(t, { audience: 'https://other.example', fetch: f })).toMatchObject({ ok: false, reason: 'wrong_audience' });
});

it("rejects a noncanonical agent-token signature (nonzero trailing bits) before fetching JWKS", async () => {
  const strictIssuer = "https://token-strict.test";
  const parts = token({ iss: strictIssuer }).split(".");
  const mutated = `${parts[0]}.${parts[1]}.${withNonzeroTrailingBits(parts[2]!)}`;
  const f = transport();
  expect(await sdk.verifyAgent(mutated, { audience: "door", trustedIssuers: [strictIssuer], fetch: f }))
    .toEqual({ ok: false, reason: "malformed" });
  expect(f).not.toHaveBeenCalled();
});

it("rejects a noncanonical revocation-list signature (nonzero trailing bits) before parsing claims or entering verifySigned", async () => {
  const strictIssuer = "https://crl-strict.test";
  const rawList = signCompactJws({
    seed,
    kid: "ours",
    typ: "passcontrol-crl+jws",
    claims: buildRevocationListClaims({ issuer: strictIssuer, entries: [] }),
  });
  const listParts = rawList.split(".");
  const mutatedList = `${listParts[0]}.${listParts[1]}.${withNonzeroTrailingBits(listParts[2]!)}`;
  let parseSpy: ReturnType<typeof vi.spyOn> | undefined;
  const f = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (String(url).endsWith("jwks.json")) return Response.json({ keys: [key] });
    parseSpy = vi.spyOn(JSON, "parse");
    return new Response(mutatedList, { headers: { etag: '"list"' } });
  });
  try {
    expect(await sdk.verifyAgent(token({ iss: strictIssuer }), {
      audience: "door",
      trustedIssuers: [strictIssuer],
      fetch: f,
      revocation: { maxAgeSeconds: 300 },
    })).toEqual({ ok: false, reason: "revocation_unavailable" });
    expect(parseSpy).toBeDefined();
    expect(parseSpy).not.toHaveBeenCalled();
  } finally {
    parseSpy?.mockRestore();
  }
});

it("B9: accepts a valid 200 KB JWKS at a strict door", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ keys: [key], padding: "x".repeat(200_000) }));
  expect(await check(token(), fetch)).toMatchObject({ ok: true });
});
