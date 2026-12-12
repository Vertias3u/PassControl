import { loadInstanceArtifactSigner, signInstanceArtifact } from "@/lib/crypto/instance-artifact-signer";
import { instanceIssuer } from "@/lib/crypto/instanceKey";
import { parsePassId, parsePassportId, ROOT_ALG } from "@/lib/crypto/pq";
import { clientIp } from "@/lib/http/client-ip";
import { rateLimit } from "@/lib/ratelimit";
import { PASS_REVOCATIONS_FORMAT, PASS_REVOCATIONS_TYP, REVOCATION_LIST_MAX_BYTES } from "@/lib/revocation-list";
import { serviceClient } from "@/lib/supabase";

export const dynamic = "force-dynamic";

const cors = { "access-control-allow-origin": "*" };

function error(status: number, code: string): Response {
  return Response.json({ error: { code } }, {
    status,
    headers: { ...cors, "cache-control": "no-store", ...(status === 429 ? { "retry-after": "60" } : {}) },
  });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const unavailable = () => error(503, "revocation_list_unavailable");
  try {
    let bucket = `agent-pass-revocations:${clientIp(req)}`;
    const limit = await rateLimit(bucket, 30, 60, { failClosed: true });
    if (limit.unreadable) return unavailable();
    if (!limit.success) return error(429, "rate_limited");

    const { id } = await ctx.params;
    if (parsePassportId(id)?.alg !== ROOT_ALG) return error(404, "not_found");

    const now = Date.now();
    const result = await serviceClient().rpc("public_pass_revocations", {
      p_passport: id, p_cutoff: new Date(now - 30 * 86_400_000).toISOString(),
    });
    if (result.error) return unavailable();
    if (result.data === null) return error(404, "not_found");
    if (!Array.isArray(result.data)) return unavailable();

    const signer = await loadInstanceArtifactSigner();
    const issuer = instanceIssuer();
    if (!signer || !issuer) return unavailable();

    // The RPC returns PID order and only the fields needed for this document.
    const passes = result.data.map(({ pid, revoked_at, exp }) => {
      if (!parsePassId(pid) || typeof revoked_at !== "string" || typeof exp !== "string") {
        throw new Error("Invalid pass revocation row");
      }
      return { pid, revokedAt: new Date(revoked_at).toISOString(), notValidAfter: new Date(exp).toISOString() };
    });
    const body = signInstanceArtifact(signer, PASS_REVOCATIONS_TYP, {
      fmt: PASS_REVOCATIONS_FORMAT, v: 1, iss: issuer, sub: id, iat: Math.floor(now / 1000), passes,
    }, { deterministic: true });
    if (body.length > REVOCATION_LIST_MAX_BYTES) return unavailable();

    return new Response(body, {
      headers: {
        ...cors,
        "cache-control": "public, max-age=60",
        "content-type": "application/jose",
        "cross-origin-resource-policy": "cross-origin",
      },
    });
  } catch {
    return unavailable();
  }
}
