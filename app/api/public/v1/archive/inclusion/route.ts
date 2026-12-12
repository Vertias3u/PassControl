import { checkpointError, checkpointJson, publishArchive } from "@/lib/checkpoints/publication";
import { serviceClient } from "@/lib/supabase";

export const runtime = "edge";

export function GET(request: Request): Promise<Response> {
  return publishArchive(request, async () => {
    const hashes = new URL(request.url).searchParams.getAll("jws_sha256");
    const hash = hashes[0];
    if (hashes.length !== 1 || !hash || hash.length !== 64 || !/^[0-9a-f]{64}$/.test(hash)) {
      return checkpointError("invalid_jws_sha256", 400);
    }
    const { data, error } = await serviceClient().rpc("archive_public_inclusion", { p_jws_sha256: hash });
    if (error) return checkpointError("verification_unavailable", 503);
    if (!data) return checkpointError("not_found", 404);
    const { leaf_index, leaf_count, proof } = data;
    return checkpointJson({ leaf_index, leaf_count, proof }, 200, "private, max-age=31536000, immutable");
  });
}
