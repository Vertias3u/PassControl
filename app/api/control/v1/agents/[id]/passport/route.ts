// POST /api/control/v1/agents/{id}/passport — attach a passport key to a keyless agent
// with a signed proof (write scope).
//
// Owner decision 2026-11-24 (round-3 review): a workspace import restores every agent
// WITHOUT its passport, keeping the key only as a note (0107), because a file proves
// nothing about who holds a key. This is how the owner puts it back. The proof is the same
// one every registration needs, signed by the passport's private key over the caller's
// user id (cli/passport-proof.mjs), so a control key alone cannot attach a key it does not
// hold. fleet.attachAgentPassport verifies it; the database (0101, 0107) refuses an agent
// that already has a key, a revoked agent, and a key registered elsewhere.

import { control } from "@/lib/control/handler";
import { jsonResponse, errorResponse } from "@/lib/control/respond";
import { readJsonBody } from "@/lib/control/body";
import { attachAgentPassport } from "@/lib/fleet";
import { passportProofProblem, passportProofStatus } from "@/lib/auth/passport-proof";
import { recordAdminAction } from "@/lib/audit";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const handler = control("write", async ({ req, userId, db, params, keyId, requestId }) => {
  const id = params.id ?? "";
  if (!UUID_RE.test(id)) return errorResponse(400, "invalid_id", requestId);
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return errorResponse(parsed.status, parsed.code, requestId);
  const body = parsed.body as Record<string, unknown>;
  if (typeof body.passportPubkey !== "string") return errorResponse(422, "invalid_request", requestId);
  // Same code as creating or rotating a passport without its proof, and the same order:
  // a gateway with no address to check against says so first (503).
  if (typeof body.passportProof !== "string" || !body.passportProof) {
    const problem = passportProofProblem(userId, body.passportPubkey, undefined) ?? "passport_proof_required";
    return errorResponse(passportProofStatus(problem), problem, requestId);
  }

  const r = await attachAgentPassport(db, userId, id, body.passportPubkey, body.passportProof);
  if (!r.ok) return errorResponse(r.status, r.code, requestId);

  await recordAdminAction({
    userId,
    action: "agent.update",
    targetType: "agent",
    targetId: id,
    metadata: { passport_attached: true, via: "api", key_id: keyId },
  });
  return jsonResponse({ data: { id: r.value.id, passport_pubkey: r.value.passportPubkey } }, requestId);
});

export function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  return handler(req, ctx);
}
