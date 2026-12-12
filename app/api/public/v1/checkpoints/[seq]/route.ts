import { checkpointError, checkpointJson, parseSequence, publishCheckpoint, sealedCache } from "@/lib/checkpoints/publication";
import { serviceClient } from "@/lib/supabase";

export function GET(request: Request, context: { params: Promise<{ seq: string }> }): Promise<Response> {
  return publishCheckpoint(request, async () => {
    const seq = parseSequence((await context.params).seq);
    if (seq === null) return checkpointError("invalid_seq", 400);

    const { data, error } = await serviceClient().rpc("checkpoint_public_one", { p_seq: seq });
    if (error) return checkpointError("verification_unavailable", 503);
    if (!data) return checkpointError("not_found", 404);
    return checkpointJson({ seq: data.seq, jws: data.jws }, 200, sealedCache);
  });
}
