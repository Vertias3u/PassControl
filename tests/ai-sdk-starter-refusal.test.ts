import { describe, expect, it } from "vitest";
import { classifyRefusal } from "../examples/ai-sdk-starter/refusal.mjs";

describe("ai-sdk-starter refusal classification", () => {
  it("classifies 402 budget refusals with message and retry-after", () => {
    expect(
      classifyRefusal(
        402,
        JSON.stringify({
          error: "blocked_budget",
          message: "This call would exceed this agent's cumulative spending limit.",
        }),
        { "x-passcontrol-receipt-id": "rcpt-budget" }
      )
    ).toEqual({
      status: "refused",
      http: 402,
      code: "blocked_budget",
      message: "This call would exceed this agent's cumulative spending limit.",
      receiptId: "rcpt-budget",
    });

    expect(
      classifyRefusal(
        402,
        JSON.stringify({ error: "blocked_budget_period", message: "Period limit reached." }),
        { "x-passcontrol-receipt-id": "rcpt-period", "retry-after": "3600" }
      )
    ).toEqual({
      status: "refused",
      http: 402,
      code: "blocked_budget_period",
      message: "Period limit reached.",
      retryAfter: 3600,
      receiptId: "rcpt-period",
    });

    expect(
      classifyRefusal(
        402,
        JSON.stringify({ error: "blocked_budget_pause", message: "Pause line reached." }),
        { "x-passcontrol-receipt-id": "rcpt-pause" }
      )
    ).toEqual({
      status: "refused",
      http: 402,
      code: "blocked_budget_pause",
      message: "Pause line reached.",
      receiptId: "rcpt-pause",
    });

    expect(
      classifyRefusal(
        402,
        JSON.stringify({ error: "blocked_budget_subagent" }),
        { "x-passcontrol-receipt-id": "rcpt-sub" }
      )
    ).toEqual({
      status: "refused",
      http: 402,
      code: "blocked_budget_subagent",
      receiptId: "rcpt-sub",
    });

    expect(
      classifyRefusal(402, JSON.stringify({ error: "blocked_budget_delegation" }), {})
    ).toMatchObject({ status: "refused", http: 402, code: "blocked_budget_delegation" });

    expect(
      classifyRefusal(402, JSON.stringify({ error: "blocked_budget_mission" }), {})
    ).toMatchObject({ status: "refused", http: 402, code: "blocked_budget_mission" });

    expect(
      classifyRefusal(402, JSON.stringify({ error: "unpriced_model" }), {})
    ).toMatchObject({ status: "refused", http: 402, code: "unpriced_model" });
  });

  it("rejects mismatched HTTP status for budget refusals (403 is not a real budget refusal)", () => {
    expect(
      classifyRefusal(403, JSON.stringify({ error: "blocked_budget" }), {
        "x-passcontrol-receipt-id": "wrong-status",
      })
    ).toEqual({
      status: "error",
      http: 403,
      code: "blocked_budget",
      receiptId: "wrong-status",
    });
  });

  it("classifies 403/429/400/409 governance refusals", () => {
    for (const [http, code] of [
      [403, "blocked_scope"],
      [403, "blocked_suspended"],
      [403, "blocked_endpoint"],
      [403, "blocked_policy"],
      [429, "blocked_policy"],
      [403, "blocked_secret"],
      [403, "blocked_session_cap"],
      [402, "blocked_session_cap"],
      [429, "blocked_loop"],
      [403, "delegation_revoked"],
      [403, "mission_required"],
      [403, "approval_denied"],
      [409, "approval_pending"],
      [400, "server_side_tools_unsupported"],
    ] as const) {
      expect(classifyRefusal(http, JSON.stringify({ error: code }), {})).toMatchObject({
        status: "refused",
        http,
        code,
      });
    }
  });

  it("does not treat audit-only blocked_killed or 503 blocked_budget_state as wire refusals", () => {
    expect(
      classifyRefusal(403, JSON.stringify({ error: "blocked_killed" }), {})
    ).toEqual({
      status: "error",
      http: 403,
      code: "blocked_killed",
      receiptId: null,
    });

    expect(
      classifyRefusal(503, JSON.stringify({ error: "blocked_budget_state" }), {
        "x-passcontrol-receipt-id": "rcpt-state",
      })
    ).toEqual({
      status: "error",
      http: 503,
      code: "blocked_budget_state",
      receiptId: "rcpt-state",
    });
  });

  it("treats upstream provider errors and provider_credit_exhausted as error, not refused", () => {
    expect(
      classifyRefusal(503, JSON.stringify({ error: { message: "unavailable" } }), {})
    ).toEqual({
      status: "error",
      http: 503,
      code: null,
      receiptId: null,
    });

    expect(
      classifyRefusal(402, JSON.stringify({ error: "provider_credit_exhausted" }), {})
    ).toEqual({
      status: "error",
      http: 402,
      code: "provider_credit_exhausted",
      receiptId: null,
    });
  });
});
