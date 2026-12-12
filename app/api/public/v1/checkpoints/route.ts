import { sealPendingHourIfDue } from "@/lib/checkpoints/build";
import { CHECKPOINT_PAGE_SIZE, checkpointError, checkpointJson, parseSequence, publishCheckpoint, sealedCache } from "@/lib/checkpoints/publication";
import { serviceClient } from "@/lib/supabase";

export const runtime = "nodejs";

export function GET(request: Request): Promise<Response> {
  const cursors = new URL(request.url).searchParams.getAll("after");
  const after = cursors.length ? parseSequence(cursors[0]!) : -1;
  if (cursors.length > 1 || after === null) {
    return publishCheckpoint(request, async () => checkpointError("invalid_after", 400));
  }

  return publishCheckpoint(request, async () => {
    const { data, error } = await serviceClient().rpc("checkpoint_public_page", { p_after: after });
    if (error || !Array.isArray(data)) return checkpointError("verification_unavailable", 503);

    const checkpoints = data.slice(0, CHECKPOINT_PAGE_SIZE).map(({ seq, jws }) => ({ seq, jws }));
    const next_after = data.length > CHECKPOINT_PAGE_SIZE ? checkpoints.at(-1)!.seq : null;
    // Only the tail can grow between reads.
    return checkpointJson({ checkpoints, next_after }, 200, next_after === null ? "no-store" : sealedCache);
  }, process.env.CHECKPOINT_SCHEDULER_ENABLED === "true" ? undefined : sealPendingHourIfDue);
}
