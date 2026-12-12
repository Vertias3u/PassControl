import { afterEach, beforeEach, expect, it, vi } from "vitest";
// These tests exercise the Ed25519 verification logic with Cloud's issuer, as
// before T0.3. With Cloud's PQ root pinned in cli/cloud-root.json, a hosted
// Ed25519 artifact needs an archive proof instead (tests/cloud-root-ed25519-cutover.test.ts),
// so the embedded pin is blanked here to keep that logic covered.
vi.mock("@/cli/cloud-root.json", () => ({ default: { issuer: "https://passcontrol.vertias.eu", thumbprint: "" } }));
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import * as door from "@/sdk/verify";
import { ROOT_ALG, rootThumbprint } from "@/cli/pq-core.mjs";
import { signAgentRequest, MemorySeenNonce, AGENT_DIRECTORY_MEDIA_TYPE } from "@/sdk/agent-request";
const seed = new Uint8Array(32).fill(17);
const id = Buffer.from(ed25519.getPublicKey(seed)).toString("base64url");
const kid = Buffer.from(sha256(new TextEncoder().encode(JSON.stringify({ crv: "Ed25519", kty: "OKP", x: id })))).toString("base64url");
const issuer = "https://passcontrol.vertias.eu";
const directory = `${issuer}/agents/${id}/keys`;
const note = "A valid passport is not permission; the receiving service decides.";
const key = { kty: "OKP", crv: "Ed25519", x: id, kid, use: "sig", alg: "EdDSA" };
const response = (keys: unknown[] = [key]) => new Response(JSON.stringify({ keys }), { headers: { "content-type": AGENT_DIRECTORY_MEDIA_TYPE, etag: '"key"' } });
const transport = () => vi.fn<typeof fetch>().mockImplementation(async () => response());
const signed = () => signAgentRequest(new Request("https://door.test/path?q=1"), { passportId: id, privateKey: seed, issuer, expiresIn: 60 });
// Independent RFC base producer: verifier tests are not limited to the SDK's output.
function fixture(over: { created?: number; expires?: number; alg?: string; keyid?: string; directory?: string; components?: string[]; label?: string; params?: string } = {}) {
  const req = new Request("https://door.test/path?q=1");
  const now = Math.floor(Date.now()/1000), label = over.label ?? "other";
  const components = over.components ?? ['"@authority"', '"@method"', '"@target-uri"', `"signature-agent";key="${label}"`];
  const values: Record<string,string> = { '"@authority"': "door.test", '"@method"': "GET", '"@target-uri"': req.url, [`"signature-agent";key="${label}"`]: `"${over.directory ?? directory}"` };
  const params = over.params ?? `(${components.join(" ")});tag="web-bot-auth";nonce="test-nonce-0123456789abcdef";keyid="${over.keyid ?? kid}";expires=${over.expires ?? now+60};created=${over.created ?? now};alg="${over.alg ?? "ed25519"}"`;
  const base = components.map(c => `${c}: ${values[c]}`).concat(`"@signature-params": ${params}`).join("\n");
  req.headers.set("signature-agent", `${label}="${over.directory ?? directory}"`);
  req.headers.set("signature-input", `${label}=${params}`);
  req.headers.set("signature", `${label}=:${Buffer.from(ed25519.sign(new TextEncoder().encode(base), seed)).toString("base64")}:`);
  return req;
}
afterEach(() => { vi.useRealTimers(); });
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z")); });
it("verifies SDK and independent signatures, returning identity and the same permission caveat", async () => {
  for (const req of [await signed(), fixture(), fixture({ components: ['"@method"', '"@target-uri"', '"@authority"', '"signature-agent";key="other"'] })]) {
    const fetch = transport();
    expect(await door.verifyAgentRequest(req, { fetch })).toMatchObject({ ok: true, passport: id, issuer, notPermission: note });
    expect(fetch.mock.calls[0]![0]).toBe(directory);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: "error", credentials: "omit", signal: expect.any(AbortSignal) });
  }
});
it.each(["localhost", "127.0.0.1", "169.254.169.254", "10.1.2.3", "untrusted.test"])("never fetches Signature-Agent host %s", async host => {
  const fetch = transport(); const req = fixture({ directory: `https://${host}/agents/${id}/keys` });
  expect((await door.verifyAgentRequest(req, { fetch })).ok).toBe(false); expect(fetch).not.toHaveBeenCalled();
});
it.each(["https://localhost", "https://127.0.0.1", "https://169.254.169.254", "https://10.1.2.3", "https://[::1]", "https://172.16.0.1", "https://192.168.1.1"])("private literal remains unfetchable even if explicitly trusted: %s", async origin => {
  const fetch = transport();
  expect((await door.verifyAgentRequest(fixture({ directory: `${origin}/agents/${id}/keys` }), { fetch, trustedIssuers: [origin] })).ok).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});
it.each(["http://passcontrol.vertias.eu", "https://PASSCONTROL.vertias.eu", "https://passcontrol.vertias.eu:443", "https://passcontrol.vertias.eu.", "https://xn--lookalike.test", "https://pásscontrol.vertias.eu", "https://passcontrol.vertias.eu@evil.test"])("uses exact ASCII issuer rules for %s", async origin => {
  const fetch = transport();
  expect((await door.verifyAgentRequest(fixture({ directory: `${origin}/agents/${id}/keys` }), { fetch, trustedIssuers: [origin] })).ok).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});
it("self-host trust replaces the default and permits a bare canonical origin", async () => {
  const origin = "https://self.test:8443"; const fetch = transport();
  expect((await door.verifyAgentRequest(fixture({ directory: `${origin}/agents/${id}/keys` }), { fetch, trustedIssuers: [origin] })).ok).toBe(true);
  fetch.mockClear(); expect((await door.verifyAgentRequest(fixture(), { fetch, trustedIssuers: [origin] })).ok).toBe(false); expect(fetch).not.toHaveBeenCalled();
});
it.each([`/wrong/${id}`, `/agents/${id}/keys?secret=1`, `/agents/${id}/keys#x`, `/agents/bad!/keys`, `/agents/${id}/keys/`])("never fetches non-directory paths: %s", async path => {
  const fetch = transport();
  expect((await door.verifyAgentRequest(fixture({ directory: issuer+path }), { fetch })).ok).toBe(false); expect(fetch).not.toHaveBeenCalled();
});
it("refuses a redirect rather than following it", async () => {
  const fetch = transport().mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
  expect((await door.verifyAgentRequest(await signed(), { fetch })).ok).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("refuses a response a custom transport already redirected", async () => {
  const res = response(); Object.defineProperty(res, "redirected", { value: true });
  const fetch = transport().mockResolvedValue(res);
  expect((await door.verifyAgentRequest(await signed(), { fetch })).ok).toBe(false);
});
it.each([true, false])("refuses oversized directory (declared length=%s)", async declared => {
  const fetch = transport().mockResolvedValue(new Response(" ".repeat(65_537), { headers: { "content-type": AGENT_DIRECTORY_MEDIA_TYPE, ...(declared ? { "content-length": "65537" } : {}) } }));
  expect((await door.verifyAgentRequest(await signed(), { fetch })).ok).toBe(false);
});
it.each(["fetch", "body"])("bounds slow directory %s, even when the transport ignores abort", async kind => {
  const fetch = transport().mockImplementation(() => kind === "fetch" ? new Promise(() => {}) : Promise.resolve(new Response(new ReadableStream({ start() {} }), { headers: { "content-type": AGENT_DIRECTORY_MEDIA_TYPE } })));
  const pending = door.verifyAgentRequest(await signed(), { fetch });
  await vi.advanceTimersByTimeAsync(3001);
  expect((await pending).ok).toBe(false);
  expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
});
it.each(["https://other.test/path?q=1", "https://door.test/other?q=1", "https://door.test/path?q=2"])("refuses replay to altered target %s", async target => {
  const req = await signed();
  expect((await door.verifyAgentRequest(new Request(target, { headers: req.headers }), { fetch: transport() })).ok).toBe(false);
});
it("refuses changed @method", async () => {
  const req = await signed(); expect((await door.verifyAgentRequest(new Request(req.url, { method: "DELETE", headers: req.headers }), { fetch: transport() })).ok).toBe(false);
});
it("refuses a changed covered Signature-Agent directory", async () => {
  const req = await signed(); req.headers.set("signature-agent", `pc="${issuer}/agents/${Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(2))).toString("base64url")}/keys"`);
  expect((await door.verifyAgentRequest(req, { fetch: transport() })).ok).toBe(false);
});
it.each(["expired", "future", "too_old", "backwards"])("refuses freshness case %s before fetch", async kind => {
  const now = Math.floor(Date.now()/1000); const fetch = transport();
  const overrides = { expired: { created: now-60, expires: now }, future: { created: now+1 }, too_old: { created: now-301, expires: now+60 }, backwards: { created: now, expires: now-1 } };
  expect((await door.verifyAgentRequest(fixture(overrides[kind as keyof typeof overrides]), { fetch })).ok).toBe(false); expect(fetch).not.toHaveBeenCalled();
});
it("enforces the caller's maxAgeSeconds", async () => {
  const now = Math.floor(Date.now()/1000);
  expect((await door.verifyAgentRequest(fixture({ created: now-11 }), { fetch: transport(), maxAgeSeconds: 10 })).ok).toBe(false);
});
it("refuses keyid missing from the directory", async () => {
  const fetch = transport();
  const absent = Buffer.alloc(32, 1).toString("base64url");
  expect(await door.verifyAgentRequest(fixture({ keyid: absent }), { fetch })).toEqual({ ok: false, reason: "unknown_key" });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("refuses a revoked passport whose directory no longer contains the key, including after a successful verification", async () => {
  const fetch = transport(); const req = await signed();
  expect((await door.verifyAgentRequest(req, { fetch })).ok).toBe(true);
  fetch.mockImplementation(async () => response([]));
  expect((await door.verifyAgentRequest(req, { fetch })).ok).toBe(false); expect(fetch).toHaveBeenCalledTimes(2);
});
it.each(["rsa-pss-sha512", "EdDSA", "hmac-sha256", "none"])("refuses algorithm %s before fetch", async alg => {
  const fetch = transport(); expect((await door.verifyAgentRequest(fixture({ alg }), { fetch })).ok).toBe(false); expect(fetch).not.toHaveBeenCalled();
});
it.each([
  { ...key, kid: "wrong" }, { ...key, crv: "X25519" }, { ...key, alg: "HS256" }, { ...key, use: "enc" },
  { ...key, d: "private" }, { ...key, x: "A".repeat(43) }, { ...key, exp: 1 }, { ...key, nbf: 9_999_999_999 },
])("rejects invalid or dead directory JWK %#", async jwk => {
  expect((await door.verifyAgentRequest(await signed(), { fetch: transport().mockImplementation(async () => response([jwk])) })).ok).toBe(false);
});
it("refuses a missing covered component even with a cryptographically valid signature", async () => {
  const req = fixture({ components: ['"@authority"', '"@method"', '"signature-agent";key="other"'] });
  expect((await door.verifyAgentRequest(req, { fetch: transport() })).ok).toBe(false);
});
it.each(["signature", "signature-input", "signature-agent"])("refuses missing or oversized header %s", async header => {
  for (const value of [null, "x".repeat(8193)]) {
    const req = await signed(); if (value === null) req.headers.delete(header); else req.headers.set(header, value);
    expect((await door.verifyAgentRequest(req, { fetch: transport() })).ok).toBe(false);
  }
});
it("rejects duplicate signature parameters and extra dictionary members", async () => {
  const req = await signed(); req.headers.append("signature-input", req.headers.get("signature-input")!);
  expect((await door.verifyAgentRequest(req, { fetch: transport() })).ok).toBe(false);
  const req2 = await signed(); req2.headers.append("signature-agent", `pc="https://evil.test"`);
  expect((await door.verifyAgentRequest(req2, { fetch: transport() })).ok).toBe(false);
});
it("rejects invalid maxAgeSeconds", async () => {
  for (const maxAgeSeconds of [0, -1, Infinity, NaN]) expect((await door.verifyAgentRequest(await signed(), { fetch: transport(), maxAgeSeconds })).ok).toBe(false);
});
it("requires the directory media type", async () => {
  const fetch = transport().mockImplementation(async () => new Response(JSON.stringify({ keys: [key] }), { headers: { "content-type": "text/html" } }));
  expect((await door.verifyAgentRequest(await signed(), { fetch })).ok).toBe(false);
});
it("refuses a directory key that expires while its response is in flight", async () => {
  const exp = Math.floor(Date.now()/1000) + 1;
  const fetch = transport().mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 1500));
    return response([{ ...key, exp }]);
  });
  const pending = door.verifyAgentRequest(await signed(), { fetch });
  await vi.advanceTimersByTimeAsync(1500);
  expect(await pending).toEqual({ ok: false, reason: "unknown_key" });
});

it('Follow-up: one passport filling its nonce quota leaves room for a second passport', () => {
  const store = new MemorySeenNonce(3, 2), exp = Math.floor(Date.now()/1000) + 60;
  expect(store.claim(`${issuer}|first|one`, exp, 'first')).toBe(true);
  expect(store.claim(`${issuer}|first|two`, exp, 'first')).toBe(true);
  expect(store.claim(`${issuer}|first|three`, exp, 'first')).toBe(false);
  expect(store.claim(`${issuer}|second|one`, exp, 'second')).toBe(true);
  // A refused new nonce cannot evict an unexpired replay guard.
  expect(store.claim(`${issuer}|first|one`, exp, 'first')).toBe(false);
});
it('Follow-up: the default per-passport nonce quota is bounded independently of total capacity', () => {
  const store = new MemorySeenNonce(), exp = Math.floor(Date.now()/1000) + 60;
  for (let n = 0; n < 1000; n++) expect(store.claim(`${issuer}|first|${n}`, exp, 'first')).toBe(true);
  expect(store.claim(`${issuer}|first|overflow`, exp, 'first')).toBe(false);
  expect(store.claim(`${issuer}|second|one`, exp, 'second')).toBe(true);
});
it('Follow-up: total nonce capacity still refuses across passports', () => {
  const store = new MemorySeenNonce(2, 2), exp = Math.floor(Date.now()/1000) + 60;
  expect(store.claim(`${issuer}|first|one`, exp, 'first')).toBe(true);
  expect(store.claim(`${issuer}|second|one`, exp, 'second')).toBe(true);
  expect(store.claim(`${issuer}|third|one`, exp, 'third')).toBe(false);
  expect(store.claim(`${issuer}|first|one`, exp, 'first')).toBe(false);
});
it.each([1, 2])('Follow-up: an expired nonce frees both its total slot and passport quota (capacity %s)', capacity => {
  const store = new MemorySeenNonce(capacity, 1), now = Math.floor(Date.now()/1000);
  expect(store.claim(`${issuer}|first|one`, now + 1, 'first')).toBe(true);
  expect(store.claim(`${issuer}|first|two`, now + 60, 'first')).toBe(false);
  vi.advanceTimersByTime(1000);
  expect(store.claim(`${issuer}|first|two`, now + 60, 'first')).toBe(true);
  expect(store.claim(`${issuer}|first|already-expired`, now + 1, 'first')).toBe(false);
});
it('Follow-up: the same nonce twice is refused through request verification', async () => {
  const seenNonce = new MemorySeenNonce(), req = await signed(), fetch = transport();
  expect((await door.verifyAgentRequest(req, { fetch, seenNonce })).ok).toBe(true);
  expect(await door.verifyAgentRequest(req, { fetch, seenNonce })).toEqual({ ok: false, reason: 'replay' });
});
it('Follow-up: verification passes the passport separately and quota refusal remains replay', async () => {
  const claim = vi.fn().mockReturnValue(false), req = await signed();
  expect(await door.verifyAgentRequest(req, { fetch: transport(), seenNonce: { claim } })).toEqual({ ok: false, reason: 'replay' });
  expect(claim).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(new RegExp(`^${issuer}\\|${id}\\|`)), Math.floor(Date.now()/1000) + 60, id);
});
it('Follow-up: existing custom stores with a two-argument claim still work', async () => {
  const seenNonce = { claim: (key: string, expiresAt: number) => key.startsWith(`${issuer}|${id}|`) && expiresAt > Math.floor(Date.now()/1000) };
  expect((await door.verifyAgentRequest(await signed(), { fetch: transport(), seenNonce })).ok).toBe(true);
});
it('Follow-up: memory claims without the optional passport use the passport in the key', () => {
  const store = new MemorySeenNonce(3, 1), exp = Math.floor(Date.now()/1000) + 60;
  expect(store.claim(`${issuer}|first|one`, exp)).toBe(true);
  expect(store.claim(`${issuer}|first|two`, exp)).toBe(false);
  expect(store.claim(`${issuer}|second|one`, exp)).toBe(true);
});

it('subscription passport request uses the same live directory and loses verification on revocation', async () => {
  const request = await signed(); // local passport only, no model credential
  const fetch = transport();
  expect(await door.verifyAgentRequest(request, { fetch })).toMatchObject({ ok: true, passport: id });
  fetch.mockImplementation(async () => new Response(null, { status: 404 }));
  expect(await door.verifyAgentRequest(request, { fetch })).toMatchObject({ ok: false, reason: 'unknown_key' });
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([directory, directory]);
});
it('a directory 404 means unknown_key, while network and 5xx mean directory_unavailable', async () => {
  const request = await signed();
  for (const status of [404, 500, 503]) {
    const fetch = transport().mockResolvedValue(new Response(null, { status }));
    expect(await door.verifyAgentRequest(request.clone(), { fetch })).toEqual({ ok: false, reason: status === 404 ? 'unknown_key' : 'directory_unavailable' });
  }
  const fetch = transport().mockRejectedValue(new Error('offline'));
  expect(await door.verifyAgentRequest(request.clone(), { fetch })).toEqual({ ok: false, reason: 'directory_unavailable' });
});

it("preserves a strict explicit request-signature cutoff independently of the archive setting", async () => {
  const created = Math.floor(Date.now() / 1000);
  expect(await door.verifyAgentRequest(fixture(), { fetch: transport(), cutover: created })).toMatchObject({ ok: true });
  const denied = transport();
  expect(await door.verifyAgentRequest(fixture(), { fetch: denied, cutover: created - 1, requirePostQuantum: false }))
    .toMatchObject({ ok: false, reason: "unsupported_algorithm" });
  expect(denied).not.toHaveBeenCalled();
});

it("refuses a pinned archive check when JWKS is unavailable", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async url => String(url) === directory
    ? response() : new Response(null, { status: 503 }));
  const proof = await door.verifyAgentRequest(await signed(), { pinnedRoots: { [issuer]: kid }, fetch });
  expect(proof).toEqual({ ok: false, reason: "archive_unavailable" });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([directory, issuer + "/.well-known/jwks.json"]);
});

it("refuses when an archive seal lookup times out", async () => {
  const root = { kty: "AKP", alg: ROOT_ALG, pub: kid, kid: rootThumbprint(kid), pc_use: "root" };
  const fetch = vi.fn<typeof globalThis.fetch>(async url => {
    if (String(url) === directory) return response();
    if (String(url).endsWith("/jwks.json")) return Response.json({ keys: [root] });
    return new Promise(() => {});
  });
  const result = door.verifyAgentRequest(await signed(), { pinnedRoots: { [issuer]: root.kid }, fetch });
  await vi.advanceTimersByTimeAsync(3001);
  expect(await result).toEqual({ ok: false, reason: "archive_unavailable" });
  expect(fetch.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
});
