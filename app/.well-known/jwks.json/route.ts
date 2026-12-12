import { PUBLIC_API_META, publicDocumentEtag } from "@/lib/public-api";
import { loadInstanceVerifiers, publicJwk } from "@/lib/crypto/instanceKey";
import { loadInstancePqKeys } from "@/lib/crypto/instanceKeysPq";

// Served at /.well-known/jwks.json (RFC 8615 + RFC 7517).
//
// This is the trust anchor for everything PassControl signs that someone else
// verifies: call receipts and agent-to-agent tokens. A third party fetches this
// once, matches `kid`, and can then verify our artifacts entirely OFFLINE — no
// callback, no account, no shared secret. That is the whole point: a receipt
// stays checkable after we are unreachable, and a self-hosted instance is its
// own issuer rather than depending on ours.
//
// A route-segment directory containing a dot works here — app/llms.txt/route.ts
// is the precedent. No next.config rewrite is needed.
//
// Only PUBLIC key material is ever assembled here; publicJwk() builds the JWK
// field by field from the public key and has no access to a seed.
const DEFAULT_MAX_AGE_SECONDS = 300;

function maxAgeSeconds(): number {
  const raw = Number(process.env.JWKS_MAX_AGE_SECONDS ?? DEFAULT_MAX_AGE_SECONDS);
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_MAX_AGE_SECONDS;
  return Math.floor(raw);
}

export async function GET(req?: Request): Promise<Response> {
  // An unconfigured deployment publishes an empty key set with 200. That is a
  // true and machine-readable statement; a 500 would read as an outage and
  // invite verifiers to retry against a deployment that is working as intended.
  const ed25519Keys = loadInstanceVerifiers().map((verifier) => publicJwk(verifier.publicKey));
  const { entries } = await loadInstancePqKeys();
  const keys = [...ed25519Keys, ...entries];

  const body = JSON.stringify({ keys, ...PUBLIC_API_META });
  const etag = publicDocumentEtag(body);
  const unchanged = req?.headers.get("if-none-match") === etag;
  return new Response(unchanged ? null : body, {
    status: unchanged ? 304 : 200,
    headers: {
      etag,
      "content-type": "application/jwk-set+json; charset=utf-8",
      "cache-control": `public, max-age=${maxAgeSeconds()}, stale-while-revalidate=86400`,
      // next.config.mjs sets Cross-Origin-Resource-Policy: same-origin globally,
      // which is right everywhere else and wrong for the one document other
      // deployments exist to read. Same for CORS: verification is a plain fetch.
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    },
  });
}
