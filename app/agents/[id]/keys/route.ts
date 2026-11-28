import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/http/client-ip";
import { serviceClient } from "@/lib/supabase";
import { passportIdToPublicKey, jwkThumbprint } from "@/lib/crypto/ed25519";
import { publicDocumentEtag } from "@/lib/public-api";

// A public-key identifier, never the private dashboard agent UUID.
const COLUMNS = "id, status, passport_pubkey, passport_owned_at, previous_passport_pubkey, previous_owned, previous_valid_until, expires_at";
const HEADERS = { "cache-control": "public, no-cache, must-revalidate", "access-control-allow-origin": "*" };
function error(status: number, code: string): Response {
  return Response.json({ error: { code } }, { status, headers: {
    ...HEADERS, "cache-control": "no-store", ...(status === 429 ? { "retry-after": "60" } : {}),
  } });
}
const future = (value: unknown, now: number) => typeof value === "string" && Date.parse(value) > now;

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const ip = clientIp(req);
  try {
    // Fails CLOSED: an unreadable limiter must not hand the database to anyone (owner, 2026-11-25).
    let bucket = `agent-keys:${ip}`;
        const limit = await rateLimit(bucket, 30, 60, { failClosed: true });
    if (limit.unreadable) return error(503, "directory_unavailable");
    if (!limit.success) return error(429, "rate_limited");
    const { id } = await ctx.params;
    if (typeof id !== "string" || id.length !== 43 || !passportIdToPublicKey(id)) return error(404, "not_found");
    const db = serviceClient();
    const [current, previous] = await Promise.all([
      db.from("agents").select(COLUMNS).eq("passport_pubkey", id).maybeSingle(),
      db.from("agents").select(COLUMNS).eq("previous_passport_pubkey", id).maybeSingle(),
    ]);
    if (current.error || previous.error) return error(503, "directory_unavailable");
    if (current.data && previous.data && current.data.id !== previous.data.id) return error(404, "not_found");
    const row = current.data ?? previous.data;
    const now = Date.now();
    if (!row || row.status !== "active" || typeof row.passport_owned_at !== "string" || !Number.isFinite(Date.parse(row.passport_owned_at)) ||
      (row.expires_at != null && !future(row.expires_at, now))) return error(404, "not_found");
    const grace = row.previous_owned === true && future(row.previous_valid_until, now);
    if (!current.data && !grace) return error(404, "not_found");
    const candidates = [row.passport_pubkey, ...(grace ? [row.previous_passport_pubkey] : [])]
      .filter((x): x is string => typeof x === "string" && x.length === 43 && passportIdToPublicKey(x) !== null);
    if (!candidates.length) return error(404, "not_found");
    // Future tombstones schedule a grace key's death; effective tombstones forbid it.
    // Existence per key, not a shared row cap: repeated historical tombstones
    // for one candidate must not crowd a different dead key out of the result.
    const tombstones = await Promise.all([...new Set(candidates)].map(key =>
      db.from("passport_tombstones").select("passport_pubkey").eq("passport_pubkey", key)
        .lte("not_valid_after", new Date(now).toISOString()).limit(1)));
    if (tombstones.some(t => t.error || !Array.isArray(t.data))) return error(503, "directory_unavailable");
    const dead = new Set(tombstones.flatMap(t => t.data!.map(r => r.passport_pubkey)));
    if (dead.has(id)) return error(404, "not_found");
    const keys = [...new Set(candidates)].filter(x => !dead.has(x)).map(x => ({
      kty: "OKP", crv: "Ed25519", x, kid: jwkThumbprint(x), use: "sig", alg: "EdDSA",
    }));
    if (!keys.length) return error(404, "not_found");
    const body = JSON.stringify({ keys });
    const etag = publicDocumentEtag(body);
    const headers = { ...HEADERS, "content-type": "application/http-message-signatures-directory+json", etag };
    return req.headers.get("if-none-match") === etag ? new Response(null, { status: 304, headers }) : new Response(body, { headers });
  } catch { return error(503, "directory_unavailable"); }
}
