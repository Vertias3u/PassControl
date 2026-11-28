// Settings — one page that answers "how is my workspace set up?"
//
// Four groups, read top to bottom: Your account, Keys and services, Alerts, and
// a single closed Advanced fold. Every section leads with its current state (a
// one-line empty row with one action, or a summary list with Change), keeping
// every existing section id in the DOM for deep links from the rest of the app.
import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { userClient } from "@/lib/supabase/server";
import { needsMfaStepUp } from "@/lib/mfa";
import { getMfaStatus } from "@/app/dashboard/mfa-actions";
import { MfaManager } from "@/components/MfaManager";
import { ProviderKeysManager } from "@/components/ProviderKeysManager";
import { LocalModelsSetup } from "@/components/LocalModelsSetup";
import { endpointPolicy } from "@/lib/providers/endpoint";
import { OLLAMA_ENDPOINT } from "@/lib/providers/local-server";
import { ServiceTokensManager } from "@/components/ServiceTokensManager";
import { SERVICE_CATALOG, isServiceProviderId } from "@/lib/services/catalog";
import { DISPLAYED_SERVICES, SERVICE_DISPLAY } from "@/lib/services/display";
import { toCredentialListItem } from "@/lib/provider-credential-list";
import { ApiKeysManager } from "@/components/ApiKeysManager";
import { AccountLifecycle } from "@/components/AccountLifecycle";
import { RecoveryPanel } from "@/components/RecoveryPanel";
import { serviceClient } from "@/lib/supabase";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { SectionHeader } from "@/components/dashboard/SectionHeader";
import { HashLanding } from "@/components/HashLanding";
import { ChevronDown } from "lucide-react";
import { operatorEmails } from "@/lib/operator-allowlist";
import { KeyCustodyExpectation } from "@/components/KeyCustodyExpectation";
import { WorkspaceAlerts } from "@/components/WorkspaceAlerts";
import { readKeyCustodyExpectation } from "@/lib/key-custody-expectation";
import { MotionPreference } from "@/components/dashboard/MotionPreference";
import { motionTurnedOff } from "@/lib/motion-preference";

export const dynamic = "force-dynamic";

export const metadata = { title: "Settings" };

const SETTINGS_DESCRIPTION = "How your workspace is set up: account, keys and services, and alerts.";

const ADVANCED_SUBTITLE = "Animations, data export, and account deletion.";

const ALERT_DESTINATION_LABEL: Record<string, string> = {
  slack: "Slack",
  discord: "Discord",
  telegram: "Telegram",
};

const ALERT_EVENT_LABEL: Record<string, string> = {
  refused: "Refused calls",
  budget: "Out of budget",
  security: "Security changes",
};


// The animations switch is a self-host setting (owner, 2026-10-06): Cloud's
// copy renders nothing, and Core's renders the section inside Advanced.
// Statement-level on purpose: a public-only block inside JSX would be read as text.
async function motionSection() {
  const off = await motionTurnedOff();
  return (
    <section id="motion" className="pc-section scroll-mt-28">
      <SectionHeader title="Animations" />
      <div className="pc-section__body">
        <MotionPreference initialOff={off} />
        <HowItWorks>
          <p>Turn the dashboard&rsquo;s motion off if you would rather it stood still. Nothing else changes.</p>
        </HowItWorks>
      </div>
    </section>
  );
}

function HowItWorks({ children }: { children: ReactNode }) {
  return (
    <details className="pc-disclosure pc-disclosure--inline pc-disclosure--help pc-settings-help" data-settings-help="">
      <summary className="pc-disclosure__summary">
        <span className="pc-disclosure__text">
          <strong>How it works</strong>
        </span>
        <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
      </summary>
      <div className="pc-section__body pc-settings-help__body">
        {children}
      </div>
    </details>
  );
}

function credentialNickname(credential: { label: string | null; created_at: string }): string {
  const label = credential.label?.trim();
  if (label) return label;
  return `Unnamed · added ${new Date(credential.created_at).toISOString().slice(0, 10)}`;
}

export default async function SettingsPage() {
  const db = await userClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) redirect("/login");
  // Same step-up gate as the Control Tower — this page holds the provider keys.
  if (await needsMfaStepUp(db)) redirect("/login/verify");

  // Metadata only; key_hash is never selected.
  const [
    { data: apiKeys },
    mfaStatus,
    providerCredentials,
    { data: lastExport },
    keyCustodyExpectation,
    alertSettings,
  ] = await Promise.all([
    db
      .from("api_keys")
      .select("id, name, key_prefix, scope, last_used_at, revoked_at, created_at")
      .order("created_at", { ascending: false }),
    getMfaStatus(),
    // Metadata only, and that is structural rather than careful: the secret is
    // in Vault and has no column here to select. `is_active` arrives with
    // migration 0027, so this is read tolerantly — a settings page that 500s
    // because a migration has not been applied yet is a worse failure than a
    // list that is briefly missing, and the add form must keep working either way.
    db
      .from("provider_credentials")
      .select("id, provider, label, created_at, is_active, endpoint_base_url")
      .order("created_at", { ascending: false }),
    // When this workspace last had a configuration export taken, from either
    // surface. The plain user client is enough: admin_audit's select policy is
    // `user_id = (select auth.uid())` (0003), so RLS scopes this for us and
    // there is nothing here the operator may not read about themselves.
    db
      .from("admin_audit")
      .select("created_at")
      .eq("action", "workspace.export")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    // Its own query and its own tolerant reader: migration 0051 is the owner's
    // to apply, so a build carrying this code will run against a database
    // without the column. Kept out of readProfile's select list on purpose —
    // PostgREST fails the whole request for an unknown column, which would take
    // the profile panels down alongside this one.
    readKeyCustodyExpectation(db, user.id),
    // RLS scopes this to the operator's own row (0078). Only the service and
    // the hint: the webhook URL is in Vault and has no column here to select.
    // A missing table (0078 not applied) is shown as such, not as an error page.
    db.from("workspace_alerts").select("destination, hint, events").maybeSingle(),
  ]);

  const alertsState: "ready" | "unmigrated" | "unavailable" = !alertSettings.error
    ? "ready"
    : ["42P01", "PGRST205"].includes(String(alertSettings.error.code))
      ? "unmigrated"
      : "unavailable";
  const alertDestination = alertSettings.data
    ? {
        kind: String(alertSettings.data.destination),
        hint: String(alertSettings.data.hint),
        events: Array.isArray(alertSettings.data.events) ? alertSettings.data.events.map(String) : [],
      }
    : null;

  const allApiKeys = apiKeys ?? [];
  const activeApiKeyList = allApiKeys.filter((key) => !key.revoked_at);
  const activeApiKeys = activeApiKeyList.length;

  // An error here means 0027 has not been applied (no `is_active` column). The
  // panel says so and still lets a key be stored, rather than taking the page down.
  const allCredentials = (providerCredentials.data ?? []).map(toCredentialListItem);
  // Service tokens (`svc:github`, 0074) are listed under Services, never among
  // the LLM provider keys, and never counted as one.
  const credentialList = allCredentials.filter((c) => !isServiceProviderId(c.provider));
  const credentialListUnavailable = Boolean(providerCredentials.error);
  // Never infer "no credentials" from a failed read. One extra head query, only
  // on the degraded path.
  const providerCount = credentialListUnavailable
    ? (
        await db
          .from("provider_credentials")
          .select("id", { count: "exact", head: true })
          .not("provider", "like", "svc:%")
      ).count ?? 0
    : credentialList.length;

  // Group stored LLM credentials by provider for the summary list.
  const providerSummary = Array.from(
    credentialList.reduce((map, cred) => {
      const existing = map.get(cred.provider) ?? [];
      existing.push(cred);
      map.set(cred.provider, existing);
      return map;
    }, new Map<string, typeof credentialList>())
  ).map(([provider, items]) => {
    const active = items.find((c) => c.is_active) ?? items[0]!;
    const extra = items.length > 1 ? ` (+${items.length - 1} other)` : "";
    return {
      provider,
      value: `${credentialNickname(active)}${extra} · stored encrypted in Vault`,
    };
  });

  const serviceRows = DISPLAYED_SERVICES.map((service) => {
    const tokens = allCredentials.filter((c) => c.provider === SERVICE_CATALOG[service].credentialProvider);
    const active = tokens.find((t) => t.is_active) ?? tokens[0] ?? null;
    return {
      service,
      label: SERVICE_CATALOG[service].label,
      hint: SERVICE_DISPLAY[service].settingsHint,
      tokens,
      active,
    };
  });
  const configuredServiceCount = serviceRows.filter((row) => row.tokens.length > 0).length;


  return (
    <DashboardShell
      userId={user.id}
      showBetaOperator={operatorEmails().has(user.email?.trim().toLowerCase() ?? "")}
      active="settings"
      eyebrow=""
      title="Settings"
      description={SETTINGS_DESCRIPTION}
      contentClassName="pc-agent-content pc-settings-content"
    >
      <HashLanding />

      <nav aria-label="Settings groups" className="pc-settings-nav">
        <a href="#settings-account">Your account</a>
        <a href="#settings-keys">Keys and services</a>
        <a href="#settings-alerts">Alerts</a>
        <a href="#settings-advanced">Advanced</a>
      </nav>

      {/* ── 1. Your account ──────────────────────────────────────────────── */}
      <section id="settings-account" className="pc-agent-group scroll-mt-28" aria-labelledby="settings-group-account">
        <header className="pc-agent-group__header">
          <h2 id="settings-group-account" className="pc-agent-group__title">Your account</h2>
          <p className="pc-agent-group__subtitle">
            Who you are, sign-in security, and recovery.
          </p>
        </header>
        <div className="pc-agent-group__rows">

          <section id="account-security" className="pc-section scroll-mt-28">
            <SectionHeader title="Security and two-factor authentication" />
            <div className="pc-section__body">
              <details className="pc-disclosure pc-disclosure--empty">
                <summary className="pc-disclosure__summary pc-empty-feature-row">
                  <span
                    className="pc-settings-status"
                    data-settings-status=""
                    data-state={mfaStatus.enrolled ? "configured" : "empty"}
                    data-signal={
                      !mfaStatus.enrolled
                        ? "warning"
                        : mfaStatus.recoveryRemaining !== null && mfaStatus.recoveryRemaining <= 2
                          ? "warning"
                          : "ok"
                    }
                  >
                    {mfaStatus.enrolled
                      ? mfaStatus.recoveryRemaining === null
                        ? "Two-factor authentication is on · Recovery code count temporarily unavailable"
                        : `Two-factor authentication is on · ${mfaStatus.recoveryRemaining} recovery code${mfaStatus.recoveryRemaining === 1 ? "" : "s"} remaining${mfaStatus.recoveryRemaining <= 2 ? " · regenerate soon" : ""}`
                      : "Two-factor authentication is off"}
                  </span>
                  <span className="pc-disclosure__change">
                    {mfaStatus.enrolled ? "Change" : "Set up"}{" "}
                    <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                  </span>
                </summary>
                <div className="pc-section__body">
                  <MfaManager status={mfaStatus} />
                </div>
              </details>
              <HowItWorks>
                <p>
                  Optional, and a no-op until you enrol. Worth doing if this dashboard is reachable
                  from anywhere but your own machine: it is what stands between a stolen session
                  cookie and your provider keys plus the kill switch.
                </p>
              </HowItWorks>
            </div>
          </section>


          <section id="recovery" className="pc-section scroll-mt-28">
            <SectionHeader title="Recovery" />
            <div className="pc-section__body">
              <details className="pc-disclosure pc-disclosure--empty">
                <summary className="pc-disclosure__summary pc-empty-feature-row">
                  <span
                    className="pc-settings-status"
                    data-settings-status=""
                    data-state={lastExport?.created_at ? "configured" : "empty"}
                    data-signal={lastExport?.created_at ? undefined : "warning"}
                  >
                    {lastExport?.created_at
                      ? `Last exported ${new Date(lastExport.created_at).toISOString().slice(0, 10)}`
                      : "No configuration export taken yet"}
                  </span>
                  <span className="pc-disclosure__change">
                    Export and details <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                  </span>
                </summary>
                <div className="pc-section__body">
                  <dl className="pc-summary-list mb-4">
                    <div className="pc-summary-list__row">
                      <dt className="pc-summary-list__label">Configuration export</dt>
                      <dd
                        className="pc-summary-list__value"
                        data-signal={lastExport?.created_at ? undefined : "warning"}
                      >
                        {lastExport?.created_at
                          ? `Last exported ${new Date(lastExport.created_at).toISOString().slice(0, 10)}`
                          : "No configuration export taken yet"}
                      </dd>
                    </div>
                    <div className="pc-summary-list__row">
                      <dt className="pc-summary-list__label">Database backup</dt>
                      <dd className="pc-summary-list__value">Outside PassControl — check your hosting plan</dd>
                    </div>
                    <div className="pc-summary-list__row">
                      <dt className="pc-summary-list__label">Provider credentials</dt>
                      <dd className="pc-summary-list__value">Never in exports or backups — re-entered by hand</dd>
                    </div>
                  </dl>
                  <RecoveryPanel lastExportAt={lastExport?.created_at ?? null} />
                </div>
              </details>
              <HowItWorks>
                <p>
                  What PassControl can restore, what it cannot, and what you would have to re-enter
                  by hand. Worth reading before you need it.
                </p>
              </HowItWorks>
            </div>
          </section>
        </div>
      </section>

      {/* ── 2. Keys and services ─────────────────────────────────────────── */}
      <section id="settings-keys" className="pc-agent-group scroll-mt-28" aria-labelledby="settings-group-keys">
        <header className="pc-agent-group__header">
          <h2 id="settings-group-keys" className="pc-agent-group__title">Keys and services</h2>
          <p className="pc-agent-group__subtitle">
            Provider credentials, service tokens, control API keys, and key custody expectations.
          </p>
        </header>
        <div className="pc-agent-group__rows">
          <section id="provider-credentials" className="pc-section scroll-mt-28">
            <SectionHeader title="Provider credentials" />
            <div className="pc-section__body">
              <details className="pc-disclosure pc-disclosure--empty">
                <summary className="pc-disclosure__summary pc-empty-feature-row">
                  <span
                    className="pc-settings-status"
                    data-settings-status=""
                    data-state={!credentialListUnavailable && providerCount > 0 ? "configured" : "empty"}
                    data-signal={credentialListUnavailable || providerCount === 0 ? "warning" : undefined}
                  >
                    {credentialListUnavailable
                      ? "Stored credentials could not be read"
                      : providerCount > 0
                        ? `${providerSummary.length} provider${providerSummary.length === 1 ? "" : "s"} stored (${providerSummary.map((item) => item.provider).join(", ")}) · not tested`
                        : "No provider keys yet"}
                  </span>
                  <span className="pc-disclosure__change">
                    {!credentialListUnavailable && providerCount > 0 ? "Change" : "Add a key"}{" "}
                    <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                  </span>
                </summary>
                <div className="pc-section__body">
                  {!credentialListUnavailable && providerCount > 0 ? (
                    <dl className="pc-summary-list mb-4">
                      {providerSummary.map((item) => (
                        <div key={item.provider} className="pc-summary-list__row">
                          <dt className="pc-summary-list__label">{item.provider}</dt>
                          <dd className="pc-summary-list__value">{item.value}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {/* Only where the operator gate admits a local address: on hosted
                      Cloud it is off, and a setup that can only fail is not offered. */}
                  {endpointPolicy().kind !== "off" ? (
                    <LocalModelsSetup
                      connected={credentialList.some(
                        (credential) => credential.provider === "local" && credential.endpoint_base_url === OLLAMA_ENDPOINT
                      )}
                    />
                  ) : null}
                  <ProviderKeysManager
                    credentials={credentialList}
                    listUnavailable={credentialListUnavailable}
                  />
                </div>
              </details>
              <HowItWorks>
                <p>
                  The real vendor keys the gateway injects. Stored in Supabase Vault and readable
                  only through the <code>get_provider_key</code> RPC — never by the browser, never
                  by an agent.
                </p>
              </HowItWorks>
            </div>
          </section>

          <section id="services" className="pc-section scroll-mt-28">
            <SectionHeader title="Services" />
            <div className="pc-section__body">
              <details className="pc-disclosure pc-disclosure--empty">
                <summary className="pc-disclosure__summary pc-empty-feature-row">
                  <span
                    className="pc-settings-status"
                    data-settings-status=""
                    data-state={!credentialListUnavailable && configuredServiceCount > 0 ? "configured" : "empty"}
                    data-signal={credentialListUnavailable ? "warning" : undefined}
                  >
                    {credentialListUnavailable
                      ? "Service tokens could not be read"
                      : configuredServiceCount > 0
                        ? `${configuredServiceCount} service${configuredServiceCount === 1 ? "" : "s"} configured (${serviceRows
                            .filter((row) => row.tokens.length > 0)
                            .map((row) => row.label)
                            .join(", ")})`
                        : "No service tokens yet"}
                  </span>
                  <span className="pc-disclosure__change">
                    {credentialListUnavailable
                      ? "Manage"
                      : configuredServiceCount > 0
                        ? "Change"
                        : "Add a token"}{" "}
                    <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                  </span>
                </summary>
                <div className="pc-section__body pc-service-token-list">
                  {configuredServiceCount > 0 || credentialListUnavailable ? (
                    <dl className="pc-summary-list">
                      {serviceRows.map((row) => (
                        <div key={row.service} className="pc-summary-list__row">
                          <dt className="pc-summary-list__label">{row.label}</dt>
                          <dd className="pc-summary-list__value">
                            {credentialListUnavailable
                              ? "Could not be read"
                              : row.active
                                ? `${credentialNickname(row.active)}${row.tokens.length > 1 ? ` (+${row.tokens.length - 1} other)` : ""}`
                                : "No token stored"}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {serviceRows.map((row) => (
                    <ServiceTokensManager
                      key={row.service}
                      service={row.service}
                      serviceLabel={row.label}
                      tokens={row.tokens}
                      listUnavailable={credentialListUnavailable}
                      hint={row.hint}
                    />
                  ))}
                </div>
              </details>
              <HowItWorks>
                <p>
                  Tokens for APIs other than model providers. Stored in Vault like provider keys and
                  injected by the gateway, so an agent never holds one. A token grants nothing by
                  itself: each agent&apos;s access is set on its own page, by method and path. Some
                  GitHub writes, such as deleting a repository or adding a webhook, are never allowed.
                  To stop a service for every agent, or see who can reach it, open{" "}
                  <a href="/dashboard/services">Services</a>.
                </p>
              </HowItWorks>
            </div>
          </section>

          <section id="control-api-keys" className="pc-section scroll-mt-28">
            <SectionHeader title="Control API keys" />
            <div className="pc-section__body">
              <details className="pc-disclosure pc-disclosure--empty">
                <summary className="pc-disclosure__summary pc-empty-feature-row">
                  <span
                    className="pc-settings-status"
                    data-settings-status=""
                    data-state={activeApiKeys > 0 ? "configured" : "empty"}
                  >
                    {allApiKeys.length === 0
                      ? "No control API keys yet"
                      : activeApiKeys > 0
                        ? `${activeApiKeys} active (${activeApiKeyList.slice(0, 3).map((k) => `${k.name} · ${k.scope}`).join(", ")}${activeApiKeys > 3 ? `, +${activeApiKeys - 3} more` : ""})`
                        : `No active keys (${allApiKeys.length} revoked)`}
                  </span>
                  <span className="pc-disclosure__change">
                    {allApiKeys.length === 0 ? "Create a key" : "Change"}{" "}
                    <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                  </span>
                </summary>
                <div className="pc-section__body">
                  <ApiKeysManager keys={allApiKeys} />
                </div>
              </details>
              <HowItWorks>
                <p>
                  Developer keys for the control-plane API (<code>/api/control/v1</code>). Scope{" "}
                  <code>read</code> or <code>write</code>; shown once, hashed at rest, revocable.
                </p>
              </HowItWorks>
            </div>
          </section>

          {/* Deliberately NOT next to the kill switch or any other control that
              acts on an agent. This one acts on people: it is a line the operator
              states, and the fleet table marks who is not on it. */}
          <section id="key-custody" className="pc-section scroll-mt-28">
            <SectionHeader title="Key custody" />
            <div className="pc-section__body">
              <details className="pc-disclosure pc-disclosure--empty">
                <summary className="pc-disclosure__summary pc-empty-feature-row">
                  <span
                    className="pc-settings-status"
                    data-settings-status=""
                    data-state={keyCustodyExpectation.state === "ready" && keyCustodyExpectation.expectation ? "configured" : "empty"}
                    data-signal={keyCustodyExpectation.state !== "ready" ? "warning" : undefined}
                  >
                    {keyCustodyExpectation.state === "unmigrated"
                      ? "Not available on this database yet (migration 0051)"
                      : keyCustodyExpectation.state !== "ready"
                        ? "Key custody expectation could not be read"
                        : keyCustodyExpectation.expectation
                          ? "Tier 1 — OS credential store (stated, not enforced)"
                          : "No expectation stated"}
                  </span>
                  <span className="pc-disclosure__change">
                    {keyCustodyExpectation.state !== "ready"
                      ? "Details"
                      : keyCustodyExpectation.expectation
                        ? "Change"
                        : "Set expectation"}{" "}
                    <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                  </span>
                </summary>
                <div className="pc-section__body">
                  <KeyCustodyExpectation
                    state={keyCustodyExpectation.state}
                    expectation={keyCustodyExpectation.expectation}
                  />
                </div>
              </details>
              <HowItWorks>
                <p>
                  Where you expect agents to keep their passport private keys. A stated
                  expectation, <strong>never an enforced one</strong> — the key lives on the
                  agent&rsquo;s machine and this server has never seen it, so nothing here can
                  move a key or refuse a call.
                </p>
              </HowItWorks>
            </div>
          </section>
        </div>
      </section>

      {/* ── 3. Alerts ────────────────────────────────────────────────────── */}
      <section id="settings-alerts" className="pc-agent-group scroll-mt-28" aria-labelledby="settings-group-alerts">
        <header className="pc-agent-group__header">
          <h2 id="settings-group-alerts" className="pc-agent-group__title">Alerts</h2>
          <p className="pc-agent-group__subtitle">
            Where agent notifications go and what happens when you stop an agent.
          </p>
        </header>
        <div className="pc-agent-group__rows">
          <section id="alerts" className="pc-section scroll-mt-28">
            <SectionHeader title="Alerts" />
            <div className="pc-section__body">
              <details className="pc-disclosure pc-disclosure--empty">
                <summary className="pc-disclosure__summary pc-empty-feature-row">
                  <span
                    className="pc-settings-status"
                    data-settings-status=""
                    data-state={alertsState === "ready" && alertDestination ? "configured" : "empty"}
                    data-signal={alertsState !== "ready" ? "warning" : undefined}
                  >
                    {alertsState === "unmigrated"
                      ? "Not available on this database yet (migration 0078)"
                      : alertsState !== "ready"
                        ? "Alert settings could not be read"
                        : alertDestination
                          ? `${ALERT_DESTINATION_LABEL[alertDestination.kind] ?? alertDestination.kind} · ${alertDestination.hint} · ${
                              alertDestination.events.length > 0
                                ? alertDestination.events.map((e) => ALERT_EVENT_LABEL[e] ?? e).join(", ")
                                : "No events selected"
                            }`
                          : "No alert destination set"}
                  </span>
                  <span className="pc-disclosure__change">
                    {alertsState !== "ready"
                      ? "Details"
                      : alertDestination
                        ? "Change"
                        : "Set up alerts"}{" "}
                    <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                  </span>
                </summary>
                <div className="pc-section__body">
                  {alertsState === "ready" && alertDestination ? (
                    <dl className="pc-summary-list mb-4">
                      <div className="pc-summary-list__row">
                        <dt className="pc-summary-list__label">Destination</dt>
                        <dd className="pc-summary-list__value">
                          {ALERT_DESTINATION_LABEL[alertDestination.kind] ?? alertDestination.kind} ·{" "}
                          <code>{alertDestination.hint}</code>
                        </dd>
                      </div>
                      <div className="pc-summary-list__row">
                        <dt className="pc-summary-list__label">Events</dt>
                        <dd className="pc-summary-list__value">
                          {alertDestination.events.length > 0
                            ? alertDestination.events.map((e) => ALERT_EVENT_LABEL[e] ?? e).join(", ")
                            : "None selected"}
                        </dd>
                      </div>
                    </dl>
                  ) : null}
                  <WorkspaceAlerts state={alertsState} destination={alertDestination} />
                </div>
              </details>
              <HowItWorks>
                <p>
                  Messages in your own Slack, Discord or Telegram chat when an agent is refused, runs
                  out of budget, or has a security change.
                </p>
              </HowItWorks>
            </div>
          </section>

        </div>
      </section>

      {/* ── 4. Advanced (single closed fold, rule 6) ─────────────────────── */}
      <section className="pc-agent-group" aria-labelledby="settings-group-advanced">
        <details id="settings-advanced" className="pc-section pc-disclosure scroll-mt-28">
          <summary className="pc-disclosure__summary">
            <span className="pc-disclosure__text">
              <h2 id="settings-group-advanced" className="pc-agent-group__title">Advanced</h2>
              <small>{ADVANCED_SUBTITLE}</small>
            </span>
            <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
          </summary>
          <div className="pc-section__body pc-agent-group__rows">

            {await motionSection()}

            <section id="account-data" className="pc-section scroll-mt-28" data-zone="danger">
              <SectionHeader title="Account lifecycle" />
              <div className="pc-section__body">
                <details className="pc-disclosure pc-disclosure--empty">
                  <summary className="pc-disclosure__summary pc-empty-feature-row">
                    <span className="pc-settings-status" data-settings-status="" data-state="configured">
                      Export your data or permanently delete this account
                    </span>
                    <span className="pc-disclosure__change">
                      Manage <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                    </span>
                  </summary>
                  <div className="pc-section__body">
                    <AccountLifecycle />
                  </div>
                </details>
                <HowItWorks>
                  <p>
                    Take a portable copy of your account data or permanently erase the workspace and
                    its stored credentials.
                  </p>
                </HowItWorks>
              </div>
            </section>
          </div>
        </details>
      </section>
    </DashboardShell>
  );
}
