import { clientIp } from "@/lib/http/client-ip";
import { rateLimit } from "@/lib/ratelimit";
import type { CheckpointReadAdmission } from "./build";

export const CHECKPOINT_PAGE_SIZE = 100;
export { isCheckpointReceiptId } from "../../cli/checkpoint-verification.mjs";

export function parseSequence(value: string): number | null {
  const seq = Number(value);
  return Number.isSafeInteger(seq) && seq >= 0 && String(seq) === value ? seq : null;
}

export function checkpointJson(body: object, status = 200, cache = "no-store"): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": cache,
      "access-control-allow-origin": "*",
      "x-robots-tag": "noindex, nofollow",
      ...(status === 429 ? { "retry-after": "60" } : {}),
    },
  });
}

export const sealedCache = "public, max-age=31536000, immutable";

export function checkpointError(code: string, status: number): Response {
  return checkpointJson({ error: { code } }, status);
}

async function admitRead({ key, limit, windowSeconds }: CheckpointReadAdmission) {
  return rateLimit(key, limit, windowSeconds, { failClosed: true });
}

export async function publishCheckpoint(
  request: Request,
  read: () => Promise<Response>,
  admit: (options: CheckpointReadAdmission) => Promise<{ success: boolean; unreadable?: boolean }> = admitRead,
  bucket: "checkpoint-read" | "archive-read" = "checkpoint-read",
): Promise<Response> {
  try {
    const limit = await admit({ key: `${bucket}:${clientIp(request, { trustedOnly: true })}`, limit: 60, windowSeconds: 60 });
    if (limit.unreadable) return checkpointError("verification_unavailable", 503);
    if (!limit.success) return checkpointError("rate_limited", 429);
    return await read();
  } catch {
    return checkpointError("verification_unavailable", 503);
  }
}

export function publishArchive(request: Request, read: () => Promise<Response>): Promise<Response> {
  return publishCheckpoint(request, read, admitRead, "archive-read");
}
