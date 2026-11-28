import { PUBLIC_API_META } from "@/lib/public-api";
import { clientIp } from "@/lib/http/client-ip";
import { serviceClient } from "@/lib/supabase";
import { lookupPublicPassport } from "@/lib/verify/passport";

function json(body: Record<string, unknown>, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ ...body, ...PUBLIC_API_META }), {
    status,
    headers: {
      "content-type": "application/json",
      "x-robots-tag": "noindex, nofollow",
      "cache-control": "no-store",
      // Verification is something other deployments do, from their own servers.
      "access-control-allow-origin": "*",
      ...extra,
    },
  });
}

export async function publicPassportResponse(req: Request, passportId: string): Promise<Response> {
  const result = await lookupPublicPassport(serviceClient(), passportId ?? "", clientIp(req));

  if (result.ok) return json({ data: result.passport }, 200);

  if (result.reason === "throttled") {
    return json({ error: { code: "rate_limited" } }, 429, { "retry-after": "60" });
  }
  // 503, never 404, on an outage. Answering "no such passport" when the database
  // is unreachable is a false statement about someone's identity — and a
  // machine consumer is far more likely than a human to act on it.
  if (result.reason === "unavailable") {
    return json({ error: { code: "verification_unavailable" } }, 503);
  }
  // Two different agents answer to this key, and naming one would publish an
  // identity claim the gateway itself refuses to make. 409, not 404: the
  // passport exists, and "no such passport" would be its own false statement.
  if (result.reason === "ambiguous") {
    return json({ error: { code: "passport_ambiguous" } }, 409);
  }
  return json({ error: { code: "not_found" } }, 404);
}
