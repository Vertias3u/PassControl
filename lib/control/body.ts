import { readBoundedBody } from "@/lib/http/bounded-body";

// Safe JSON body reader for control-plane writes: enforces application/json and a
// hard size cap (agent/kill payloads are tiny) before parsing.
const MAX_BYTES = 64 * 1024;

export type BodyResult =
  | { ok: true; body: any }
  | { ok: false; status: number; code: string };

export async function readJsonBody(req: Request): Promise<BodyResult> {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  if (ct && !ct.includes("application/json")) {
    return { ok: false, status: 415, code: "unsupported_media_type" };
  }
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) {
    return { ok: false, status: 413, code: "payload_too_large" };
  }
  const bounded = await readBoundedBody(req, MAX_BYTES);
  if (!bounded.ok) return { ok: false, status: 413, code: "payload_too_large" };
  const raw = bounded.text;
  if (!raw) return { ok: true, body: {} };
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, status: 400, code: "invalid_request" };
    }
    return { ok: true, body };
  } catch {
    return { ok: false, status: 400, code: "invalid_request" };
  }
}
