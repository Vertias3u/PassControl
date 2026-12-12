import { recordAdminAction } from "@/lib/audit";
import { readJsonBody } from "@/lib/control/body";
import { control } from "@/lib/control/handler";
import { errorResponse, jsonResponse } from "@/lib/control/respond";
import { parsePassId } from "@/lib/crypto/pq";
import { revokePass } from "@/lib/state/pass-revocation";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const handler = control("write", async ({ userId, db, params, keyId, requestId, req }) => {
  const id = params.id ?? "";
  if (!UUID_RE.test(id)) return errorResponse(400, "invalid_id", requestId);
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return errorResponse(parsed.status, parsed.code, requestId);
  const { pid } = parsed.body;
  if (typeof pid !== "string" || !parsePassId(pid)) return errorResponse(422, "invalid_pass_id", requestId);

  const result = await revokePass(db, userId, id, pid);
  if (!result.ok) return errorResponse(result.status, result.code, requestId);

  if (result.created) {
    await recordAdminAction({
      userId, action: "agent.pass_revoke", targetType: "agent", targetId: id,
      metadata: { pid, revoked_at: result.revokedAt, immediate: result.immediate, via: "api", key_id: keyId },
    });
  }
  return jsonResponse({ data: { id, pid, revoked_at: result.revokedAt, immediate: result.immediate } }, requestId);
});

export function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return handler(req, ctx);
}
