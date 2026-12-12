import { rateLimit } from "@/lib/ratelimit";
import { clientIp } from "@/lib/http/client-ip";
import { serviceClient } from "@/lib/supabase";
import { parsePassportId } from "@/lib/crypto/registry";
import { ROOT_ALG, parsePassId } from "@/lib/crypto/pq";


const CORS = { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" };

function error(status: number, code: string): Response {
  return Response.json({ error: { code } }, { status, headers: {
    ...CORS, "cache-control": "no-store", ...(status === 429 ? { "retry-after": "60" } : {}),
  } });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string; pid: string }> }): Promise<Response> {
  try {
    let bucket = `agent-pass:${clientIp(req)}`;
    const limit = await rateLimit(bucket, 30, 60, { failClosed: true });
    if (limit.unreadable) return error(503, "directory_unavailable");
    if (!limit.success) return error(429, "rate_limited");

    const { id, pid } = await ctx.params;
    if (parsePassportId(id)?.alg !== ROOT_ALG || !parsePassId(pid)) return error(404, "not_found");
    const result = await serviceClient().rpc("public_pass_certificate", { p_passport: id, p_pid: pid });
    if (result.error) return error(503, "directory_unavailable");
    if (result.data === null) return error(404, "not_found");
    const { certificate, revoked_at } = result.data;
    if (typeof certificate !== "string" || (revoked_at !== null && typeof revoked_at !== "string")) {
      return error(503, "directory_unavailable");
    }
    return Response.json({ certificate, revoked_at }, {
      headers: { ...CORS, "cache-control": "public, no-cache, must-revalidate" },
    });
  } catch {
    return error(503, "directory_unavailable");
  }
}
