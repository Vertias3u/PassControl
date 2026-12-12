// Shared response shape for the control-plane API. Every response carries an
// X-Request-Id; errors are { error: { code, message, request_id } } with a safe,
// generic message (no internals leak).

export function newRequestId(): string {
  return crypto.randomUUID();
}

const MESSAGES: Record<string, string> = {
  missing_api_key: "Provide an API key as 'Authorization: Bearer <key>'.",
  invalid_api_key: "The API key is invalid or has been revoked.",
  insufficient_scope: "This operation requires a key with 'write' scope.",
  rate_limited: "Too many requests. Slow down and retry after the indicated delay.",
  invalid_id: "The resource id is malformed.",
  invalid_jti: "The delegation id (jti) is malformed.",
  invalid_delegation_revoke: "Send either { \"jti\": \"...\" } to revoke one delegation, or { \"all\": true } to revoke every delegation issued before now.",
  agent_not_found: "No agent with this id in this workspace.",
  revoke_failed: "The revocation could not be recorded. Nothing was changed; try again.",
  passport_proof_required: "Sign the passport ownership proof with this passport’s private key.",
  passport_key_in_use: "This passport key is already registered, or was retired. Use a different key.",
  no_passport: "This agent has no passport. Attach one with a signed proof.",
  passport_audience_unset: "This gateway has no PASSCONTROL_ISSUER set, so it cannot check a passport proof. Set it to the gateway's public address.",
  passport_proof_invalid: "The passport ownership proof is invalid for this account and key.",
  invalid_request: "The request body is invalid.",
  // Used by every control route that parses a body. It had no entry here, so
  // a malformed body answered the generic "Request failed." — which reads as a
  // server fault for what is entirely a caller-side mistake.
  invalid_json: "Request body could not be parsed as JSON.",
  empty_update: "No updatable fields were provided.",
  invalid_idempotency_key: "The Idempotency-Key header is missing or malformed.",
  request_in_progress: "A request with this Idempotency-Key is still being processed.",
  agent_exists: "That passport is already registered.",
  account_limit_reached:
    "This account has reached a limit on how many of these it can have. Revoke one you no longer use, or ask the operator for a higher limit.",
  agent_not_active: "Only an active passport can be rotated.",
  same_key: "That is already this agent's passport. Generate a new keypair.",
  rotation_in_progress:
    "A previous key is still inside its grace window. Wait for it to close, or end it first.",
  rotation_conflict: "This passport changed while the rotation was in flight. Read it and retry.",
  unsupported_media_type: "Request body must be application/json.",
  payload_too_large: "Request body is too large.",
  invalid_pass_id: "Invalid pass id.",
  pass_revocation_unavailable: "Pass revocation is temporarily unavailable.",
  not_found: "Resource not found.",
  incomplete_coverage: "The complete requested set could not be read. No new signed evidence was issued. Please try again.",
  query_failed: "The request could not be completed. Please try again.",
  too_many_open_holds: "This agent has too many open holds to rebuild its budget. Resolve open holds and retry.",
  export_unavailable: "The workspace export could not be built. Please try again.",
  auth_lookup_failed: "The request could not be completed. Please try again.",
  account_unavailable: "The account could not be read. Please try again.",
  system_forbidden: "This API key is not authorized to read system health.",
  system_totp_required: "The account owning this API key must verify an authenticator app before reading system health.",
  system_not_configured: "This instance names no system-health operators, so it authorizes no API key.",
  system_allowlist_invalid: "This instance's system-health operator list is malformed and authorizes no API key.",
  invalid_seq: "The statement sequence number must be a positive integer.",
  receipt_not_in_statement: "That call is not covered by this statement.",
  // The two below are the finding this product exists to surface, so they say
  // what happened rather than "request failed". `agent_logs` is append-only by
  // trigger including for service_role, so reaching either state took action.
  statement_receipts_missing:
    "The record no longer contains every call this statement committed to. The statement itself is still valid and still signed — it is the underlying calls that have changed, so no inclusion proof can be produced against it.",
  statement_receipts_altered:
    "A call this statement committed to no longer matches what was signed. The statement itself is still valid and still signed — it is the underlying call that has changed, so no inclusion proof can be produced against it.",
  internal_error: "Something went wrong. Please try again.",
  session_too_large: "This session has more calls than one seal can carry.",
  seal_unavailable: "This instance has no signing key configured, so it cannot seal sessions.",
};

// Codes whose caller-specific sentence is safe to show instead of the fixed one.
// An account limit's sentence says WHICH limit (live or daily) and its number,
// which decide what the caller does next (revoke one, or wait); it is built by
// lib/account-limits.ts from the database's refusal and carries nothing else.
const DETAIL_SHOWN = new Set(["account_limit_reached"]);

export function errorResponse(
  status: number,
  code: string,
  requestId: string,
  extraHeaders: Record<string, string> = {},
  detail?: string
): Response {
  const message = detail && DETAIL_SHOWN.has(code) ? detail : (MESSAGES[code] ?? "Request failed.");
  return new Response(
    JSON.stringify({ error: { code, message, request_id: requestId } }),
    {
      status,
      headers: { "content-type": "application/json", "x-request-id": requestId, ...extraHeaders },
    }
  );
}

export function jsonResponse(body: unknown, requestId: string, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": requestId },
  });
}
