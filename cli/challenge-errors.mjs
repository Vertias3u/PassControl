export const PASSPORT_RETIRED_MESSAGE = "Ed25519 passports are retired. Upgrade the PassControl CLI and run passcontrol login to issue a post-quantum passport.";

export function isPassRefusal(status, code) {
  return status === 401 && (code === "pass_unknown" || code === "pass_expired" || code === "pass_revoked");
}

export function formatPassChallengeRefusal(status, code) {
  if (status === 426 && code === "passport_algorithm_retired") {
    return PASSPORT_RETIRED_MESSAGE;
  }
  if (isPassRefusal(status, code)) {
    return `The gateway refused the boarding pass (${code}) after renewal. Check the agent's status in Control Tower.`;
  }
  if (status === 403 && code === "root_login_disabled") {
    return "This gateway requires a boarding pass because root login is disabled. Upgrade your PassControl client.";
  }
  return null;
}

export function formatChallengeError(status, body) {
  const detail = String(body ?? "").trim();
  const refusal = errorBody(detail);
  const passRefusal = formatPassChallengeRefusal(status, refusal.error);
  if (passRefusal) return passRefusal;
  if (status === 403 && refusal.error === "blocked_suspended") {
    const path = /^\/dashboard\/agents\/[A-Za-z0-9-]+$/.test(refusal.recovery_path ?? "")
      ? refusal.recovery_path : "/dashboard#fleet";
    return `Agent suspended. See or resume it on the agent's page in Control Tower: ${path}`;
  }
  if (status === 403 && detail.includes("agent_not_active")) {
    return "Challenge failed: this agent is suspended or revoked. Re-enable it in the dashboard, or run `passcontrol agent resume <id>`.";
  }
  if (status === 409 && detail.includes("agent_scope_invalid")) {
    return "Challenge failed: this agent's scope list is malformed, so no visa can be minted for it. The passport itself is fine. Open the agent in the dashboard and save its scopes again.";
  }
  if (status === 401) {
    return `Challenge failed: 401 ${detail}. Check PASSPORT_ID/PASSPORT_SECRET, then retry.`;
  }
  return `Challenge failed: ${status} ${detail}`;
}

/** The gateway's JSON error body, or {} when it is not one. */
export function errorBody(detail) {
  try {
    const parsed = JSON.parse(detail);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

