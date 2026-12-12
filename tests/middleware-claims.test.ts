import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createServerClient } from "@supabase/ssr";
import { NextRequest } from "next/server";
import { middleware, config } from "@/middleware";

let url: string;
let jwksStatus: number;
let expiredToken: string;
let foreignToken: string;
let requests: string[];
let token: string;
let jwk: Record<string, unknown>;
beforeEach(async () => {
  requests = [];
  jwksStatus = 200;
  url = `https://claims-${crypto.randomUUID()}.supabase.test`;
  vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "false");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", url);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-anon-key");
  const keys = await generateKeyPair("ES256");
  const kid = crypto.randomUUID();
  jwk = { ...await exportJWK(keys.publicKey), kid, alg: "ES256", use: "sig" };
  token = await new SignJWT({ sub: "owner", role: "authenticated", aal: "aal1" })
    .setIssuer(`${url}/auth/v1`).setProtectedHeader({ alg: "ES256", kid }).setIssuedAt().setExpirationTime("1h").sign(keys.privateKey);
  foreignToken = await new SignJWT({ sub: "owner", role: "authenticated" })
    .setIssuer("https://foreign.test/auth/v1").setProtectedHeader({ alg: "ES256", kid })
    .setIssuedAt().setExpirationTime("1h").sign(keys.privateKey);
  expiredToken = await new SignJWT({ sub: "owner", role: "authenticated" })
    .setIssuer(`${url}/auth/v1`).setProtectedHeader({ alg: "ES256", kid })
    .setIssuedAt(0).setExpirationTime(1).sign(keys.privateKey);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const target = String(input instanceof Request ? input.url : input);
    requests.push(target);
    if (target.endsWith("/.well-known/jwks.json")) return Response.json({ keys: [jwk] }, { status: jwksStatus });
    return Response.json({ message: "invalid JWT" }, { status: 401 });
  }));
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
});
function request(access_token: string, expires_at = Math.floor(Date.now() / 1000) + 3600, pathname = "/dashboard") {
  const session = { access_token, refresh_token: "fake-refresh", expires_at,
    token_type: "bearer", user: { id: "owner", factors: [] } };
  const value = "base64-" + Buffer.from(JSON.stringify(session)).toString("base64url");
  return new NextRequest(`https://passcontrol.test${pathname}`, { headers: { cookie: `sb-${new URL(url).hostname.split(".")[0]}-auth-token=${value}` } });
}
describe("page gating with verified claims", () => {
  it("the real explicit-token allowExpired call verifies an expired signature with only a JWKS read", async () => {
    const client = createServerClient(url, "test-anon-key", {
      cookies: { getAll: () => [], setAll: () => {} },
    });
    const result = await client.auth.getClaims(expiredToken, { allowExpired: true });
    expect(result.error).toBeNull();
    expect(result.data?.claims.sub).toBe("owner");
    expect(requests).toEqual([`${url}/auth/v1/.well-known/jwks.json`]);
  });
  it("rejects a signature from the configured key with a foreign issuer", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const response = await middleware(request(foreignToken));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests).toEqual([`${url}/auth/v1/.well-known/jwks.json`]);
  });
  it("refreshes a genuinely expired signed session and admits the renewed claims", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target.includes("/auth/v1/token")) {
        requests.push(target);
        return Response.json({ access_token: token, refresh_token: "renewed-refresh",
          token_type: "bearer", expires_in: 3600, user: { id: "owner", factors: [] } });
      }
      return originalFetch(input, init);
    }));
    const response = await middleware(request(expiredToken, 1));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("set-cookie")).toContain("sb-");
    expect(requests).toEqual([`${url}/auth/v1/.well-known/jwks.json`, `${url}/auth/v1/token?grant_type=refresh_token`]);
  });
  it("rejects a forged expired ES256 cookie before a refresh, reading only JWKS", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const chunks = expiredToken.split(".");
    chunks[2] = Buffer.alloc(64, 1).toString("base64url");
    const response = await middleware(request(chunks.join("."), 1));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests).toEqual([`${url}/auth/v1/.well-known/jwks.json`]);
  });
  it.each(["true", "false"])("allows a signed expired session to refresh with setting %s", async setting => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", setting);
    const response = await middleware(request(expiredToken, 1));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests).toContain(`${url}/auth/v1/token?grant_type=refresh_token`);
    expect(requests.filter(path => path.includes("/auth/v1/user"))).toEqual([]);
  });
  it("retains the forged expired refresh attempt when the setting is off", async () => {
    const chunks = expiredToken.split(".");
    chunks[2] = Buffer.alloc(64, 1).toString("base64url");
    await middleware(request(chunks.join("."), 1));
    expect(requests).toEqual([`${url}/auth/v1/token?grant_type=refresh_token`]);
  });
  it("rejects an unknown kid without Auth calls and reuses the JWKS cooldown", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const chunks = expiredToken.split(".");
    chunks[0] = Buffer.from(JSON.stringify({ alg: "ES256", kid: "unknown" })).toString("base64url");
    for (let i = 0; i < 2; i++) {
      const response = await middleware(request(chunks.join("."), 1));
      expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    }
    expect(requests).toEqual([`${url}/auth/v1/.well-known/jwks.json`]);
  });
  it("rejects a missing kid before the SDK can use its Auth-server fallback", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const chunks = expiredToken.split(".");
    chunks[0] = Buffer.from(JSON.stringify({ alg: "ES256" })).toString("base64url");
    const response = await middleware(request(chunks.join("."), 1));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests.every(path => path.endsWith("/.well-known/jwks.json"))).toBe(true);
  });
  it("cools down a rejected JWKS fetch without any Auth fallback", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      requests.push(String(input instanceof Request ? input.url : input));
      throw new Error("test JWKS outage");
    }));
    for (let i = 0; i < 2; i++) {
      const response = await middleware(request(expiredToken, 1));
      expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    }
    expect(requests).toEqual([`${url}/auth/v1/.well-known/jwks.json`]);
  });
  it("fails closed on an unreadable JWKS without Auth calls or an internal retry loop", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    jwksStatus = 503;
    const now = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    for (let i = 0; i < 2; i++) {
      const response = await middleware(request(expiredToken, 1));
      expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    }
    expect(requests).toEqual([`${url}/auth/v1/.well-known/jwks.json`]);
    time.mockReturnValue(now + 30_001);
    await middleware(request(expiredToken, 1));
    expect(requests).toEqual(Array(2).fill(`${url}/auth/v1/.well-known/jwks.json`));
  });

  it("rejects a fabricated asymmetric cookie without calling /auth/v1/user", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const chunks = token.split(".");
    chunks[2] = Buffer.alloc(64, 1).toString("base64url");
    const response = await middleware(request(chunks.join(".")));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests.filter(path => path.includes("/auth/v1/user"))).toEqual([]);
  });
  it("passes a valid asymmetric session without calling /auth/v1/user", async () => {
    const response = await middleware(request(token));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(requests.filter(path => path.includes("/auth/v1/user"))).toEqual([]);
  });
  it("rejects a malformed session token without calling /auth/v1/user", async () => {
    const response = await middleware(request("not.a.jwt"));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests.filter(path => path.includes("/auth/v1/user"))).toEqual([]);
  });
  it.each(["false", undefined])("retains the symmetric-project Auth-server fallback with setting %s", async (setting) => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", setting);
    const symmetric = await new SignJWT({ sub: "owner", role: "authenticated" })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h")
      .sign(new TextEncoder().encode("test-only-secret-with-at-least-32-bytes"));
    const response = await middleware(request(symmetric));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests.some(path => path.includes("/auth/v1/user"))).toBe(true);
  });
  it("blocks a fabricated HS256 cookie before any network request when asymmetric-only is on", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const symmetric = await new SignJWT({ sub: "owner", role: "authenticated" })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h")
      .sign(new TextEncoder().encode("test-only-secret-with-at-least-32-bytes"));
    const response = await middleware(request(symmetric));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests).toEqual([]);
  });
  it("passes a valid ES256 cookie when asymmetric-only is on", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const response = await middleware(request(token));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(requests.some(path => path.endsWith("/.well-known/jwks.json"))).toBe(true);
    expect(requests.filter(path => path.includes("/auth/v1/user"))).toEqual([]);
  });
  it.each(["not.a.jwt", "e30.payload.signature", "bnVsbA.payload.signature", "W10.payload.signature",
    "eyJhbGciOiJub25lIn0.payload.signature", "eyJhbGciOiJFZERTQSJ9.payload.signature"])(
    "rejects a malformed or unsupported header %s without a request", async (malformed) => {
      vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
      const response = await middleware(request(malformed));
      expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
      expect(requests).toEqual([]);
    });
  it.each(["eyJhbGciOiJIUzI1NiJ9.payload.signature", "not.a.jwt"])("rejects an expired incompatible cookie %s before the SDK can refresh it", async (accessToken) => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const req = request(accessToken);
    const cookie = req.cookies.get(`sb-${new URL(url).hostname.split(".")[0]}-auth-token`)!;
    const session = JSON.parse(Buffer.from(cookie.value.slice(7), "base64url").toString());
    session.expires_at = 1;
    req.cookies.set(cookie.name, "base64-" + Buffer.from(JSON.stringify(session)).toString("base64url"));
    const response = await middleware(req);
    expect(response.headers.get("location")).toBe("https://passcontrol.test/login");
    expect(requests).toEqual([]);
  });
  it("checks the same chunked cookie the real SSR client reads", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const req = request(token);
    const cookie = req.cookies.get(`sb-${new URL(url).hostname.split(".")[0]}-auth-token`)!;
    req.cookies.delete(cookie.name);
    const middle = Math.floor(cookie.value.length / 2);
    req.cookies.set(cookie.name + ".1", cookie.value.slice(middle));
    req.cookies.set(cookie.name + ".0", cookie.value.slice(0, middle));
    const response = await middleware(req);
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(requests.filter(path => path.includes("/auth/v1/user"))).toEqual([]);
  });
  it("passes a valid RS256 session through the real verifier when enabled", async () => {
    vi.stubEnv("PASSCONTROL_AUTH_ASYMMETRIC_ONLY", "true");
    const keys = await generateKeyPair("RS256");
    const kid = crypto.randomUUID();
    jwk = { ...await exportJWK(keys.publicKey), kid, alg: "RS256", use: "sig" };
    const rsaToken = await new SignJWT({ sub: "owner", role: "authenticated" })
      .setIssuer(`${url}/auth/v1`).setProtectedHeader({ alg: "RS256", kid }).setIssuedAt().setExpirationTime("1h").sign(keys.privateKey);
    const response = await middleware(request(rsaToken));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(requests.filter(path => path.includes("/auth/v1/user"))).toEqual([]);
  });
  it("keeps API routes outside the page gate", () => {
    expect(new RegExp(`^${config.matcher[0]}$`).test("/api/v1/openai/chat")).toBe(false);
  });
});


describe("auth entry pages require server-confirmed sessions", () => {
  it.each(["/login", "/signup"])("keeps %s reachable when valid claims belong to an ended session", async pathname => {
    const response = await middleware(request(token, undefined, pathname));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(requests).toContain(`${url}/auth/v1/user`);
  });

  it.each(["/login", "/signup"])("redirects %s for a server-confirmed session", async pathname => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target === `${url}/auth/v1/user`) {
        requests.push(target);
        return Response.json({ id: "owner", factors: [] });
      }
      return originalFetch(input, init);
    }));
    const response = await middleware(request(token, undefined, pathname));
    expect(response.headers.get("location")).toBe("https://passcontrol.test/dashboard");
    expect(requests).toContain(`${url}/auth/v1/user`);
  });
});
