import { scopeAllows } from "@/lib/scope";
import type { validateAgentUpdate } from "@/lib/validate";

type Patch = ReturnType<typeof validateAgentUpdate>;
export const AGENT_POLICY_COLUMNS = "budget_tokens,budget_cents,budget_period,budget_period_cents,pause_percent,pause_action,pause_switch_provider,pause_switch_model,allowed_scopes,fallbacks";

/** Only changes we can prove restrictive bypass step-up. Unknown old state is
 * never evidence that a new permission was already granted. */
export function agentPolicyLoosens(before: Record<string, unknown>, next: Patch): boolean {
  for (const field of ["budget_tokens", "budget_cents", "budget_period_cents", "pause_percent"] as const) {
    if (!(field in next)) continue;
    const old = before[field];
    const value = next[field];
    if (old === undefined) return true;
    if (old !== null && (value === null || typeof old !== "number" || (value as number) > old)) return true;
  }
  // Periods carry different reset histories; neither direction is provably a
  // tightening just by comparing the two numeric caps.
  if (next.budget_period !== undefined && next.budget_period !== before.budget_period && before.budget_period !== null) return true;
  if (next.pause_action === "switch" && (before.pause_action !== "switch" ||
    next.pause_switch_provider !== before.pause_switch_provider || next.pause_switch_model !== before.pause_switch_model)) return true;
  if (next.allowed_scopes) {
    const previous = before.allowed_scopes;
    if (!Array.isArray(previous)) return true;
    for (const scope of next.allowed_scopes) for (const model of scope.models) {
      // Equal globs, a universal glob, or an exact model covered by an old glob
      // prove inclusion. For other glob edits, require the factor conservatively.
      const covered = previous.some(old => old?.provider === scope.provider && Array.isArray(old.models) &&
        old.models.some((pattern: unknown) => typeof pattern === "string" &&
          (pattern === model || pattern === "*" || (!model.includes("*") && scopeAllows([{ provider: scope.provider, models: [pattern] }], scope.provider, model)))));
      if (!covered) return true;
    }
  }
  if (next.fallbacks) {
    if (!Array.isArray(before.fallbacks)) return true;
    for (const entry of next.fallbacks) {
      if (!before.fallbacks.some(old => old?.provider === entry.provider && old?.model === entry.model)) return true;
    }
  }
  return false;
}
