import {
  BadgeCheck,
  ChevronDown,
  CircleAlert,
  CircleHelp,
  CircleX,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { SystemHealthSnapshot } from "@/lib/system-health";

type CheckState = SystemHealthSnapshot["checks"][number]["state"];
type OverallState = SystemHealthSnapshot["overall"];
type HealthCategory = SystemHealthSnapshot["checks"][number]["category"];
type MigrationState = SystemHealthSnapshot["migrations"]["state"];
type FunctionalityState = NonNullable<SystemHealthSnapshot["checks"][number]["impact"]>["functionality"]["state"];
type SecurityState = NonNullable<SystemHealthSnapshot["checks"][number]["impact"]>["security"]["state"];

const stateCopy: Record<CheckState, string> = {
  ready: "Ready",
  attention: "Needs attention",
  degraded: "Degraded",
  unknown: "Unknown",
  disabled: "Not configured",
};

const overallCopy: Record<OverallState, string> = {
  current: "Current",
  attention: "Needs attention",
  degraded: "Degraded",
  incompatible: "Incompatible",
};

const migrationCopy: Record<MigrationState, string> = {
  current: "Current",
  behind: "Behind",
  ahead: "Ahead",
  incompatible: "Incompatible",
  unknown: "Unknown",
};

const functionalityCopy: Record<FunctionalityState, string> = {
  full: "Full",
  partial: "Partial",
  unavailable: "Unavailable",
  unknown: "Unknown",
};

const securityCopy: Record<SecurityState, string> = {
  nominal: "Nominal",
  protected: "Protected by fail-closed mode",
  degraded: "Degraded",
  unknown: "Unknown",
};

const stateIcon: Record<CheckState, LucideIcon> = {
  ready: BadgeCheck,
  attention: CircleAlert,
  degraded: CircleX,
  unknown: CircleHelp,
  disabled: CircleHelp,
};

function checkSignal(state: CheckState): "ok" | "warning" | "danger" | undefined {
  if (state === "ready") return "ok";
  if (state === "attention") return "warning";
  if (state === "degraded") return "danger";
  return undefined;
}

function overallSignal(state: OverallState): "ok" | "warning" | "danger" {
  if (state === "current") return "ok";
  if (state === "attention") return "warning";
  return "danger";
}

function migrationSignal(state: MigrationState): "ok" | "warning" | "danger" | undefined {
  if (state === "current") return "ok";
  if (state === "behind" || state === "ahead") return "warning";
  if (state === "incompatible") return "danger";
  return undefined;
}

const areas: Array<{
  category: HealthCategory;
  title: string;
  description: string;
}> = [
  {
    category: "application",
    title: "Application identity",
    description: "The deployed application’s local release identity.",
  },
  {
    category: "database",
    title: "Database & migrations",
    description: "The trusted migration ledger, not a general schema audit.",
  },
  {
    category: "runtime",
    title: "Runtime dependencies",
    description: "Bounded local dependency checks. A status may be unavailable.",
  },
  {
    category: "trust",
    title: "Trust & signing",
    description: "Local wiring; public JWKS publication is not verified here.",
  },
];

function displayTime(value: string): string {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return "Time unavailable";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(time);
}

function describeLeadCounts(checks: SystemHealthSnapshot["checks"]): string {
  const ready = checks.filter((check) => check.state === "ready").length;
  const degraded = checks.filter((check) => check.state === "degraded").length;
  const attention = checks.filter((check) => check.state === "attention").length;
  const parts = [`${ready} of ${checks.length} checks ready`];
  if (degraded > 0) parts.push(`${degraded} degraded`);
  if (attention > 0) parts.push(`${attention} needing attention`);
  return parts.join(" · ");
}

function AreaSection({ snapshot, category, title, description }: {
  snapshot: SystemHealthSnapshot;
  category: HealthCategory;
  title: string;
  description: string;
}) {
  const checks = snapshot.checks.filter((check) => check.category === category);
  const mostSevere = checks.find((check) => check.state === "degraded")
    ?? checks.find((check) => check.state === "attention")
    ?? checks.find((check) => check.state === "unknown")
    ?? checks.find((check) => check.state === "disabled")
    ?? checks[0];
  const state = mostSevere?.state ?? "unknown";
  const StateIcon = stateIcon[state];
  const signal = checkSignal(state);

  return (
    <section
      className="pc-health-area"
      data-category={category}
      data-state={state}
      aria-labelledby={`system-${category}-title`}
    >
      <div className="pc-health-area__head">
        <div>
          <h2 id={`system-${category}-title`} className="pc-small-heading">{title}</h2>
          <p className="pc-health-area__description max-w-prose">{description}</p>
        </div>
        <span
          className="pc-service-row__status"
          data-signal={signal}
          aria-label={`${title}: ${stateCopy[state]}`}
        >
          <StateIcon className="h-4 w-4" aria-hidden="true" />
          <span>{stateCopy[state]}</span>
        </span>
      </div>

      {category === "application" ? (
        <dl className="pc-summary-list">
          <div className="pc-summary-list__row">
            <dt className="pc-summary-list__label">Release version</dt>
            <dd className="pc-summary-list__value mono">{snapshot.build.version}</dd>
          </div>
          <div className="pc-summary-list__row">
            <dt className="pc-summary-list__label">Release channel</dt>
            <dd className="pc-summary-list__value mono">{snapshot.build.channel}</dd>
          </div>
          <div className="pc-summary-list__row">
            <dt className="pc-summary-list__label">Build revision</dt>
            <dd className="pc-summary-list__value mono">
              {snapshot.build.commit ? snapshot.build.commit.slice(0, 7) : "Not supplied"}
            </dd>
          </div>
        </dl>
      ) : null}

      {category === "database" ? (
        <dl className="pc-summary-list" data-migration-state={snapshot.migrations.state}>
          <div
            className="pc-summary-list__row pc-health-check-row"
            data-state={snapshot.migrations.state === "incompatible" ? "degraded" : snapshot.migrations.state === "current" ? "ready" : "attention"}
          >
            <dt className="pc-summary-list__label">Migration ledger</dt>
            <dd className="pc-summary-list__value grid gap-1">
              <strong data-signal={migrationSignal(snapshot.migrations.state)}>
                Migration ledger: {migrationCopy[snapshot.migrations.state]}
              </strong>
              <span>
                {snapshot.migrations.state === "unknown"
                  ? "Migration counts are unavailable."
                  : snapshot.migrations.state === "incompatible"
                    ? "Migration ledger diverges from this build."
                    : snapshot.migrations.missing_count > 0
                      ? `${snapshot.migrations.missing_count} required migration${snapshot.migrations.missing_count === 1 ? "" : "s"} pending.`
                      : snapshot.migrations.extra_count > 0
                        ? `${snapshot.migrations.extra_count} later migration record${snapshot.migrations.extra_count === 1 ? "" : "s"} found.`
                        : "No missing or later migration records reported."}
              </span>
              <span className="pc-health-check-row__action">{snapshot.migrations.action}</span>
            </dd>
          </div>
          <div className="pc-summary-list__row">
            <dt className="pc-summary-list__label">Expected migration</dt>
            <dd className="pc-summary-list__value mono">{snapshot.migrations.expected_head || "Unavailable"}</dd>
          </div>
          <div className="pc-summary-list__row">
            <dt className="pc-summary-list__label">Applied migration</dt>
            <dd className="pc-summary-list__value mono">{snapshot.migrations.applied_head ?? "Not recorded"}</dd>
          </div>
        </dl>
      ) : null}

      <dl className="pc-summary-list pc-health-checks" aria-label={`${title} checks`}>
        {checks.map((check) => {
          const CheckIcon = stateIcon[check.state];
          const rowSignal = checkSignal(check.state);
          return (
            <div
              key={check.id}
              className="pc-summary-list__row pc-health-check-row"
              data-check-id={check.id}
              data-state={check.state}
            >
              <dt className="pc-summary-list__label">{check.label}</dt>
              <dd className="pc-summary-list__value grid gap-1.5">
                <span className="pc-health-check-row__status" data-signal={rowSignal}>
                  <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  <strong>{stateCopy[check.state]}</strong>
                </span>
                <span>{check.summary}</span>
                {check.impact ? (
                  <div className="pc-health-check-row__impact grid gap-1">
                    <p data-impact="functionality" data-state={check.impact.functionality.state}>
                      <strong>Functionality: {functionalityCopy[check.impact.functionality.state]}</strong>{" "}
                      {check.impact.functionality.summary}
                    </p>
                    <p data-impact="security" data-state={check.impact.security.state}>
                      <strong>Security: {securityCopy[check.impact.security.state]}</strong>{" "}
                      {check.impact.security.summary}
                    </p>
                  </div>
                ) : null}
                {check.action ? <p className="pc-health-check-row__action">{check.action}</p> : null}
              </dd>
            </div>
          );
        })}
        {checks.length === 0 ? (
          <div className="pc-summary-list__row pc-health-check-row" data-state="unknown">
            <dt className="pc-summary-list__label">Status</dt>
            <dd className="pc-summary-list__value">Status is unavailable.</dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}

export function SystemHealthSnapshotView({ snapshot }: { snapshot: SystemHealthSnapshot }) {
  const signal = overallSignal(snapshot.overall);
  return (
    <div className="grid gap-7">
      <section className="pc-agent-group" aria-label="System health checks">
        <div
          className="pc-health-lead"
          data-page-lead
          data-state={snapshot.overall}
          data-signal={signal}
          role="status"
          aria-live="polite"
        >
          <p className="pc-page-lead max-w-prose">
            <strong className="pc-health-lead__state" data-signal={signal}>
              {overallCopy[snapshot.overall]}
            </strong>{" "}
            · {describeLeadCounts(snapshot.checks)}.
          </p>
          <p className="pc-health-lead__meta">
            Observed <time dateTime={snapshot.generated_at}>{displayTime(snapshot.generated_at)}</time>
          </p>
        </div>

        <div className="pc-agent-group__rows">
          {areas.map((area) => <AreaSection key={area.category} snapshot={snapshot} {...area} />)}
        </div>
      </section>

      <details className="pc-section pc-disclosure pc-disclosure--inline pc-disclosure--help" data-system-help>
        <summary className="pc-disclosure__summary">
          <span className="pc-disclosure__text">
            <strong>How it works</strong>
          </span>
          <ChevronDown aria-hidden="true" className="pc-disclosure__chevron" />
        </summary>
        <div className="pc-section__body grid gap-3 text-sm leading-6 text-muted-foreground">
          <p className="max-w-prose">
            Diagnostics do not contact model providers or verify public signing routes.
          </p>
          <p className="max-w-prose">
            Normal navigation reuses an instance-level snapshot for 45 seconds. Use Refresh snapshot
            above to run uncached local wiring and dependency probes on demand.
          </p>
        </div>
      </details>
    </div>
  );
}
