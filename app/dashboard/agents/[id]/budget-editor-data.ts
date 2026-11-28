import type { SupabaseClient } from "@supabase/supabase-js";
import type { BudgetEditorAgent } from "@/components/AgentFleetTable";

/** Never open an editor with guessed pause/switch settings on an incomplete read. */
export async function readBudgetEditorAgent(
  db: Pick<SupabaseClient, "from">,
  userId: string,
  agentId: string,
): Promise<BudgetEditorAgent | null> {
  const { data, error } = await db.from("agents")
    .select("id, name, budget_tokens, budget_cents, budget_period, budget_period_cents, pause_percent, pause_action, pause_switch_provider, pause_switch_model, allowed_scopes")
    .eq("user_id", userId).eq("id", agentId).maybeSingle();
  return error || !data ? null : data as BudgetEditorAgent;
}
