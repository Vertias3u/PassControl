"use server";
// "Ask me first": the owner's answer from the dashboard.
//
// Approving releases a restriction for one request, so it needs the strict
// second-factor gate. Denial remains reachable with the authenticated session.
import { recordAdminAction } from "@/lib/audit";
import { closeTelegramPrompt } from "@/lib/alerts/approvals";
import { decideApproval, readApproval, type ApprovalDecision } from "@/lib/state/approvals";
import { mfaAuthorizedUser } from "@/lib/mfa";
import { userClient } from "@/lib/supabase/server";

export type DecideResult = { state: ApprovalDecision | "used" | "pending" | "missing" } | { error: string };

export async function decideApprovalAction(id: string, decision: ApprovalDecision): Promise<DecideResult> {
  if (decision !== "approved" && decision !== "denied") return { error: "Unknown decision." };
  const db = await userClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) return { error: "Sign in again to answer this." };
  if (decision === "approved") {
    const gate = await mfaAuthorizedUser(db);
    if (!gate.ok || gate.user.id !== user.id) return { error: !gate.ok && gate.reason === "step_up_required"
      ? "Complete two-factor verification before approving this request."
      : "Your authentication assurance could not be verified. Try again." };
  }

  let before;
  let result;
  try {
    before = await readApproval(user.id, id);
    result = await decideApproval({ userId: user.id, id, decision, by: "dashboard" });
  } catch {
    return { error: "The answer could not be saved. Try again." };
  }

  if (result.state === decision && before) {
    await recordAdminAction({
      userId: user.id,
      action: "approval.decide",
      targetType: "agent",
      targetId: before.agentId,
      // The service and method, not the path or body: admin_audit is served by
      // the control API, and a path can name a private repository or channel.
      metadata: { decision, service: before.service, method: before.method },
    });
    if (before.telegram) await closeTelegramPrompt(user.id, before.telegram, decision);
  }
  // No revalidatePath: re-rendering the list would drop the answered request
  // and with it the confirmation beside it. The panel shows the answer, and
  // its Refresh reads the list again.
  return result;
}
