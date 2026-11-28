import { beforeEach, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import { jwkThumbprint } from "@/lib/crypto/ed25519";
import { config, signedOutAnswer } from "@/middleware";
const h = vi.hoisted(() => ({ limit: vi.fn(), from: vi.fn(), service: vi.fn() }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: h.limit }));
vi.mock("@/lib/supabase", () => ({ serviceClient: h.service }));
const key = (n: number) => Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(n))).toString("base64url");
const id = key(1), old = key(2);
let rows: Record<string, unknown>[], dead: string[], queryError: boolean;
const request = (etag?: string) => new Request(`https://instance.test/agents/${id}/keys`, { headers: { "x-real-ip": "203.0.113.9", ...(etag ? { "if-none-match": etag } : {}) } });
async function call(value = id, req = request()) {
  const { GET } = await import("@/app/agents/[id]/keys/route");
  return GET(req, { params: Promise.resolve({ id: value }) });
}
beforeEach(() => {
  vi.clearAllMocks(); queryError = false; dead = [];
  rows = [{ id: "internal", status: "active", passport_pubkey: id, passport_owned_at: new Date().toISOString(),
    previous_passport_pubkey: old, previous_owned: true, previous_valid_until: new Date(Date.now() + 30_000).toISOString(), expires_at: null,
    user_id: "secret-owner", budget_cents: 50, allowed_scopes: ["secret-state"] }];
  h.limit.mockResolvedValue({ success: true });
  h.service.mockImplementation(() => ({ from: h.from }));
  h.from.mockImplementation((table: string) => {
    let selected = table === "agents" ? rows : dead.map(passport_pubkey => ({ passport_pubkey }));
    const q = {
      select: vi.fn(() => q),
      eq: vi.fn((column, value) => { selected = selected.filter(r => r[column] === value); return q; }),
      in: vi.fn((column, values) => { selected = selected.filter(r => values.includes(r[column])); return q; }),
      lte: vi.fn(() => q), limit: vi.fn((n: number) => { selected = selected.slice(0,n); return q; }),
      maybeSingle: vi.fn(async () => ({ data: selected.length === 1 ? selected[0] : null, error: queryError || selected.length > 1 ? {} : null })),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: selected, error: queryError ? {} : null }).then(resolve),
    }; return q;
  });
});
it("publishes only current and owned grace JWKs with thumbprints and no private state", async () => {
  const res = await call(); expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/http-message-signatures-directory+json");
  expect(res.headers.get("cache-control")).toContain("no-cache");
  const body = await res.json();
  expect(body).toEqual({ keys: [id, old].map(x => ({ kty: "OKP", crv: "Ed25519", x, kid: jwkThumbprint(x), use: "sig", alg: "EdDSA" })) });
  expect(JSON.stringify(body)).not.toContain("secret");
});
it("rate limits before client construction or database reads, even for malformed ids", async () => {
  h.limit.mockResolvedValue({ success: false });
  expect((await call("bad!")).status).toBe(429);
  expect(h.service).not.toHaveBeenCalled(); expect(h.from).not.toHaveBeenCalled();
  expect(h.limit).toHaveBeenCalledWith("agent-keys:203.0.113.9", 30, 60, { failClosed: true });
});
it.each(["bad!", "a".repeat(44), "33333333-3333-4333-8333-333333333333", " "+id, "A".repeat(43)])("refuses malformed/invalid public key %s before lookup", async value => {
  expect((await call(value)).status).toBe(404); expect(h.from).not.toHaveBeenCalled();
});
it.each(["revoked", "suspended", "unowned", "expired", "missing"])("%s is the same public miss as unknown", async state => {
  rows = []; const missing = await call(); const miss = await missing.text();
  rows = [{ passport_pubkey: id, status: state === "unowned" || state === "expired" ? "active" : state,
    passport_owned_at: state === "unowned" ? null : new Date().toISOString(), expires_at: state === "expired" ? new Date(0).toISOString() : null }];
  if (state === "missing") rows = [];
  const res = await call(); expect(res.status).toBe(404); expect(await res.text()).toBe(miss);
});
it("removes expired and unowned grace keys", async () => {
  for (const change of [{ previous_valid_until: new Date(0).toISOString() }, { previous_owned: false }, { previous_valid_until: "invalid" }]) {
    Object.assign(rows[0]!, change);
    expect((await (await call()).json()).keys.map((k: { x: string }) => k.x)).toEqual([id]);
  }
});
it("never publishes a tombstoned key even on a stale active row", async () => {
  dead = [id, old]; expect((await call()).status).toBe(404);
});
it("removes a tombstoned grace key without hiding a living current key", async () => {
  dead = [old]; expect((await (await call()).json()).keys.map((k: { x: string }) => k.x)).toEqual([id]);
});
it("accepts an owned, still-valid grace id as the directory selector", async () => {
  expect((await call(old)).status).toBe(200);
  rows[0]!.previous_owned = false; expect((await call(old)).status).toBe(404);
});
it("fails closed on lookup/tombstone errors", async () => {
  queryError = true; expect((await call()).status).toBe(503);
});
it("revalidates only after checking current revocation state", async () => {
  const first = await call(); const tag = first.headers.get("etag"); expect(tag).toBeTruthy();
  expect((await call(id, request(tag!))).status).toBe(304);
  rows[0]!.status = "revoked"; expect((await call(id, request(tag!))).status).toBe(404);
});
it("is anonymous in middleware and bypasses Auth reads", () => {
  expect(signedOutAnswer(`/agents/${id}/keys`)).toBe("public");
  expect(config.matcher.some(p => new RegExp(`^${p}$`).test(`/agents/${id}/keys`))).toBe(false);
  expect(config.matcher.some(p => new RegExp(`^${p}$`).test('/agents/private'))).toBe(true);
});
it("a tombstone row cap cannot hide a different dead grace key", async () => {
  // Repeated rows for one candidate cannot hide a different candidate's death.
  const living = key(3);
  rows[0]!.passport_pubkey = living;
  rows[0]!.previous_passport_pubkey = old;
  dead = [old, old, old, living];
  expect((await call(living)).status).toBe(404);
});
