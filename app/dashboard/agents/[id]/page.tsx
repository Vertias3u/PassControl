import { readPassportSecretExposure } from "@/lib/state/redis";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AgentPassport } from "@/components/AgentPassport";
import { needsMfaStepUp } from "@/lib/mfa";
import { userClient } from "@/lib/supabase/server";
import { requireAgentPassport } from "./passport-data";
import type { AgentPolicyView } from "@/lib/scope";
import { visaTtlSeconds } from "@/lib/auth/visa";
import { DecisionTracePanel } from "./DecisionTracePanel";
import { PolicyShadowPanel } from "@/components/PolicyShadowPanel";
import { SenderProofPanel } from "@/components/SenderProofPanel";
import { KeyImportOnramp } from "@/components/KeyImportOnramp";
import { parsePassportId } from "@/lib/crypto/registry";
import { PassportLifecycle, type BoardingPassRow } from "@/components/PassportLifecycle";
import { BreakGlassPanel } from "@/components/BreakGlassPanel";
import { ChevronDown } from "lucide-react";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { DirectAgentKeyPanel } from "@/components/DirectAgentKeyPanel";
import { AgentSetupPanel } from "@/components/AgentSetupPanel";
import { AgentRevokeControl } from "@/components/AgentRevokeControl";
import { AgentBudgetEdit } from "@/components/AgentBudgetEdit";
import { readBudgetEditorAgent } from "./budget-editor-data";
import { AgentOperatingHeader } from "@/components/AgentOperatingHeader";
import { serviceClient } from "@/lib/supabase";
import { SectionHeader } from "@/components/dashboard/SectionHeader";
import { operatorEmails } from "@/lib/operator-allowlist";
import { redis } from "@/lib/state/redis";
import { readPassportSourceSignals } from "@/lib/passport-source-observation";
import { KeyStoragePanel } from "@/components/KeyStoragePanel";
import {
  readDeclaredKeyStorage,
  toDeclaredKeyStorageView,
} from "@/lib/passport-key-storage";
import { readKeyCustodyExpectation } from "@/lib/key-custody-expectation";
import { AgentServiceAccess } from "@/components/AgentServiceAccess";
import { ServiceLogo } from "@/components/ServiceLogo";
import { readAgentServiceAccess } from "./service-access-data";
import { AgentSectionNav, type AgentNavGroup } from "@/components/dashboard/AgentSectionNav";
import { WorkersPanel } from "@/components/WorkersPanel";
import { readAgentDelegations } from "./workers-data";
import { SERVICE_CATALOG, ruleShapeFor } from "@/lib/services/catalog";
import { DISPLAYED_SERVICES, SERVICE_DISPLAY } from "@/lib/services/display";
import { HashLanding } from "@/components/HashLanding";
import { ReportedCallsPanel, ToolDecisionsPanel } from "@/components/ReportedCallsPanel";
import { readReportedCalls, readToolDecisions } from "./reported-data";
import { InjectionFindingsPanel } from "@/components/InjectionFindingsPanel";
import { readInjectionFindings, readInjectionTaintView } from "./injection-data";
import { AgentToolRules } from "@/components/AgentToolRules";
import { readToolRules } from "@/lib/tool-rules";
import { AgentPauseControl } from "@/components/AgentPauseControl";
import { pauseReached } from "@/lib/budget-pause";
import { readAgentPauseState } from "./pause-data";
import { StandingThingsSection } from "@/components/StandingThingsSection";

export const dynamic = "force-dynamic";

// Neutral on purpose: a Direct Agent Key agent has no passport, and naming the
// tab after one mislabels the identity (CLAUDE.md trust boundary 1).
export const metadata: Metadata = {
  title: "Agent",
  robots: { index: false, follow: false },
};

async function loadPassportSourceSignals(agentId: string) {
  try {
    return await readPassportSourceSignals(redis(), agentId);
  } catch {
    return [];
  }
}

async function loadDeclaredKeyStorage(agentId: string) {
  try {
    return await readDeclaredKeyStorage(redis(), agentId);
  } catch {
    return null;
  }
}

/**
 * The freshest evidence this page has that the agent authenticated, used only
 * to say whether a custody claim has been left behind by later activity. The
 * log-derived time leads because `agents.last_seen_at` lags the reconcile flush
 * by up to a day — which can only under-report staleness, the safe direction.
 */
function latestActivityAt(
  lastEntryAt: string | null,
  recordedAt: string | null | undefined
): string | null {
  const times = [lastEntryAt, recordedAt ?? null]
    .filter((value): value is string => Boolean(value))
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

function AgentPolicySummary({ policy }: { policy: AgentPolicyView }) {
  return (
    <section className="rounded-xl border border-border bg-card p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="m-0 text-lg font-semibold text-foreground">Policy rules</h2>
        </div>
        <span className="rounded-full border border-border bg-secondary px-2.5 py-1 text-xs font-semibold text-muted-foreground">
          Read-only
        </span>
      </div>

      {!policy.valid ? (
        <p className="mt-4 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          This policy is malformed. The gateway fails closed and blocks calls until it is corrected.
        </p>
      ) : !policy.configured ? (
        <p className="mt-4 text-sm text-muted-foreground">
          No extra policy rules. Visa scope, endpoint controls, and budgets still apply.
        </p>
      ) : (
        <dl className="mt-4 grid gap-4 text-sm">
          <div>
            <dt className="font-semibold text-foreground">Denied models</dt>
            <dd className="mt-1 text-muted-foreground">
              {policy.deny.length ? (
                <ul className="m-0 grid list-none gap-1 p-0">
                  {policy.deny.map((rule, index) => (
                    <li key={`${rule.provider}-${index}`}>
                      {rule.provider}: {rule.models.join(", ") || "No model patterns"}
                    </li>
                  ))}
                </ul>
              ) : (
                "None"
              )}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-foreground">Allowed windows</dt>
            <dd className="mt-1 text-muted-foreground">
              {policy.windows.length ? (
                <ul className="m-0 grid list-none gap-1 p-0">
                  {policy.windows.map((window, index) => (
                    <li key={`${window.start}-${window.end}-${index}`}>
                      {window.days.join(", ")} · {window.start}–{window.end} {window.tz}
                    </li>
                  ))}
                </ul>
              ) : (
                "Any time"
              )}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-foreground">Hourly request cap</dt>
            <dd className="mt-1 text-muted-foreground">
              {policy.maxRequestsPerHour === null
                ? "No additional cap"
                : `${policy.maxRequestsPerHour.toLocaleString()} requests per agent`}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-foreground">Output ceiling</dt>
            <dd className="mt-1 text-muted-foreground" data-policy-summary="max_output_tokens">
              {policy.maxOutputTokens === null
                ? "No ceiling"
                : `${policy.maxOutputTokens.toLocaleString()} tokens per request — requests must state a limit at or under it`}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-foreground">Sub-agent models</dt>
            <dd className="mt-1 text-muted-foreground" data-policy-summary="subagent_models">
              {policy.subagentModels === null
                ? "Not restricted"
                : policy.subagentModels.length === 0
                  ? "None: a declared sub-agent may call no model"
                  : policy.subagentModels.map((e) => `${e.provider}: ${e.models.join(", ")}`).join(" · ")}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-foreground">Keys in requests</dt>
            <dd className="mt-1 text-muted-foreground" data-policy-summary="secret_guard">
              {policy.secretGuard === "block"
                ? "Refused"
                : policy.secretGuard === "redact"
                  ? "Replaced with a placeholder"
                  : "Not checked"}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-foreground">Injection guard</dt>
            <dd className="mt-1 text-muted-foreground" data-policy-summary="injection_guard">
              {policy.injectionGuard === "hold"
                ? "Risky actions held after a strong finding or an incomplete check"
                : policy.injectionGuard === "monitor"
                  ? "Recorded, never refused"
                  : "Not checked"}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}

export default async function AgentPassportPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const db = await userClient();
  const {
    data: { user },
  } = await db.auth.getUser();

  if (!user) redirect("/login");
  if (await needsMfaStepUp(db)) redirect("/login/verify");

  const passport = await requireAgentPassport(db, user.id, id);
  // Supplementary observation only: ownership has already been established,
  // and an unavailable Redis signal must never take down the agent page.
  const sourceSignals = passport.agent.passportId
    ? await loadPassportSourceSignals(passport.agent.id)
    : [];
  let boardingPasses: BoardingPassRow[] | null = [];
  if (parsePassportId(passport.agent.passportId)?.alg === "SLH-DSA-SHA2-128s") {
    const { data, error } = await db.from("agent_passes")
      .select("pid,created_at,exp,pass_revocations(revoked_at)")
      .eq("user_id", user.id).eq("agent_id", id)
      .order("created_at", { ascending: false }).order("pid").limit(50);
    boardingPasses = error ? null : (data ?? []).map(({ pass_revocations, ...pass }) => ({
      ...pass, revoked_at: (Array.isArray(pass_revocations) ? pass_revocations[0] : pass_revocations)?.revoked_at ?? null,
    }));
  }

  // Passport agents only. A Direct Agent Key is a bearer credential with no
  // private key to keep anywhere, so a custody panel on one is a category error.
  const declaredKeyStorage = passport.agent.passportId
    ? await loadDeclaredKeyStorage(passport.agent.id)
    : null;
  // The same line the fleet table marks this agent against. Read on both pages
  // rather than passed down, but through the one function, so the two surfaces
  // cannot end up giving one fact two answers.
  const keyCustodyExpectation = passport.agent.passportId
    ? await readKeyCustodyExpectation(db, user.id)
    : null;
  const budgetEditorAgent = await readBudgetEditorAgent(db, user.id, id);
  const passportWithSourceSignals = { ...passport, sourceSignals };
  // Where "Ask me first" questions also go, for what the access editor says.
  // RLS scopes the read; a database without 0078 errors, which reads as unknown.
  const alertRead = await db.from("workspace_alerts").select("destination").maybeSingle();
  const alertKind = (alertRead.data as { destination?: unknown } | null)?.destination;
  const alertDestination = alertRead.error
    ? undefined
    : alertKind === "telegram" || alertKind === "slack" || alertKind === "discord"
      ? alertKind
      : null;
  // Every catalog service, in catalog order (lib/services/display.ts).
  const serviceAccess = await Promise.all(
    DISPLAYED_SERVICES.map(async (service) => ({
      service,
      label: SERVICE_CATALOG[service].label,
      display: SERVICE_DISPLAY[service],
      access: await readAgentServiceAccess(db, user.id, passport.agent.id, service),
    }))
  );
  // C1 detection: the gateway proved this agent's private passport key was sent
  // to it as an API key. Shown only while it names the CURRENT key, so rotating
  // the passport clears it. Best-effort, like the source signals above.
  const secretExposure = passport.agent.passportId ? await readPassportSecretExposure(passport.agent.id) : null;
  const passportSecretExposedAt =
    secretExposure && secretExposure.passportId === passport.agent.passportId ? secretExposure.at : null;
  // The exported card carries real colour values, so the accent has to reach it as
  // data — it cannot read var(--pc-brand) through an image serialisation.
  const firstVisa = passport.visas[0];
  // Bet D: only a passport can delegate, so a Direct-Key-only agent has no workers.
  const delegations = passport.agent.passportId ? await readAgentDelegations(user.id, passport.agent.id) : null;
  // Subscription mode (0084): calls Claude Code reported, read through RLS.
  const [reported, toolDecisions, toolRules, pauseState, injectionFindings] = await Promise.all([
    readReportedCalls(db, passport.agent.id),
    readToolDecisions(db, passport.agent.id),
    // Subscription mode, Phase 2 (0085): read through RLS like the rest of the page.
    readToolRules(db, passport.agent.id, user.id),
    readAgentPauseState(db, user.id, passport.agent.id),
    // The injection guard's records (0089), through RLS too.
    readInjectionFindings(db, passport.agent.id),
  ]);
  const hasReported = reported.state === "ok" && reported.rows.length > 0;
  const injectionGuardOn = passport.policy.injectionGuard !== null;
  // Hold mode only: the agent was found through the signed-in user's session above.
  const injectionHold =
    passport.policy.injectionGuard === "hold"
      ? { agentId: passport.agent.id, taint: await readInjectionTaintView(passport.agent.id, Date.now()) }
      : undefined;
  const hasInjectionSection =
    injectionGuardOn || (injectionFindings.state === "ok" && injectionFindings.rows.length > 0);
  const hasToolDecisions = toolDecisions.state === "ok" && toolDecisions.rows.length > 0;

  const activeDirectKeys = passport.directKeys.filter(
    (key) => !key.revokedAt && !(key.expiresAt && Date.parse(key.expiresAt) <= Date.now())
  ).length;
  const latestAuthAt = latestActivityAt(
    passport.agent.lastEntryAt,
    passport.lastRecordedAuthentication?.recordedAt
  );
  const hasAnyAccess =
    passport.visas.length > 0 ||
    serviceAccess.some(({ access }) => access.state === "ok" && access.allow.length > 0);
  // Show setup panels in full only while setup is still incomplete based on
  // facts already loaded for this agent; otherwise fold them into a disclosure.
  const setupIncomplete =
    passport.agent.status !== "revoked" &&
    (!latestAuthAt || (!passport.agent.passportId && activeDirectKeys === 0) || !hasAnyAccess);

  const setupPanels = (
    <>
      {/* With the key's own lifecycle, not with policy: this is a fact about
          where the private half lives, and — unlike everything around it —
          one this server can only ever repeat, never check. */}
      {passport.agent.passportId ? (
        <KeyStoragePanel
          expectation={keyCustodyExpectation?.expectation ?? null}
          view={toDeclaredKeyStorageView(declaredKeyStorage, latestAuthAt)}
        />
      ) : null}
      {passport.agent.passportId || passport.directKeys.length > 0 ? (
        <AgentSetupPanel
          passportId={passport.agent.passportId}
          agentId={passport.agent.id}
          agentName={passport.agent.name}
          status={passport.agent.status}
          scopes={passport.visas}
          keys={passport.directKeys}
        />
      ) : null}
      <DirectAgentKeyPanel
        agentId={passport.agent.id}
        agentName={passport.agent.name}
        status={passport.agent.status}
        keys={passport.directKeys}
      />
    </>
  );

  // The section nav's three 2.0 verb groups: Hold, Watch, Prove.
  // Every section id is unchanged so refusal messages, the fleet table, and
  // the services page deep-link cleanly.
  const navGroups: AgentNavGroup[] = [
    {
      id: "hold",
      label: "Hold",
      links: [
        { href: "#agent-operate", label: "Status" },
        { href: "#agent-access", label: "Scopes" },
        { href: "#agent-policy", label: "Policy" },
        { href: "#agent-tool-rules", label: "Tool rules", ariaLabel: "Claude Code tool rules" },
        ...serviceAccess.map(({ label, display }) => ({
          href: `#${display.sectionId}` as const,
          label,
          ariaLabel: `${label} access`,
        })),
        { href: "#agent-policy-lab", label: "Policy lab", ariaLabel: "Policy lab" },
        { href: "#agent-emergency", label: "Break glass", ariaLabel: "Temporary access (break glass)" },
        ...(passport.agent.passportId || passport.directKeys.length > 0 ? [{ href: "#agent-setup" as const, label: "Setup" }] : []),
      ],
    },
    {
      id: "watch",
      label: "Watch",
      links: [
        { href: "#agent-activity", label: "Activity" },
        ...(hasReported ? [{ href: "#agent-reported" as const, label: "Reported", ariaLabel: "Calls reported by Claude Code" }] : []),
        ...(hasToolDecisions
          ? [{ href: "#agent-tool-decisions" as const, label: "Tool log", ariaLabel: "What the tool rules decided" }]
          : []),
        ...(passport.agent.passportId ? [{ href: "#agent-workers" as const, label: "Workers", ariaLabel: "Delegated workers" }] : []),
        ...(hasInjectionSection
          ? [{ href: "#agent-injection" as const, label: "Injection", ariaLabel: "Possible injection tells in tool output" }]
          : []),
        { href: "#agent-trace", label: "Trace", ariaLabel: "Decision trace" },
      ],
    },
    {
      id: "prove",
      label: "Prove",
      links: [
        { href: "#agent-overview", label: "Passport" },
        { href: "#agent-identity", label: "Identity" },
        { href: "#agent-sender-proof", label: "Sender proof" },
      ],
    },
  ];

  return (
    <DashboardShell
      userId={user.id}
      showBetaOperator={operatorEmails().has(user.email?.trim().toLowerCase() ?? "")}
      active="fleet"
      eyebrow=""
      title={passport.agent.name || "Unnamed agent"}
      actions={
        <Link href="/dashboard#fleet" className="pc-back-link">
          ← Back to fleet
        </Link>
      }
      contentClassName="pc-agent-content"
    >
        <HashLanding />

        {/* First screen: one calm header block answering "is this agent OK, and what can I change?" */}
        <AgentOperatingHeader
          serviceAccess={serviceAccess.map(({ label, access }) => ({
            label,
            rules: access.state === "ok" ? access.allow.length : 0,
          }))}
          agentId={passport.agent.id}
          agentName={passport.agent.name}
          status={passport.agent.status}
          hasPassport={Boolean(passport.agent.passportId)}
          passportId={passport.agent.passportId}
          breakGlassActive={Boolean(passport.breakGlass)}
          activeDirectKeys={activeDirectKeys}
          scopes={passport.visas}
          budgetEdit={budgetEditorAgent ? <AgentBudgetEdit agent={budgetEditorAgent} /> : <span className="text-xs text-muted-foreground">Budget editor unavailable</span>}
          budgets={passport.budgets}
          visaTtlSeconds={visaTtlSeconds()}
          passportSecretExposedAt={passportSecretExposedAt}
        />

        {/* Three real tabs (Hold / Watch / Prove) with one sub-row (components/dashboard/AgentSectionNav).
            Every section id is unchanged and all panels stay mounted in the DOM so refusal messages,
            the fleet table and the services page deep-link cleanly. */}
        <AgentSectionNav
          groups={navGroups}
          panels={{
            hold: (
        <section className="pc-agent-group" aria-labelledby="agent-group-hold">
          <header className="pc-agent-group__header">
            <h2 id="agent-group-hold" className="pc-agent-group__title">Hold</h2>
            <p className="pc-agent-group__subtitle">
              Limits, scopes, tool rules, stop controls, and setup.
            </p>
          </header>
          <div className="pc-agent-group__rows">
            {pauseState ? (
              <AgentPauseControl
                agentId={passport.agent.id}
                percent={pauseState.percent}
                reached={pauseState.line ? pauseReached(pauseState.line) : null}
                liftedUntil={pauseState.liftedUntil}
                liftUnknown={pauseState.liftUnknown}
                switchTo={pauseState.switchTo}
              />
            ) : null}
            <AgentPassport
              userId={user.id}
              part="hold"
              passport={passportWithSourceSignals}
              services={serviceAccess
                .filter(({ access }) => access.state === "ok" && access.allow.length > 0)
                .map(({ label }) => label)}
              visaTtlSeconds={visaTtlSeconds()}
            />
            <div id="agent-policy" className="scroll-mt-40">
              <AgentPolicySummary policy={passport.policy} />
            </div>
            {/* Not part of the policy either: what the sidecar lets Claude Code's tools do
                on a Pro/Max login, where the gateway never sees them (0085). */}
            <section id="agent-tool-rules" className="pc-section scroll-mt-40">
              <SectionHeader
                title="Claude Code tool rules"
                description="Which tools this agent may run on your machine when Claude Code is signed in with a Claude Pro or Max plan."
              />
              <div className="pc-section__body">
                <AgentToolRules agentId={passport.agent.id} read={toolRules} alertDestination={alertDestination} />
              </div>
            </section>
            {/* Beside the live policy, but not part of it: these rules ARE the scope
                of a service call, and nothing in the policy above applies to one.
                Services with no rules fold into a disclosure so Hold stays compact;
                deep links (#agent-services-*) open them automatically. */}
            {serviceAccess.map(({ service, label, display, access }) => {
              const serviceBody = (
                <div className="pc-section__body">
                  <AgentServiceAccess
                    agentId={passport.agent.id}
                    service={service}
                    serviceLabel={label}
                    ruleShape={ruleShapeFor(service)}
                    initialAllow={access.state === "ok" ? access.allow : []}
                    initialCap={access.state === "ok" ? access.maxRequestsPerHour : null}
                    state={access.state}
                    tokenStored={access.state === "unavailable" ? null : access.tokenStored}
                    alertDestination={alertDestination}
                  />
                </div>
              );
              const folded = access.state === "ok" && access.allow.length === 0;
              if (folded) {
                const tokenMissing = access.tokenStored === false;
                return (
                  <details key={service} id={display.sectionId} className="pc-section pc-disclosure scroll-mt-40">
                    <summary className="pc-disclosure__summary">
                      <span className="pc-disclosure__text">
                        <strong className="pc-disclosure__title-row">
                          <ServiceLogo service={service} />
                          <span>{label} access</span>
                        </strong>
                        <small>{tokenMissing ? "No token stored · Set up" : `No rules configured · ${display.accessDescription}`}</small>
                      </span>
                      <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                    </summary>
                    {serviceBody}
                  </details>
                );
              }
              return (
                <section key={service} id={display.sectionId} className="pc-section scroll-mt-40">
                  <SectionHeader
                    title={`${label} access`}
                    icon={<ServiceLogo service={service} />}
                    description={display.accessDescription}
                  />
                  {serviceBody}
                </section>
              );
            })}
            {/* Idea 14: what this agent created that outlives the call and its stop cascade controls. */}
            <StandingThingsSection
              db={db}
              userId={user.id}
              agentId={passport.agent.id}
              agentName={passport.agent.name || "This agent"}
              agentActive={passport.agent.status === "active"}
            />
            <details id="agent-advanced" className="pc-section pc-disclosure scroll-mt-40">
              <summary className="pc-disclosure__summary">
                <span className="pc-disclosure__text">
                  <strong>Advanced</strong>
                  <small>Shadow policy lab, temporary break-glass access, and provider failover.</small>
                </span>
                <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
              </summary>
              <div className="pc-section__body pc-agent-group__rows">
                <div id="agent-policy-lab" className="scroll-mt-40">
                  <PolicyShadowPanel
                    agentId={passport.agent.id}
                    shadow={passport.shadow}
                    liveConfigured={passport.policy.configured}
                    liveReadable={passport.policy.valid}
                    livePolicy={passport.policyDocument}
                  />
                </div>
                <div id="agent-emergency" className="scroll-mt-40">
                  <BreakGlassPanel
                    agentId={passport.agent.id}
                    status={passport.agent.status}
                    grant={passport.breakGlass}
                    visaTtlSeconds={visaTtlSeconds()}
                  />
                </div>
                <div id="agent-failover" className="scroll-mt-40">
                  <AgentPassport
                    userId={user.id}
                    part="failover"
                    passport={passportWithSourceSignals}
                    visaTtlSeconds={visaTtlSeconds()}
                  />
                </div>
              </div>
            </details>
            {setupIncomplete ? (
              setupPanels
            ) : (
              <details className="pc-section pc-disclosure scroll-mt-40">
                <summary className="pc-disclosure__summary">
                  <span className="pc-disclosure__text">
                    <strong>Setup and keys</strong>
                    <small>Connection snippets, installation keys, and declared passport key custody.</small>
                  </span>
                  <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                </summary>
                <div className="pc-section__body pc-agent-group__rows">
                  {setupPanels}
                </div>
              </details>
            )}
            <div id="agent-revoke" className="pc-agent-revoke-row scroll-mt-40">
              <AgentRevokeControl agentId={passport.agent.id} status={passport.agent.status} />
            </div>
          </div>
        </section>
            ),
            watch: (
        <section className="pc-agent-group" aria-labelledby="agent-group-watch">
          <header className="pc-agent-group__header">
            <h2 id="agent-group-watch" className="pc-agent-group__title">Watch</h2>
            <p className="pc-agent-group__subtitle">
              Live activity, coding sessions, reported calls, findings, and decision trace.
            </p>
          </header>
          <div className="pc-agent-group__rows">
            <AgentPassport
              userId={user.id}
              part="watch"
              passport={passportWithSourceSignals}
              visaTtlSeconds={visaTtlSeconds()}
            />
            {/* What Claude Code reported from a Pro/Max login: beside the record, never
                part of it (no receipt, not proxied, cost API-equivalent). */}
            <ReportedCallsPanel read={reported} />
            <ToolDecisionsPanel read={toolDecisions} />
            {passport.agent.passportId ? (
              <div id="agent-workers" className="scroll-mt-40">
                <WorkersPanel agentId={passport.agent.id} delegations={delegations} />
              </div>
            ) : null}
            <InjectionFindingsPanel read={injectionFindings} enabled={injectionGuardOn} hold={injectionHold} />
            <div id="agent-trace" className="scroll-mt-40">
              <DecisionTracePanel
                agentId={passport.agent.id}
                initialProvider={firstVisa?.provider}
                initialModel={firstVisa?.models[0]}
              />
            </div>
          </div>
        </section>
            ),
            prove: (
        <section className="pc-agent-group" aria-labelledby="agent-group-prove">
          <header className="pc-agent-group__header">
            <h2 id="agent-group-prove" className="pc-agent-group__title">Prove</h2>
            <p className="pc-agent-group__subtitle">
              Passport identity, sender proof, receipts and records, and public listing.
            </p>
          </header>
          <div className="pc-agent-group__rows">
            <section id="agent-overview" className="scroll-mt-40">
              <div id="agent-identity" className="pc-agent-group__rows scroll-mt-40">
                <AgentPassport
                  userId={user.id}
                  part="identity"
                  passport={passportWithSourceSignals}
                  visaTtlSeconds={visaTtlSeconds()}
                />
              </div>
            </section>
            {/* Directly under the passport itself: expiry and rotation are facts
                about this key, not about what it is allowed to reach. */}
            {passport.agent.passportId ? (
              <div id="agent-lifecycle" className="scroll-mt-40">
                <PassportLifecycle
                  userId={user.id}
                  agentId={passport.agent.id}
                  status={passport.agent.status}
                  expiresAt={passport.agent.expiresAt}
                  previousPassportId={passport.agent.previousPassportId}
                  previousValidUntil={passport.agent.previousValidUntil}
                  currentPassportId={passport.agent.passportId}
                  passes={boardingPasses}
                  visaTtlSeconds={visaTtlSeconds()}
                />
                <KeyImportOnramp passportId={passport.agent.passportId} />
              </div>
            ) : null}
            <div id="agent-sender-proof" className="scroll-mt-40">
              <SenderProofPanel
                agentId={passport.agent.id}
                mode={passport.agent.senderConstraintMode}
                summary={passport.senderProof}
                hasPassport={Boolean(passport.agent.passportId)}
              />
            </div>
            <AgentPassport
              userId={user.id}
              part="records"
              passport={passportWithSourceSignals}
              visaTtlSeconds={visaTtlSeconds()}
            />
          </div>
        </section>
            ),
          }}
        />
    </DashboardShell>
  );
}
