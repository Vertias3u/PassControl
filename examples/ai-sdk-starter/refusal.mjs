export const receiptsHeader = 'x-passcontrol-receipt-id';

// PassControl gateway wire refusal codes and their HTTP status codes.
// `blocked_killed` is audit/receipt-only (the wire returns 403 `blocked_suspended`).
// `blocked_budget_state` (503) is a gateway state fault, not a budget cap refusal.
export const REFUSAL_STATUSES = {
  blocked_budget: [402],
  blocked_budget_period: [402],
  blocked_budget_pause: [402],
  blocked_budget_subagent: [402],
  blocked_budget_delegation: [402],
  blocked_budget_mission: [402],
  blocked_session_cap: [402, 403],
  unpriced_model: [402],
  unpriced_endpoint: [402],
  unpriced_option: [402],
  blocked_suspended: [403],
  blocked_scope: [403],
  blocked_endpoint: [403],
  blocked_policy: [403, 429],
  blocked_secret: [403],
  blocked_loop: [429],
  delegation_revoked: [403],
  mission_required: [403],
  mission_ended: [403],
  mission_invalid: [403],
  mission_unsupported_delegation_depth: [403],
  approval_denied: [403],
  approval_pending: [409],
  approval_queue_full: [429],
  server_side_tools_unsupported: [400],
  background_not_supported: [400],
  model_selection_unsupported: [400],
};

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name) ?? null;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] ?? null : null;
}

export function classifyRefusal(statusCode, responseBody, responseHeaders) {
  let body;
  try { body = JSON.parse(responseBody ?? 'null'); } catch { /* not JSON */ }
  const code = typeof body?.error === 'string' && /^[a-z0-9_]{1,60}$/.test(body.error) ? body.error : null;
  const message = typeof body?.message === 'string' && body.message.trim() ? body.message.trim() : null;
  const receiptId = readHeader(responseHeaders, receiptsHeader);
  const retryAfterRaw = readHeader(responseHeaders, 'retry-after');
  const retryAfter = retryAfterRaw && /^\d+$/.test(retryAfterRaw) ? Number(retryAfterRaw) : null;
  const allowedStatuses = code && Object.hasOwn(REFUSAL_STATUSES, code) ? REFUSAL_STATUSES[code] : null;
  const refused = Boolean(allowedStatuses && allowedStatuses.includes(statusCode));
  return {
    status: refused ? 'refused' : 'error',
    http: statusCode,
    code,
    ...(message ? { message } : {}),
    ...(retryAfter !== null ? { retryAfter } : {}),
    receiptId,
  };
}
