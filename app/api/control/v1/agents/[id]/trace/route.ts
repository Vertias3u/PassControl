// POST /api/control/v1/agents/{id}/trace — non-cacheable, read-only gate snapshot.

import { control } from "@/lib/control/handler";
import { readJsonBody } from "@/lib/control/body";
import { errorResponse, jsonResponse } from "@/lib/control/respond";
import { rateLimit } from "@/lib/ratelimit";
import { isScopeProvider } from "@/lib/providers";
import { evaluateDecisionTrace } from "./decision-trace";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MODEL_LENGTH = 200;
const TRACE_RATE_LIMIT = 30;
const TRACE_RATE_WINDOW_S = 60;

function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

// Generous, because it bounds a projection rather than a real call: the point
// is to refuse nonsense, not to have an opinion about a model's output limit.
const MAX_TRACE_OUTPUT_TOKENS = 10_000_000;

const handler = control("read", async ({ req, userId, db, params, requestId }) => {
  const agentId = params.id ?? "";
  if (!UUID_RE.test(agentId)) return noStore(errorResponse(400, "invalid_id", requestId));

  // This is the sole trace-specific Redis mutation. It is deliberately outside
  // all agent governance namespaces and is required to prevent free probing.
  const traceLimit = await rateLimit(
    `decision-trace:${userId}`,
    TRACE_RATE_LIMIT,
    TRACE_RATE_WINDOW_S
  );
  if (!traceLimit.success) {
    return noStore(
      errorResponse(429, "rate_limited", requestId, {
        "retry-after": String(TRACE_RATE_WINDOW_S),
      })
    );
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) return noStore(errorResponse(parsed.status, parsed.code, requestId));
  const provider = typeof parsed.body?.provider === "string" ? parsed.body.provider : "";
  const model = typeof parsed.body?.model === "string" ? parsed.body.model.trim() : "";
  if (!isScopeProvider(provider) || !model || model.length > MAX_MODEL_LENGTH) {
    return noStore(errorResponse(400, "invalid_request", requestId));
  }

  // Optional, and validated like every other body field: a size the operator
  // knows their agent sends. Absent means "project the gateway's own default",
  // which is what the panel has always done.
  let maxOutputTokens: number | null = null;
  if (parsed.body?.max_tokens !== undefined && parsed.body.max_tokens !== null) {
    const raw = parsed.body.max_tokens;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1 || raw > MAX_TRACE_OUTPUT_TOKENS) {
      return noStore(errorResponse(400, "invalid_request", requestId));
    }
    maxOutputTokens = Math.floor(raw);
  }

  const evaluatedAt = new Date();
  let policyAt = evaluatedAt;
  if (parsed.body?.timestamp !== undefined && parsed.body.timestamp !== "") {
    if (
      typeof parsed.body.timestamp !== "string" ||
      !/Z$/i.test(parsed.body.timestamp)
    ) {
      return noStore(errorResponse(400, "invalid_request", requestId));
    }
    policyAt = new Date(parsed.body.timestamp);
    if (!Number.isFinite(policyAt.getTime())) {
      return noStore(errorResponse(400, "invalid_request", requestId));
    }
  }

  const result = await evaluateDecisionTrace({
    db,
    userId,
    agentId,
    provider,
    model,
    maxOutputTokens,
    evaluatedAt,
    policyAt,
  });
  if (!result.ok) {
    return noStore(errorResponse(result.status, result.code, requestId));
  }
  return noStore(jsonResponse({ data: result.trace }, requestId));
}, { idempotency: false });

export function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> }
): Promise<Response> {
  // POST prevents bookmark/deep-link replay. The wrapper is told to ignore
  // Idempotency-Key, so it cannot create an idempotency record for a read.
  // The request is passed through untouched. It used to be re-wrapped as
  // `new Request(req, { headers })` to strip that header, and on Vercel's Node
  // runtime that threw "Failed to parse URL from [object Request]": the
  // incoming Request came from a different Request implementation than the
  // constructor (undici accepts only its own). Which second implementation
  // is not proven: locally on Next 15.5 / Node 22 the call works (research
  // 2026-12-01; suspects are Node 26 on Vercel, Sentry's handler wrapping, the
  // launcher). Every live trace was a 500 until the fix. Copying the body would read it
  // before the wrapper's IP limit and key check, so the header is skipped there.
  return handler(req, ctx);
}
