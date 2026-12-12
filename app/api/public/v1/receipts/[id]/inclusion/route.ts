import { checkpointError, checkpointJson, publishCheckpoint, isCheckpointReceiptId, sealedCache } from "@/lib/checkpoints/publication";
import { serviceClient } from "@/lib/supabase";

export function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return publishCheckpoint(request, async () => {
    const { id } = await context.params;
    if (!isCheckpointReceiptId(id)) return checkpointError("invalid_receipt_id", 400);

    const { data, error } = await serviceClient().rpc("checkpoint_public_inclusion", { p_receipt_id: id });
    if (error) return checkpointError("verification_unavailable", 503);
    if (!data) return checkpointError("pending", 404);
    const { seq, leaf_index, tree_size, proof } = data;
    return checkpointJson({ seq, leaf_index, tree_size, proof }, 200, sealedCache);
  });
}
