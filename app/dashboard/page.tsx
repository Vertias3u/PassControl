import { loadInstanceArtifactSigner } from "@/lib/crypto/instance-artifact-signer";
// Control Tower — server component. Loads owned agents + recent audit via the
// user-scoped (RLS) client and composes the dashboard.
import { Suspense } from "react";
import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { WeeklyRecapCard } from "@/components/dashboard/WeeklyRecapCard";
import { userClient } from "@/lib/supabase/server";
import { observeKillState, readKillState } from "@/lib/state/killswitch";
import { listPendingApprovals } from "@/lib/state/approvals";
import { countFleetAgents, homeHeadline, homeStatusLine } from "@/lib/dashboard-headline";
import { GlobalKillSwitchBar } from "@/components/GlobalKillSwitchBar";
import { FleetOverviewCards } from "@/components/FleetOverviewCards";
import { AgentFleetTable } from "@/components/AgentFleetTable";
import { visaTtlSeconds } from "@/lib/auth/visa";
import { callOutcome, isDeliberateRefusal } from "@/lib/call-outcome";
import { DeparturesBoard } from "@/components/DeparturesBoard";
import { needsMfaStepUp } from "@/lib/mfa";
import { redirect } from "next/navigation";
import { SpendChart } from "@/components/SpendChart";
import { SpendReconciliation } from "@/components/SpendReconciliation";
import { PassportIssuanceModal } from "@/components/PassportIssuanceModal";
import { DirectAgentConnect } from "@/components/DirectAgentConnect";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { SectionHeader } from "@/components/dashboard/SectionHeader";
import { ActivityWorkspace } from "@/components/dashboard/ActivityWorkspace";
import { FleetAttentionQueue } from "@/components/dashboard/FleetAttentionQueue";
import {
  buildFleetAttention,
  summariseFleetAttention,
  attentionItemTone,
  withLastSeenFromLogs,
} from "@/lib/dashboard-attention";
import { partitionByClass } from "@/lib/call-class";
import { shadowRevision } from "@/lib/policy-shadow";
import { OperationsPanel } from "@/components/dashboard/OperationsPanel";
import { FirstCallActivation } from "@/components/dashboard/FirstCallActivation";
import { onboardingStateHidden, type RefusalTest } from "@/lib/first-call-activation";
import { buildCloudSupportBundle, type CloudOperationsSignals } from "@/lib/cloud-operations";
import { instanceIssuer } from "@/lib/crypto/instanceKey";
import { isSentryConfigured } from "@/lib/observability";
import { llmCredentialProviders } from "@/lib/providers/available";
import { operatorEmails } from "@/lib/operator-allowlist";
import { redis } from "@/lib/state/redis";
import { readPeriodUsageMany } from "@/lib/state/holds";
import type { PeriodKind } from "@/lib/period";
import type { PeriodUsageView } from "@/lib/period-display";
import {
  readDeclaredKeyStorageMany,
  toDeclaredKeyStorageView,
  type DeclaredKeyStorageView,
} from "@/lib/passport-key-storage";
import { readKeyCustodyExpectation } from "@/lib/key-custody-expectation";
import { serviceClient } from "@/lib/supabase";
import { buildSpendReconciliation } from "@/lib/spend-reconciliation";
// The shipped CLI is plain ESM and intentionally has no TypeScript declaration.
// @ts-expect-error Import the preset source of truth on the server only.
import { SIDECAR_PRESETS } from "@/cli/presets.mjs";
import { HashLanding } from "@/components/HashLanding";
import { deploymentDefaultDailyLimitCents } from "@/lib/new-agent-spend-limit.server";

export const dynamic = "force-dynamic";

const ATTENTION_SCAN_DAYS = 30;
const ATTENTION_SCAN_LIMIT = 2_000;

/**
 * Declared key custody for every passport agent on the page.
 *
 * Fails to `{}` rather than to an error: nothing on this dashboard should go
 * down because an agent's self-report could not be read, and the view already
 * knows how to say "nothing declared" honestly. `last_seen_at` here is the
 * log-resolved value, so a claim left behind by later activity is detectable —
 * the fleet cell does not render that, but the view carries it either way.
 */
async function buildKeyCustodyViews(
  agents: { id: string; passport_pubkey: string | null; last_seen_at: string | null }[]
): Promise<Record<string, DeclaredKeyStorageView>> {
  const passportAgents = agents.filter((agent) => agent.passport_pubkey);
  if (!passportAgents.length) return {};
  let declarations: Awaited<ReturnType<typeof readDeclaredKeyStorageMany>> = {};
  try {
    declarations = await readDeclaredKeyStorageMany(
      redis(),
      passportAgents.map((agent) => agent.id)
    );
  } catch {
    // An unconfigured or unreachable Redis. Every agent then reads as
    // undeclared, which is true: this instance has not heard a claim.
  }
  return Object.fromEntries(
    passportAgents.map((agent) => [
      agent.id,
      toDeclaredKeyStorageView(declarations[agent.id] ?? null, agent.last_seen_at),
    ])
  );
}

/** Period usage for every agent with a periodic limit; empty on any failure. */
async function readPeriodUsageForFleet(
  agents: readonly { id: string; budget_period?: unknown }[]
): Promise<Record<string, PeriodUsageView>> {
  const limited = agents.flatMap((agent) =>
    agent.budget_period === "day" || agent.budget_period === "month"
      ? [{ id: agent.id, kind: agent.budget_period as PeriodKind }]
      : []
  );
  if (limited.length === 0) return {};
  try {
    return Object.fromEntries(await readPeriodUsageMany(limited));
  } catch {
    return {};
  }
}

export default async function ControlTowerPage() {
  const db = await userClient();
  const {
    data: { user },
  } = await db.auth.getUser();

  if (!user) {
    return (
      <main className="mx-auto mt-[12vh] max-w-md rounded-lg border border-border bg-card p-6">
        <h1 className="text-xl font-bold">PassControl</h1>
        <p className="text-muted-foreground">Sign in to access your Agent Control Tower.</p>
        <Link href="/login" className="mt-4 inline-block text-primary underline">Sign in</Link>
      </main>
    );
  }

  // MFA gate: a logged-in user with an enrolled factor must complete the TOTP
  // step-up (aal2) before the Control Tower. Non-MFA users pass straight through.
  if (await needsMfaStepUp(db)) redirect("/login/verify");

  const renderedAt = new Date();
  const attentionCutoff = new Date(renderedAt.getTime() - ATTENTION_SCAN_DAYS * 86_400_000).toISOString();
  const [
    { data: agents, error: agentsError },
    { data: logs, error: logsError },
    { data: adminAudit },
    kill,
    providerKeys,
    quota,
    { data: onboardingState },
    keyCustodyExpectation,
    refusalTestRead,
    killObserved,
    pendingApprovals,
  ] =
    await Promise.all([
    db.from("agents").select("*").order("created_at", { ascending: false }),
    db
      .from("agent_logs")
      .select("id, agent_id, user_id, created_at, passport_id, jti, auth_method, agent_access_key_id, credential_use_id, provider, model, input_tokens, output_tokens, cost_microcents, enforced_tokens, enforced_microcents, status, latency_ms, receipt, policy_shadow_would, call_kind, endpoint, client_kind, client_session, client_agent, client_parent")
      .gte("created_at", attentionCutoff)
      .order("created_at", { ascending: false })
      .limit(ATTENTION_SCAN_LIMIT),
    db
      .from("admin_audit")
      .select("id, created_at, action, target_type, target_id, metadata")
      .order("created_at", { ascending: false })
      .limit(100),
    readKillState(user.id),
    // The activation path needs the provider name so a tenant that stored an
    // Anthropic key does not receive an OpenAI-first agent form. This remains
    // one bounded metadata-only read; no Vault ids or credential values cross
    // into the dashboard. Joined into the same
    // Promise.all rather than awaited after it — the two serial round trips
    // that used to follow (api_keys, then getMfaStatus) were pure TTFB for
    // panels that now live on /dashboard/settings.
    // Bounded at 200 rather than a handful: the worker-connect form refuses a
    // provider with no stored key, so this list is read as EVIDENCE of absence,
    // and six rows of one provider must not hide a key for another.
    db
      .from("provider_credentials")
      .select("provider", { count: "exact" })
      .order("created_at", { ascending: false })
      .limit(200),
    Promise.resolve(null),
    db
      .from("onboarding_state")
      .select("dismissed_at, completed_at")
      .eq("user_id", user.id)
      .maybeSingle(),
    // Its own query, and its own read function: on an instance that has not
    // applied 0051 the column does not exist, and PostgREST fails the whole
    // request for an unknown column. Kept out of any shared select so the blast
    // radius of an unapplied migration is this one line of the fleet table.
    readKeyCustodyExpectation(db, user.id),
    // Its own query for the same reason as the line above: these two columns
    // arrive with 0072, and selecting them beside dismissed_at/completed_at
    // would make PostgREST fail THAT read on an unmigrated database — which
    // would re-open the guide for every operator who dismissed it.
    db
      .from("onboarding_state")
      .select("refusal_test_agent_id, refusal_test_started_at")
      .eq("user_id", user.id)
      .maybeSingle(),
    // For the kill-switch bar: the raw flags, null when unreadable. `kill`
    // above applies the enforcement posture and cannot say "could not read".
    observeKillState(user.id),
    // For the title only: how many "Ask me first" calls wait for an answer.
    // Null when the queue cannot be read, so the title says it could not check.
    listPendingApprovals(user.id).then((pending) => pending.length, () => null),
  ]);

  const agentList = agents ?? [];
  // ONE read, fanned out to seven consumers — so its failure has to travel with
  // it. `logs ?? []` used to hand every one of them an empty array that reads
  // exactly like a quiet workspace, while the operations appendix on this same
  // page correctly said the read was unavailable. The page gave both answers at
  // once and the confident one won: 0 refused calls, an empty departures board,
  // no recent spend, no call history, and no recent failures in the support
  // bundle — during the exact fault that makes audit evidence least reliable.
  //
  // A required `logsAvailable` prop on every consumer, not an optional one: a
  // default would let the next surface to read these rows re-introduce the same
  // claim by not thinking about it.
  //
  // Deliberately NOT a retry or a fallback query. An unreadable log is an
  // operational fact and the operator needs to see it, not a second attempt
  // that turns a database fault into a slower page.
  const logsAvailable = !logsError;
  const attentionLogRows = logs ?? [];
  // Resolved against the log scan for the FLEET TABLE only.
  //
  // `agents.last_seen_at` alone lags by up to a day (the nightly reconcile flush)
  // and was never written at all for a Direct Agent Key agent, so the table read
  // "never" beside an operator queue that named the exact minute — same fact,
  // two answers, one viewport. Both now go through `withLastSeenFromLogs`.
  //
  // Deliberately NOT applied to `agentList` wholesale: the support bundle below
  // reports the raw column, and a NULL there is diagnostic evidence that the
  // reconcile flush is not running. Filling it in for a screen is presentation;
  // filling it in inside a bundle an operator hands to support would hide the
  // very failure the bundle exists to surface.
  const fleetAgents = withLastSeenFromLogs(agentList, attentionLogRows, renderedAt);
  // ONE extra Redis round trip, and it cannot join the Promise.all above because
  // it needs the agent ids that query returns. One `mget` for the whole page
  // rather than a `get` per row — this file already counts its round trips, and
  // the fleet table is the surface people scan fastest.
  //
  // Passport agents only: a Direct Agent Key has no passport private key, so
  // asking where it keeps one would turn a question nobody asked into an
  // unanswered one. Those rows are told apart in the table by passport_pubkey.
  const [keyCustody, spendReconciliation, periodUsage] = await Promise.all([
    buildKeyCustodyViews(fleetAgents),
    // `serviceClient` uncalled on purpose: the builder constructs it inside its
    // own failure domain, so an absent service-role env reads as unavailable
    // instead of throwing this page away. See lib/spend-reconciliation.ts.
    buildSpendReconciliation(serviceClient, user.id, agentList),
    // K1: what each periodic limit has used this period, as the gateway counts
    // it. A presentation read like the rest of this block — a failure leaves the
    // map empty, which the table states as "usage unavailable", never as $0.
    readPeriodUsageForFleet(agentList),
  ]);
  const displayLogs = attentionLogRows.slice(0, 100);
  const attentionQueue = buildFleetAttention(agentList, attentionLogRows);
  // Deliberate refusals only — see lib/call-outcome.ts. `blocked_budget_state`
  // is PassControl failing to read its own counters, not a rule refusing a call.
  const blockedCalls = displayLogs.filter((l) => isDeliberateRefusal(callOutcome(l.status).category)).length;
  // Split for presentation only. The query above is unchanged and still fetches
  // every row — nothing is filtered out of the fetch, so the window does not
  // silently shrink, and the departures board below still receives all of it.
  // What changes is only what the headline counts call "agent activity".
  const {
    housekeeping: housekeepingLogs,
    inference: inferenceLogs,
    service: serviceLogs,
  } = partitionByClass(displayLogs);
  const callContext = {
    shadowRevisions: Object.fromEntries(
      agentList.map((agent) => [agent.id, shadowRevision(agent.policy_shadow ?? null)])
    ),
    // Current names, from the tenant-scoped agents read above. Resolved at
    // presentation: the log rows keep only the id, so a renamed agent's history
    // shows its current name, and a deleted agent's rows fall back to the id.
    agentNames: Object.fromEntries(agentList.map((agent) => [agent.id, String(agent.name ?? "")])),
  };
  // LLM provider keys only: a workspace holding just a GitHub token (0074) has
  // not stored a provider key, and must still be shown the first-key step.
  const storedLlmProviders = llmCredentialProviders(providerKeys.data ?? []);
  // A failed read is treated as "set up": showing a getting-started card
  // because a read failed is the more annoying wrong guess.
  const needsFirstKey = !providerKeys.error && storedLlmProviders.length === 0;
  // The guide's refusal test (0072). Completion persistence re-checks the full
  // ordered history inside complete_onboarding(); this only says which worker
  // the test is for and when it started.
  const refusalTest: RefusalTest | null | "unavailable" = refusalTestRead.error
    ? "unavailable"
    : refusalTestRead.data?.refusal_test_agent_id && refusalTestRead.data?.refusal_test_started_at
      ? {
          agentId: refusalTestRead.data.refusal_test_agent_id,
          startedAt: refusalTestRead.data.refusal_test_started_at,
        }
      : null;
  const firstStoredProvider = storedLlmProviders[0];
  // null = the read failed, which the connect form reports as "could not
  // confirm" rather than as "no key stored".
  const configuredProviders = providerKeys.error ? null : storedLlmProviders;
  // F1: what a new agent's daily limit starts at here, handed to every create form.
  const defaultDailyLimitCents = deploymentDefaultDailyLimitCents();
  // Services with a stored token (`svc:<service>` credentials), for the
  // service access "Connect an agent" offers pre-ticked.
  const storedServices = (providerKeys.data ?? [])
    .map((row: { provider?: unknown }) => (typeof row.provider === "string" ? row.provider : ""))
    .filter((provider) => provider.startsWith("svc:"))
    .map((provider) => provider.slice("svc:".length));
  const operationsSignals: CloudOperationsSignals = {
    providerCredentials: providerKeys.error
      ? "unavailable"
      : storedLlmProviders.length > 0
        ? "configured"
        : "missing",
    receiptSigning: await loadInstanceArtifactSigner() && instanceIssuer() ? "configured" : "missing",
    observability: isSentryConfigured() ? "configured" : "missing",
    agentRegistry: agentsError ? "unavailable" : "available",
    activityLog: logsError ? "unavailable" : "available",
  };
  const supportBundle = buildCloudSupportBundle({
    generatedAt: renderedAt.toISOString(),
    quota,
    signals: operationsSignals,
    controls: { workspaceKillArmed: kill.userKill, platformKillArmed: kill.platformKill },
    agents: agentList,
    logs: displayLogs,
  });

  // Home shows real alerts only. Housekeeping (no expiry, gone quiet) stays in
  // the agents table; listing it here contradicted the "All clear" headline.
  const urgentAttention = attentionQueue.filter((item) => attentionItemTone(item) !== "neutral");
  const attentionSummary = summariseFleetAttention(urgentAttention);
  const agentCount = countFleetAgents(agentList, renderedAt.getTime());
  const activeAgents = agentCount.active;
  const homeTitle = homeHeadline({
    stop: killObserved,
    pendingApprovals,
    attention: urgentAttention,
    agentsAvailable: !agentsError,
    logsAvailable,
  });
  const homeLead = homeStatusLine({
    stop: killObserved,
    pendingApprovals,
    urgentAgents: urgentAttention.length,
    activeAgents,
    totalAgents: agentCount.total,
    revokedAgents: agentCount.revoked,
    agentsAvailable: !agentsError,
    logsAvailable,
  });

  return (
    <DashboardShell
      userId={user.id}
      showBetaOperator={operatorEmails().has(user.email?.trim().toLowerCase() ?? "")}
      active="overview"
      title={homeTitle}
      description={<span className="pc-home-lead" data-home-lead>{homeLead}</span>}
      contentClassName="pc-home-content"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <DirectAgentConnect
            initialProvider={firstStoredProvider}
            configuredProviders={configuredProviders}
            storedServices={storedServices}
            defaultDailyLimitCents={defaultDailyLimitCents}
          />
          <PassportIssuanceModal
            userId={user.id}
            integrations={SIDECAR_PRESETS.map(String)}
            defaultDailyLimitCents={defaultDailyLimitCents}
          />
        </div>
      }
    >
        <HashLanding />
        <section id="overview" className="scroll-mt-28" aria-label="Safety controls">
        <GlobalKillSwitchBar
          initial={killObserved}
          failClosed={process.env.KILL_SWITCH_FAIL_CLOSED === "true"}
        />
        </section>

        {urgentAttention.length > 0 ? <FleetAttentionQueue items={urgentAttention} /> : null}

        <FirstCallActivation
          userId={user.id}
          providerConfigured={!needsFirstKey}
          refusalTest={refusalTest}
          initiallyHidden={onboardingStateHidden(onboardingState)}
          agents={agentList.map((agent) => ({
            id: agent.id,
            name: agent.name,
            status: agent.status,
            identityKind: agent.passport_pubkey ? "passport" as const : "direct_key" as const,
            scopes: Array.isArray(agent.allowed_scopes) ? agent.allowed_scopes : [],
          }))}
          initialLogs={displayLogs.map((row) => ({
            id: row.id,
            agent_id: row.agent_id,
            provider: row.provider,
            model: row.model,
            status: row.status,
            receipt: row.receipt,
            auth_method: row.auth_method,
            agent_access_key_id: row.agent_access_key_id,
            created_at: row.created_at,
          }))}
          integrations={SIDECAR_PRESETS.map(String)}
          defaultProvider={firstStoredProvider}
          configuredProviders={configuredProviders}
          storedServices={storedServices}
          logsAvailable={logsAvailable}
          defaultDailyLimitCents={defaultDailyLimitCents}
        />

        <FleetOverviewCards
          activeAgents={activeAgents}
          totalAgents={agentCount.total}
          revokedAgents={agentCount.revoked}
          spentMicrocents={agentList.reduce((s, a) => s + (a.spent_microcents ?? 0), 0)}
          blockedCalls={blockedCalls}
          recentCalls={inferenceLogs.length + serviceLogs.length}
          housekeepingCalls={housekeepingLogs.length}
          attention={attentionSummary}
          logsAvailable={logsAvailable}
          agentsAvailable={!agentsError}
        />

        <section id="fleet" className="pc-section scroll-mt-28">
          <SectionHeader
            title="Your agents"
            description="Find an agent, check its spend limits, or open its passport and access controls."
          />
          <div className="pc-section__body p-0!">
            <AgentFleetTable
              agents={fleetAgents}
              attentionQueue={attentionQueue}
              visaTtlSeconds={visaTtlSeconds()}
              keyCustody={keyCustody}
              keyCustodyExpectation={keyCustodyExpectation.expectation}
              logsAvailable={logsAvailable}
              agentsAvailable={!agentsError}
              periodUsage={periodUsage}
            />
          </div>
        </section>

        <Suspense fallback={null}><WeeklyRecapCard userId={user.id} at={renderedAt} /></Suspense>

        <details id="activity" className="pc-section pc-disclosure scroll-mt-28">
          <summary className="pc-disclosure__summary">
            <span className="pc-disclosure__text">
              <strong>Live calls</strong>
              <small>Newest governed calls first. A live 40-row window, not complete history.</small>
            </span>
            <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
          </summary>
          <div className="pc-section__body p-0!">
            <DeparturesBoard userId={user.id} initialRows={displayLogs} callContext={callContext} logsAvailable={logsAvailable} />
          </div>
        </details>

        <details id="spend" className="pc-section pc-disclosure scroll-mt-28">
          <summary className="pc-disclosure__summary">
            <span className="pc-disclosure__text">
              <strong>Spend</strong>
              <small>Recent spend and token use across up to 200 loaded calls.</small>
            </span>
            <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
          </summary>
          <div className="pc-section__body">
            <p className="pc-disclosure__note max-w-prose">
              The figure charged against each agent&apos;s cap comes from its own counter. Calls to a custom endpoint, which PassControl cannot price, add nothing to it.
            </p>
            <SpendReconciliation value={spendReconciliation} />
            <SpendChart userId={user.id} initialLogs={displayLogs} logsAvailable={logsAvailable} />
          </div>
        </details>

        <details className="pc-section pc-disclosure scroll-mt-28">
          <summary className="pc-disclosure__summary">
            <span className="pc-disclosure__text">
              <strong>Activity history</strong>
              <small>Latest 100 call rows and operator actions. Filters apply only to loaded rows.</small>
            </span>
            <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
          </summary>
          <div className="pc-section__body">
            <ActivityWorkspace logs={displayLogs} adminRows={adminAudit ?? []} callContext={callContext} logsAvailable={logsAvailable} />
          </div>
        </details>

        <OperationsPanel quota={quota} signals={operationsSignals} supportBundle={supportBundle} />
    </DashboardShell>
  );
}
