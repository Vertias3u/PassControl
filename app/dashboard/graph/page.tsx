import { redirect } from "next/navigation";
import { userClient } from "@/lib/supabase/server";
import { needsMfaStepUp } from "@/lib/mfa";
import { readKillState } from "@/lib/state/killswitch";
import { shadowRevision } from "@/lib/policy-shadow";
import { operatorEmails } from "@/lib/operator-allowlist";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { ControlGraph } from "@/components/dashboard/ControlGraph";
import {
  buildControlGraph,
  type ControlGraphAgentRow,
  type ControlGraphGrantRow,
} from "@/lib/control-graph";
import type { DepartureRow } from "@/lib/departures";

export const dynamic = "force-dynamic";
export const metadata = { title: "Control graph" };

const AGENT_LIMIT = 75;
const LOG_LIMIT = 40;

export default async function ControlGraphPage() {
  const db = await userClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) redirect("/login");
  if (await needsMfaStepUp(db)) redirect("/login/verify");

  const now = new Date().toISOString();
  const [agentsResult, credentialsResult, grantsResult, logsResult, kill] = await Promise.all([
    db
      .from("agents")
      .select("id, name, passport_pubkey, status, allowed_scopes, budget_tokens, budget_cents, spent_tokens, spent_microcents, policy, policy_shadow, fallbacks")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(AGENT_LIMIT),
    db
      .from("provider_credentials")
      .select("provider")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(20),
    db
      .from("break_glass_grants")
      .select("id, agent_id, scopes, expires_at, revoked_at")
      .eq("user_id", user.id)
      .is("revoked_at", null)
      .gt("expires_at", now)
      .order("expires_at", { ascending: true })
      .limit(75),
    db
      .from("agent_logs")
      .select("id, agent_id, user_id, created_at, passport_id, jti, auth_method, agent_access_key_id, credential_use_id, provider, model, input_tokens, output_tokens, cost_microcents, enforced_tokens, enforced_microcents, status, latency_ms, receipt, policy_shadow_would, call_kind, endpoint, client_kind, client_session, client_agent, client_parent")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(LOG_LIMIT),
    readKillState(user.id),
  ]);

  const unavailable = Boolean(
    agentsResult.error || credentialsResult.error || grantsResult.error || logsResult.error
  );
  const agents = (agentsResult.data ?? []) as ControlGraphAgentRow[];
  const logs = (logsResult.data ?? []) as DepartureRow[];
  const snapshot = buildControlGraph({
    agents,
    providerCredentials: (credentialsResult.data ?? []).map((row) => String(row.provider)),
    grants: (grantsResult.data ?? []) as ControlGraphGrantRow[],
    logs,
    killArmed: kill.userKill || kill.platformKill,
    denylistedAgentIds: kill.denylist,
  });
  const callContext = {
    shadowRevisions: Object.fromEntries(
      (agentsResult.data ?? []).map((agent) => [agent.id, shadowRevision(agent.policy_shadow ?? null)])
    ),
    agentNames: Object.fromEntries((agentsResult.data ?? []).map((agent) => [agent.id, String(agent.name ?? "")])),
  };

  const agentCount = snapshot.nodes.filter((node) => node.kind === "agent").length;
  const providerCount = snapshot.nodes.filter((node) => node.kind === "provider").length;
  const routeCount = snapshot.edges.filter(
    (edge) => edge.kind === "scope" || edge.kind === "elevation" || edge.kind === "fallback"
  ).length;

  return (
    <DashboardShell
      userId={user.id}
      showBetaOperator={operatorEmails().has(user.email?.trim().toLowerCase() ?? "")}
      active="graph"
      eyebrow=""
      title="Control graph"
      description="What is connected to what, right now."
      contentClassName="pc-agent-content pc-control-graph-page"
    >
      {unavailable ? (
        <section className="pc-control-graph-unavailable max-w-prose" role="status">
          <strong>Control graph unavailable</strong>
          <span>One or more read-only topology sources could not be loaded. No empty-state claim is being made.</span>
        </section>
      ) : (
        <section className="pc-agent-group pc-graph-section" aria-label="Capability topology">
          <p className="pc-graph-lead max-w-prose" data-graph-lead>
            {agentCount} {agentCount === 1 ? "agent" : "agents"} · {providerCount}{" "}
            {providerCount === 1 ? "provider" : "providers"} · {routeCount}{" "}
            {routeCount === 1 ? "allowed route" : "allowed routes"}
            {snapshot.killArmed ? (
              <>
                {" "}·{" "}
                <span className="pc-graph-lead__signal" data-signal="danger">
                  Kill switch armed
                </span>
              </>
            ) : null}
            {snapshot.emergencyBlockedCount > 0 ? (
              <>
                {" "}·{" "}
                <span className="pc-graph-lead__signal" data-signal="danger">
                  {snapshot.emergencyBlockedCount}{" "}
                  {snapshot.emergencyBlockedCount === 1 ? "agent" : "agents"} emergency-blocked
                </span>
              </>
            ) : null}
            .
          </p>
          <ControlGraph
            userId={user.id}
            initialSnapshot={snapshot}
            callContext={callContext}
            historyNote="The graph never reconstructs history with today's policy."
          />
        </section>
      )}
    </DashboardShell>
  );
}
