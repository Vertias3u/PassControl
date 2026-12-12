import type { ReactNode } from "react";
import { AgentSuspendControl } from "@/components/AgentSuspendControl";
import { StatusPill, type StatusType } from "@/components/StatusPill";
import type { PeriodKind } from "@/lib/period";
import { periodLimitSummary, type PeriodUsageView } from "@/lib/period-display";

function formatTtl(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} hour${seconds === 3600 ? "" : "s"}`;
  if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
  return `${seconds} seconds`;
}

function capLine(label: string, spent: string, cap: string | null): string {
  return cap === null ? `No ${label} cap` : `${spent} of ${cap} ${label} used (cumulative cap)`;
}

/**
 * The agent's operating area — v1 playbook Session 05, requirement 1: whether
 * it is running, what it may reach, what it may spend, how its worker connects,
 * and the control that stops it, without going back to a Fleet row menu.
 *
 * Reuses the shared suspend contract (desired state in, observed state out).
 * Scope-timing copy follows the credential actually used, because the two
 * differ: a Direct Agent Key is checked against current scope on every request,
 * while an already-issued passport work-visa carries its scope until it expires.
 */
export function AgentOperatingHeader({
  agentId,
  agentName,
  status,
  hasPassport,
  passportId = null,
  breakGlassActive = false,
  activeDirectKeys,
  scopes,
  serviceAccess,
  budgets,
  budgetEdit,
  visaTtlSeconds,
  passportSecretExposedAt = null,
}: {
  agentId: string;
  agentName: string;
  status: string;
  hasPassport: boolean;
  passportId?: string | null;
  breakGlassActive?: boolean;
  activeDirectKeys: number;
  scopes: readonly { provider: string; models: readonly string[] }[];
  /**
   * Non-LLM services this agent has rules for (any-API), e.g. GitHub: 3 rules.
   * Omitted when unknown; an agent with only services is not "allowed nothing".
   */
  serviceAccess?: readonly { label: string; rules: number }[];
  budgets: {
    tokens: { spentTokens: number; capTokens: number | null };
    cost: { spentCents: number; capCents: number | null };
    period?: { kind: PeriodKind; capCents: number; usage: PeriodUsageView | null; isDefault?: boolean } | null;
  };
  budgetEdit?: ReactNode;
  visaTtlSeconds: number;
  /**
   * When the gateway proved this agent's CURRENT passport private key was
   * presented to it as an API key (C1 detection). null when not, or unreadable.
   */
  passportSecretExposedAt?: string | null;
}) {
  const state =
    status === "suspended"
      ? "Suspended — gateway calls are refused at once; subscription sessions stop within about 15 seconds."
      : status === "revoked"
        ? "Revoked — its credentials no longer authenticate."
        : "Active — requests within its access are admitted.";
  const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  const credentials = [
    activeDirectKeys > 0 ? `Direct Agent Key (${activeDirectKeys} active)` : null,
    hasPassport ? "Passport" : null,
  ].filter(Boolean);

  return (
    <section
      id="agent-operate"
      className="pc-agent-hero scroll-mt-40"
      aria-labelledby="agent-operate-heading"
      data-agent-status={status}
    >
      <div className="pc-agent-hero__top">
        <div className="min-w-0">
          <div className="pc-agent-hero__identity">
            <h2 id="agent-operate-heading" className="sr-only">
              Agent status
            </h2>
            <StatusPill status={status as StatusType} />
            {passportId ? (
              <code className="pc-agent-hero__id" title={passportId}>{passportId.slice(0, 18)}…</code>
            ) : !hasPassport ? (
              <code className="pc-agent-hero__id">Direct Agent Key identity</code>
            ) : null}
            {breakGlassActive ? (
              <strong className="pc-agent-hero__elevation">Temporary elevation active</strong>
            ) : null}
          </div>
          <p className="pc-agent-hero__state">{state}</p>
        </div>
        <div className="pc-agent-hero__action">
          <AgentSuspendControl agentId={agentId} agentName={agentName} status={status} />
        </div>
      </div>

      {passportSecretExposedAt ? (
        <p
          className="m-0 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm leading-6 text-danger"
          role="alert"
          data-passport-secret-exposed={passportSecretExposedAt}
        >
          <strong>Passport private key exposed — rotate it.</strong> On{" "}
          {new Date(passportSecretExposedAt).toISOString().replace("T", " ").slice(0, 16)} UTC this agent&apos;s
          private passport key was sent to the gateway as an API key, so it has left the agent&apos;s private
          runtime. Rotate the passport below. A client that only takes a static API key needs a Direct Agent Key
          or the local passport sidecar.
        </p>
      ) : null}

      <dl className="pc-agent-hero__facts">
        <div className="pc-agent-hero__fact">
          <dt className="flex flex-wrap items-center gap-2">Spend and limits {budgetEdit}</dt>
          <dd className="tabular-nums" data-operate="caps">
            {capLine("token", budgets.tokens.spentTokens.toLocaleString("en-US"), budgets.tokens.capTokens === null ? null : budgets.tokens.capTokens.toLocaleString("en-US"))}
            <br />
            {capLine("cost", usd(budgets.cost.spentCents), budgets.cost.capCents === null ? null : usd(budgets.cost.capCents))}
            {budgets.period ? (
              <>
                <br />
                <span
                  data-operate="period-limit"
                  data-period-state={periodLimitSummary(budgets.period.kind, budgets.period.capCents, budgets.period.usage).state}
                >
                  {periodLimitSummary(budgets.period.kind, budgets.period.capCents, budgets.period.usage).text}
                </span>
                {budgets.period.isDefault ? (
                  <span data-operate="period-default" className="text-muted-foreground">
                    {" "}(default)
                  </span>
                ) : null}
              </>
            ) : null}
          </dd>
        </div>
        <div className="pc-agent-hero__fact">
          <dt>Access</dt>
          <dd className="break-words" data-operate="access">
            {(() => {
              const services = (serviceAccess ?? []).filter((entry) => entry.rules > 0);
              const serviceText = services
                .map((entry) => `${entry.label}: ${entry.rules} ${entry.rules === 1 ? "rule" : "rules"}`)
                .join(" · ");
              if (scopes.length === 0) {
                return services.length === 0
                  ? "Nothing — no provider, model or service is allowed."
                  : `No model access · ${serviceText}`;
              }
              const providerCount = scopes.length;
              const modelCount = scopes.reduce((total, entry) => total + entry.models.length, 0);
              const scopeText = `${providerCount} ${providerCount === 1 ? "provider" : "providers"} · ${modelCount} ${modelCount === 1 ? "model" : "models"}`;
              return services.length > 0 ? `${scopeText} · ${serviceText}` : scopeText;
            })()}
          </dd>
        </div>
        <div className="pc-agent-hero__fact">
          <dt>Credentials</dt>
          <dd data-operate="credentials">{credentials.length ? credentials.join(" · ") : "None active"}</dd>
        </div>
      </dl>

      <div className="pc-agent-hero__footer">
        <div className="grid gap-1 text-xs leading-5 text-muted-foreground" data-operate="scope-timing">
          {activeDirectKeys > 0 ? (
            <p className="m-0 max-w-prose">Access changes apply to the Direct Agent Key&apos;s next request.</p>
          ) : null}
          {hasPassport ? (
            <p className="m-0 max-w-prose">
              A passport work-visa already issued keeps the access it was issued with for up to {formatTtl(visaTtlSeconds)};
              visas issued after a change carry the new access.
            </p>
          ) : null}
          <p className="m-0 max-w-prose">
            Suspend stops this agent. Revoking one installation key stops only that key. The fleet kill switch stops every
            agent in the workspace. None of them recalls a call already sent to the provider.
          </p>
        </div>

        <nav className="flex flex-wrap gap-2 text-sm" aria-label="Agent operations">
          <a className="ghost inline-flex min-h-6 items-center" href="#agent-access">Edit access</a>
          {activeDirectKeys > 0 ? <a className="ghost inline-flex min-h-6 items-center" href="#agent-setup">Setup</a> : null}
          <a className="ghost inline-flex min-h-6 items-center" href="#agent-activity">Activity</a>
        </nav>
      </div>
    </section>
  );
}
