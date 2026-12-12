import { LATTICE_REFUSAL } from "@/lib/crypto/registry";
import { findAuthenticatablePassport } from "@/lib/auth/passport";
import { authHmacKey, AUTH_HMAC_LABELS } from "@/lib/crypto/derived-auth-hmac";
import { instanceIssuer } from "@/lib/crypto/instanceKey";
import { activeSignatureBudget, MAX_PASS_CERTIFICATE_CHARS, verifyPassPop } from "@/lib/crypto/pq";
import { readBoundedBody } from "@/lib/http/bounded-body";
import { clientIp } from "@/lib/http/client-ip";
import { passportSourceFingerprint } from "@/lib/passport-source-observation";
import { rateLimitFailClosed } from "@/lib/ratelimit";
import { serviceClient } from "@/lib/supabase";


const IP_WINDOW = 60;
const IP_LIMIT = 20;
function fail(status: number, error: string, retryAfter?: number): Response {
  return Response.json({ error }, { status, headers: {
    "cache-control": "no-store",
    ...(retryAfter === undefined ? {} : { "retry-after": String(retryAfter) }),
  } });
}

export async function POST(req: Request): Promise<Response> {
  const maxBodyBytes = activeSignatureBudget("passRegistrationBody")!;
  try {
    const fingerprint = await passportSourceFingerprint(
      "pass-registration", clientIp(req), await authHmacKey(AUTH_HMAC_LABELS.challengeRateLimit),
    );
    let bucket = `passes-ip:${fingerprint}`;
    const limit = await rateLimitFailClosed(bucket, IP_LIMIT, IP_WINDOW);
    if (limit.unreadable) return fail(503, "authentication_rate_limit_unavailable");
    if (!limit.success) return fail(429, "rate_limited", IP_WINDOW);
  } catch {
    return fail(503, "authentication_rate_limit_unavailable");
  }

  if (req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return fail(415, "unsupported_media_type");
  }
  let body: { certificate?: unknown; pop?: unknown } | null;
  try {
    const bounded = await readBoundedBody(req, maxBodyBytes);
    if (!bounded.ok) return fail(413, "payload_too_large");
    body = JSON.parse(bounded.text);
  } catch {
    return fail(400, "invalid_json");
  }
  if (typeof body?.certificate === "string" && body.certificate.length > MAX_PASS_CERTIFICATE_CHARS) {
    return fail(413, "payload_too_large");
  }
  if (!body || typeof body.certificate !== "string" || !body.certificate || typeof body.pop !== "string" || !body.pop) {
    return fail(400, "missing_fields");
  }

  const iss = instanceIssuer();
  if (!iss) return fail(503, "issuer_not_configured");
  const now = Date.now();
  const proof = verifyPassPop(body.certificate, body.pop, { iss, now: Math.floor(now / 1000) });
  if (!proof.ok && (proof.reason === LATTICE_REFUSAL || proof.reason === "root_login_disabled")) return fail(403, proof.reason);
  if (!proof.ok) return fail(401, "invalid_pass_proof");
  const { sub, pid, nbf, exp, key } = proof.claims;

  try {
    const db = serviceClient();
    const found = await findAuthenticatablePassport(db, sub, "id, user_id, status, passport_owned_at, previous_owned", now);
    if (!found.ok) {
      return found.code === "lookup_failed" ? fail(503, "authentication_unavailable") : fail(found.status, found.code);
    }
    const { agent, usedRetiredKey } = found;
    if (typeof agent.user_id !== "string" || typeof agent.id !== "string") return fail(503, "authentication_unavailable");
    const ownsRoot = usedRetiredKey
      ? agent.previous_owned === true
      : typeof agent.passport_owned_at === "string" && Number.isFinite(Date.parse(agent.passport_owned_at));
    if (!ownsRoot) return fail(403, "passport_not_owned");

    const success = (status: 200 | 201) => Response.json({ pid, nbf, exp }, {
      status, headers: { "cache-control": "no-store" },
    });
    // The conflict check must see the globally unique PID, even if a different
    // tenant used it. No fields from that tenant ever leave the route.
    const existing = await db.from("agent_passes").select("agent_id,user_id,passport_pubkey,certificate").eq("pid", pid).maybeSingle();
    if (existing.error) return fail(503, "authentication_unavailable");
    if (existing.data) {
      const row = existing.data;
      return row.agent_id === agent.id && row.user_id === agent.user_id &&
        row.passport_pubkey === sub && row.certificate === body.certificate ? success(200) : fail(409, "pass_conflict");
    }
    if (usedRetiredKey) return fail(403, "passport_retiring");
    const retained = await db.from("pass_tombstones").select("pid").eq("pid", pid).limit(1).maybeSingle();
    if (retained.error) return fail(503, "authentication_unavailable");
    if (retained.data) return fail(409, "pass_conflict");

    // Recheck the root under a row lock, so a concurrent retirement cannot
    // leave a new pass beyond the reach of the retirement trigger.
    const written = await db.rpc("register_agent_pass", {
      p_agent_id: agent.id, p_user_id: agent.user_id, p_passport: sub, p_pid: pid,
      p_pub: key.pub, p_certificate: body.certificate,
      p_nbf: new Date(nbf * 1000).toISOString(), p_exp: new Date(exp * 1000).toISOString(),
    });
    if (written.error?.code === "23514") {
      if (written.error.message === "agent_pass_limit_reached") return fail(409, "pass_limit_reached");
      if (["pass_registration_ineligible", "agent_pass_root_not_current"].includes(written.error.message)) {
        return fail(403, "passport_not_eligible");
      }
      return fail(400, "invalid_pass_certificate");
    }
    if (!written.error) {
      if (written.data === "created") return success(201);
      if (written.data === "exists") return success(200);
      if (written.data === "conflict") return fail(409, "pass_conflict");
      if (written.data === "rate_hour") return fail(429, "rate_limited", 3600);
      if (written.data === "rate_day") return fail(429, "rate_limited", 86400);
    }
    return fail(503, "authentication_unavailable");
  } catch {
    return fail(503, "authentication_unavailable");
  }
}
