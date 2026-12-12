// Auth gate for the dashboard. Adapted from the Atlas app's proxy.ts to Next.js
// 15's middleware convention (file `middleware.ts`, export `middleware`).
//
// CRITICAL: the matcher excludes /api/* on purpose. Agents authenticate to the
// gateway with a Bearer work-visa (and cron with CRON_SECRET), NOT with a login
// cookie — so the API routes must NOT be redirected to /login. This gate covers
// only the human-facing dashboard pages.
import { issuerOrRequestOrigin } from "@/lib/issuer";
import { stripTrailingSlashes } from "@/cli/text-suffix.mjs";
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { decodeProtectedHeader } from "jose";
import {
  buildContentSecurityPolicy,
  createCspNonce,
  isPrerenderedPublicPath,
  needsExternalJwks,
} from "@/lib/csp";
import { needsTurnstile } from "@/lib/auth/turnstile-config";

// /verify is the public agent verification page (PAVP): a stranger with a
// passport id and no account can ask whether we issued it. It is public but NOT
// prerendered — it is dynamically rendered per request, so it carries a nonce
// like every other dynamic page and must stay out of PRERENDERED_PUBLIC_PATHS.
//
// "/u" is the public operator profile. /@handle rewrites onto it below, but the
// canonical path has to be public in its own right as well: a crawler following
// the canonical link, or anyone who copies the address out of a rewritten URL
// bar, arrives at /u/<handle> directly and would otherwise be sent to /login.
const PUBLIC_PATHS = [
  "/", "/login", "/signup", "/auth/callback", "/verify", "/notices",
  "/u",
];
const CSP_HEADER = "Content-Security-Policy";

/**
 * Handles that /@… may be rewritten with.
 *
 * Deliberately narrower than lib/profile/handle.ts and duplicated rather than
 * imported: this runs before the auth gate, on a path an anonymous caller
 * controls completely, so it must be a plain character-class test that cannot
 * be widened by an edit somewhere else. Everything it rejects — /@../../dashboard,
 * /@..%2f..%2fdashboard, a 400-character segment — falls through to the normal
 * gate instead, which is the safe direction.
 */
const REWRITABLE_HANDLE = /^[a-z0-9_]{3,30}$/;

function isPublic(pathname: string): boolean {
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

/**
 * The page families that need a session. A signed-out visitor to one of these is sent
 * to /login, as before. Every other path that is not public has no page at all, and a
 * signed-out visitor gets the 404 instead of a sign-in form that implied the address
 * was real. tests/middleware-signed-out-404.test.ts walks the app directory and fails
 * if a route is neither public nor under one of these prefixes.
 *
 * Fail-closed in both directions: a gated page someone forgets to list here answers
 * signed-out visitors with the 404 (it is never rendered to them), and anything under
 * /dashboard, real or not, still answers with the same redirect, so the 404 says
 * nothing about which dashboard routes exist.
 */
const GATED_PREFIXES = ["/dashboard"];

/** Where a signed-out request for a page that does not exist is rewritten: a route that only ever answers 404 (app/no-such-page). */
export const SIGNED_OUT_NOT_FOUND_PATH = "/no-such-page";

export type SignedOutAnswer = "public" | "login" | "not-found";

/** What a signed-out request for this path gets. Exported for the route-walk test. */
export function signedOutAnswer(pathname: string): SignedOutAnswer {
  if (/^\/agents\/[^/]+\/(?:keys|passes\/[^/]+)$/.test(pathname)) return "public";
  if (isPublic(pathname)) return "public";
  if (GATED_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + "/"))) return "login";
  return "not-found";
}

/**
 * Paths that are definitionally not a page here, answered before the auth gate.
 *
 * WHY THIS IS A COST FIX AND NOT A SECURITY FEATURE. Nothing below was ever
 * reachable: these all 307'd to /login and revealed nothing. The problem is that
 * the redirect decision happens AFTER `supabase.auth.getUser()`, which is a
 * network round trip to Supabase Auth — so every line of a scanner's wordlist
 * bought one Auth request from an unauthenticated stranger, on a free tier.
 * Returning here is the same move the /@handle rewrite makes for the same
 * reason, and the same reason `.well-known` is excluded by the matcher rather
 * than added to PUBLIC_PATHS.
 *
 * A 404 is also the more honest answer. /wp-admin is not a gated page, and
 * sending it to /login said it might be.
 *
 * DELIBERATELY A CLOSED LIST, NOT A HEURISTIC. The failure mode of a clever
 * rule here is silently 404-ing a real page for everyone, which nothing in the
 * suite would fail to compile over — so tests/middleware-scanner-paths.test.ts
 * walks the real app directory and asserts no route it serves matches. Anything
 * this does not recognise simply falls through to the ordinary gate, which is
 * the safe direction and the same choice REWRITABLE_HANDLE makes above.
 */
const PROBE_PATTERNS = [
  // Any first segment beginning with a dot. No route here starts with one, and
  // /.well-known — the single real exception — never reaches the matcher.
  // Covers .env, .env.local, .git/config, .aws/credentials, .ssh/, .DS_Store.
  /^\/\.[^/]/,
  // Someone else's stack. We serve no PHP, and never will.
  /^\/(wp-admin|wp-content|wp-includes|wp-login|xmlrpc|phpmyadmin|pma|adminer|cgi-bin|vendor|node_modules)(\/|$|\.)/,
  // Server-side extensions and the leftovers of a bad deploy. Static assets the
  // app really serves (svg/png/jpg/…) are excluded by the matcher, not here.
  //
  // ANCHORED TO A SINGLE ROOT SEGMENT ON PURPOSE — `/^\/[^/]+\.ext$/`, not a
  // bare `\.ext$`. A dynamic segment is a value a stranger chooses, and
  // /verify/<passportId> passes an unconstrained one straight to the public
  // verification lookup. An unanchored rule would 404 a passport id ending in
  // `.old` or `.conf` before the page could answer, on the one surface whose
  // entire job is answering strangers about ids we did not choose. Deeper junk
  // is already covered by the prefix rule above (/wp-content/uploads/x.php,
  // /cgi-bin/test.cgi, /vendor/…), so nothing is lost by the anchor.
  /^\/[^/]+\.(php\d?|asp|aspx|jsp|cgi|pl|sh|bak|old|swp|sql|zip|tar|gz|rar|7z|ini|conf)$/,
];

/**
 * Exported for the test that pins it against every route the app really serves.
 * Takes the pathname only — never the query string, which is attacker-controlled
 * and irrelevant to whether a page exists.
 */
export function isProbePath(pathname: string): boolean {
  const p = pathname.toLowerCase();
  // BELT AND BRACES ON THE ONE ROUTE THAT MUST NEVER 404. The matcher already
  // excludes /.well-known, so this branch is unreachable today — it is here so
  // the dotfile rule above cannot become a receipt outage if the matcher is
  // ever widened. /.well-known/jwks.json is how a stranger checks a receipt
  // this instance signed; 404 it and every receipt ever issued stops verifying
  // at once, with nothing anywhere naming the cause. The suite asserts this
  // against the real route list rather than trusting the matcher to hold.
  if (p === "/.well-known" || p.startsWith("/.well-known/")) return false;
  return PROBE_PATTERNS.some((re) => re.test(p));
}




/**
 * Rejection filter only: this header is UNVERIFIED and cannot sign anyone in.
 * Read the SSR session cookie directly, before constructing the auth client:
 * getSession/client initialization can refresh an expired forged session.
 * Match SSR's default storage key and base-cookie/contiguous-chunk precedence.
 */
function asymmetricSessionToken(request: NextRequest): string | null {
  try {
    const project = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split(".")[0];
    const name = `sb-${project}-auth-token`;
    let value = request.cookies.get(name)?.value;
    if (!value) {
      const chunks: string[] = [];
      for (let i = 0; ; i++) {
        const chunk = request.cookies.get(`${name}.${i}`)?.value;
        if (!chunk) break;
        chunks.push(chunk);
      }
      value = chunks.join("");
    }
    if (value.startsWith("base64-")) {
      const encoded = value.slice(7).replace(/-/g, "+").replace(/_/g, "/");
      const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
      value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    const session: unknown = JSON.parse(value);
    if (!session || typeof session !== "object" || !("access_token" in session)
      || typeof session.access_token !== "string") return null;
    const { alg } = decodeProtectedHeader(session.access_token);
    // Installed auth-js JwtHeader explicitly names ES256/RS256/HS256; its
    // open string extension is not evidence of local EdDSA support.
    return alg === "ES256" || alg === "RS256" ? session.access_token : null;
  } catch {
    return null;
  }
}

// Cache even an unknown-kid response, and cool down failures. Otherwise the SDK's
// fallback on a missing key can refetch JWKS for every fabricated page session.
const precheckJwks = new Map<string, { until: number; response: Promise<Response> }>();
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_FAILURE_COOLDOWN_MS = 30_000;

async function verifyAsymmetricSession(accessToken: string): Promise<boolean> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const jwksUrl = `${url.replace(/\/$/, "")}/auth/v1/.well-known/jwks.json`;
  const verifier = createServerClient(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    // Never expose the cookie session to this client: SDK initialization itself
    // can refresh it, even when getClaims receives an explicit JWT.
    cookies: { getAll: () => [], setAll: () => {} },
    global: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input instanceof Request ? input.url : input);
        // getClaims falls back to getUser for an unknown kid or unavailable
        // WebCrypto. The precheck may ONLY read JWKS; fail closed on fallback.
        if (target !== jwksUrl || (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() !== "GET") {
          return Response.json({ message: "Session signature precheck permits only JWKS reads" }, { status: 401 });
        }
        let entry = precheckJwks.get(jwksUrl);
        if (!entry || entry.until <= Date.now()) {
          entry = {
            until: Date.now() + JWKS_TTL_MS,
            response: fetch(input, init),
          };
          precheckJwks.set(jwksUrl, entry);
          const current = entry;
          current.response = current.response.then(response => {
            if (!response.ok) current.until = Date.now() + JWKS_FAILURE_COOLDOWN_MS;
            return response;
          }, error => {
            current.until = Date.now() + JWKS_FAILURE_COOLDOWN_MS;
            throw error;
          });
        }
        return (await entry.response).clone();
      },
    },
  });
  try {
    const { data, error } = await verifier.auth.getClaims(accessToken, { allowExpired: true });
    return !!(!error && data?.claims.sub && data.claims.iss === `${url.replace(/\/$/, "")}/auth/v1`);
  } catch {
    return false;
  }
}

export async function middleware(request: NextRequest) {

  // One nonce per request. Setting the policy on the REQUEST headers as well as
  // the response is what makes Next stamp the same nonce onto the scripts it
  // renders; without it 'strict-dynamic' would block the framework's own
  // bootstrap and the page would never hydrate.
  const nonce = createCspNonce();
  const csp = buildContentSecurityPolicy({
    nonce,
    prerendered: isPrerenderedPublicPath(request.nextUrl.pathname),
    // Exactly one route verifies a third party's signature in the browser and
    // therefore has to reach an issuer we cannot know in advance. Exact match —
    // see EXTERNAL_JWKS_PATHS for why this is narrow on purpose.
    allowExternalJwks: needsExternalJwks(request.nextUrl.pathname),
    // The same switch renders the widget, so the policy and the form agree.
    allowTurnstile: needsTurnstile(request.nextUrl.pathname),
  });

  // Rebuilt per call rather than captured once: Supabase's setAll mutates
  // request.cookies below, and the forwarded headers must reflect that.
  const forwardedHeaders = () => {
    const headers = new Headers(request.headers);
    headers.set("x-nonce", nonce);
    headers.set(CSP_HEADER, csp);
    return headers;
  };

  const withCsp = (response: NextResponse): NextResponse => {
    response.headers.set(CSP_HEADER, csp);
    return response;
  };

  // ── Scanner traffic, before anything costs money ──────────────────────────
  //
  // First, because it is the cheapest possible answer and because everything
  // below this line either allocates a Supabase client or does regex work on a
  // path we already know is not ours. `withCsp` still applies: a response that
  // skips it is the easy mistake in this file, and it fails in a way that looks
  // like a styling bug rather than a missing header.
  if (isProbePath(request.nextUrl.pathname)) {
    return withCsp(new NextResponse(null, { status: 404 }));
  }


  // ── /@handle, before the auth gate ────────────────────────────────────────
  //
  // `app/@x` is Next's parallel-route syntax and cannot be a literal `@`
  // segment, so the page lives at /u/[handle] and this rewrites onto it.
  //
  // It returns BEFORE createServerClient/getClaims, which is the entire point: a
  // logged-out stranger is the whole audience for this page, and running the
  // gate would both cost a network round trip on every visit and 302 them to
  // /login. Same reasoning that keeps .well-known out of the matcher.
  //
  // withCsp and forwardedHeaders are still applied. Returning early past them
  // is the easy mistake here, and it fails in a way that looks like a styling
  // problem: with no nonce under 'strict-dynamic', every framework script is
  // refused and the page simply never hydrates.
  // A profile has ONE public address (owner, 2026-11-24). /u/<handle> is only the
  // page's internal home; requested directly it permanently redirects, so no
  // duplicate address circulates. Rewrites below do not re-enter middleware.
  const internalProfile = /^\/u\/([^/]+)\/?$/.exec(request.nextUrl.pathname);
  if (internalProfile && REWRITABLE_HANDLE.test(internalProfile[1]!.toLowerCase())) {
    const url = new URL(`/@${internalProfile[1]!.toLowerCase()}${request.nextUrl.search}`, issuerOrRequestOrigin(request.nextUrl.origin));
    return withCsp(NextResponse.redirect(url, 308));
  }
  if (request.nextUrl.pathname.startsWith("/@")) {
    const handle = request.nextUrl.pathname.slice(2).toLowerCase();
    if (REWRITABLE_HANDLE.test(handle)) {
      const url = request.nextUrl.clone();
      url.pathname = `/u/${encodeURIComponent(handle)}`;
      return withCsp(
        NextResponse.rewrite(url, { request: { headers: forwardedHeaders() } })
      );
    }
    // Not handle-shaped: fall through and let the ordinary gate answer.
  }

  let supabaseResponse = NextResponse.next({ request: { headers: forwardedHeaders() } });

  let signedIn = false;
  const asymmetricOnly = process.env.PASSCONTROL_AUTH_ASYMMETRIC_ONLY === "true";
  const accessToken = asymmetricOnly ? asymmetricSessionToken(request) : null;
  if (!asymmetricOnly || (accessToken && await verifyAsymmetricSession(accessToken))) {
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          getAll() {
            return request.cookies.getAll();
          },
          setAll(
            cookiesToSet: { name: string; value: string; options?: Record<string, unknown> }[]
          ) {
            cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
            supabaseResponse = NextResponse.next({ request: { headers: forwardedHeaders() } });
            cookiesToSet.forEach(({ name, value, options }) =>
              supabaseResponse.cookies.set(name, value, options)
            );
          },
        },
      }
    );

    // Preverification only proves signature, never admission: ordinary claims
    // still enforce expiry and refresh genuinely signed expired sessions.
    // With the opt-in off, symmetric projects keep their Auth-server fallback.
    // Navigation only; actions and API handlers retain strict user checks.
    const { data, error } = await supabase.auth.getClaims();
    signedIn = !!(!error && data?.claims.sub);
    if (signedIn && (request.nextUrl.pathname === "/login" || request.nextUrl.pathname === "/signup")) {
      // An unexpired token can outlive its session. Confirm with Auth before
      // sending visitors away from the pages they need to sign in again.
      const { data: userData, error: userError } = await supabase.auth.getUser();
      signedIn = !!(!userError && userData.user);
    }
  }

  const pathname = request.nextUrl.pathname;

  if (!signedIn) {
    const answer = signedOutAnswer(pathname);
    if (answer === "login") {
      return withCsp(NextResponse.redirect(new URL("/login", request.url)));
    }
    if (answer === "not-found") {
      // A rewrite onto app/no-such-page, which only calls notFound(), so Next renders
      // app/not-found.tsx with a 404 status and this request's nonce. The requested
      // address itself is never routed: a page at this path that was missing from
      // GATED_PREFIXES cannot render here.
      const url = request.nextUrl.clone();
      url.pathname = SIGNED_OUT_NOT_FOUND_PATH;
      url.search = "";
      return withCsp(NextResponse.rewrite(url, { request: { headers: forwardedHeaders() } }));
    }
  }
  if (signedIn && (pathname === "/login" || pathname === "/signup")) {
    return withCsp(NextResponse.redirect(new URL("/dashboard", request.url)));
  }

  return withCsp(supabaseResponse);
}

export const config = {
  // Exclude API routes (visa/secret-authenticated), static assets, and images.
  // .well-known is excluded for the same reason as llms.txt: it is a public
  // machine-readable document. Gating the JWKS would 302 every verifier of our
  // receipts and agent tokens to /login. Excluded here rather than added to
  // PUBLIC_PATHS because a PUBLIC_PATHS entry still runs supabase.auth.getClaims()
  // — potentially an Auth/JWKS fetch on a document meant to be fetched and cached.
  //
  // `avatars/` joins them, and the trailing slash is load-bearing: it excludes
  // /avatars/<key> without also excluding some future /avatarsomething page. An
  // avatar is an <img src> on a page strangers read, so gating it would 302 the
  // image to /login and render as a broken picture with no clue why.
  //
  // `learn/map` is the hosted site's generated map, exact on both of its addresses.
  // It carries its own sandbox policy (next.config.mjs). The nonce policy from here
  // would be enforced alongside it, and the map's inline scripts have no nonce, so
  // the page would load blank. scripts/__tests__/public-map-hosting.test.ts pins it.
  // Per-agent key directories are anonymous machine documents too. Exclude only
  // their exact route shape so unrelated /agents paths keep the ordinary gate.
  matcher: [
    "/((?!agents/[^/]+/(?:keys|revocations|passes/[^/]+)$|api|\\.well-known|avatars/|learn/map(?:\\.html)?$|_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|llms.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
