import { CircleAlert, KeyRound, ShieldCheck } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { SystemOperatorReason } from "@/lib/system-health/operator";

/**
 * What a refused operator sees instead of a snapshot.
 *
 * This surface is reachable only by an account that is already authenticated,
 * so the refusal can afford to say which condition failed. It carries no
 * diagnostic data of any kind — the point is to name the next step, not to leak
 * a preview of what is behind the gate.
 *
 * One line is load-bearing: the deployment variable is named for the two
 * *deployment* states and withheld from `forbidden`. An instance that names no
 * operators is a misconfiguration its owner has to see; an account that simply
 * is not on someone else's list has no business reading that instance's
 * configuration back.
 */
type RestrictedReason = Extract<
  SystemOperatorReason,
  "enrollment_required" | "not_configured" | "misconfigured" | "forbidden"
>;

const copy: Record<RestrictedReason, {
  state: "attention" | "degraded";
  Icon: LucideIcon;
  title: string;
  body: string;
  next: string;
  href?: { label: string; url: string };
}> = {
  enrollment_required: {
    state: "attention",
    Icon: KeyRound,
    title: "Second factor required",
    body:
      "System health is restricted to operators who have verified an authenticator app. This account has no verified authenticator, so the diagnostic stays closed.",
    next: "Enrol an authenticator under Settings, then open this page again.",
    href: { label: "Go to Settings", url: "/dashboard/settings" },
  },
  not_configured: {
    state: "attention",
    Icon: ShieldCheck,
    title: "This instance names no operators",
    body:
      "System health opens only to accounts a deployment names in advance. This one names none, so it authorizes nobody — including this account. Nothing is broken; the surface has simply never been switched on.",
    next:
      "Set PASSCONTROL_SYSTEM_OPERATOR_EMAILS to a comma-separated list of operator addresses and restart the deployment.",
  },
  misconfigured: {
    state: "degraded",
    Icon: CircleAlert,
    title: "The operator list could not be read",
    body:
      "PASSCONTROL_SYSTEM_OPERATOR_EMAILS is set on this instance, but at least one entry is not a valid address. The list is rejected whole rather than applied in part, so it currently authorizes nobody.",
    next:
      "Correct every entry in PASSCONTROL_SYSTEM_OPERATOR_EMAILS and restart the deployment. A partly-valid list is treated as no list at all.",
  },
  forbidden: {
    state: "attention",
    Icon: ShieldCheck,
    title: "This account is not an operator here",
    body:
      "System health is restricted to the operator accounts this deployment names, and this account is not one of them.",
    next: "Ask an operator of this instance to add this account before trying again.",
  },
};

export function SystemHealthRestricted({ reason }: { reason: RestrictedReason }) {
  const { state, Icon, title, body, next, href } = copy[reason];
  const signal = state === "degraded" ? "danger" : "warning";

  return (
    <section
      className="pc-agent-group"
      data-state={state}
      role="status"
      aria-labelledby="system-restricted-title"
    >
      <p className="pc-page-lead max-w-prose" data-page-lead data-signal={signal}>
        Not available to this account · no diagnostic data was read.
      </p>

      <div className="grid gap-4">
        <h2 id="system-restricted-title" className="pc-small-heading pc-small-heading--icon">
          <Icon className="h-4 w-4" aria-hidden="true" />
          <span>{title}</span>
        </h2>

        <dl className="pc-summary-list">
          <div className="pc-summary-list__row">
            <dt className="pc-summary-list__label">Why</dt>
            <dd className="pc-summary-list__value">{body}</dd>
          </div>
          <div className="pc-summary-list__row">
            <dt className="pc-summary-list__label">What to do next</dt>
            <dd className="pc-summary-list__value grid gap-2">
              <span>{next}</span>
              {href ? (
                <a href={href.url} className="pc-service-row__link inline-flex min-h-6 items-center justify-self-start">
                  {href.label}
                </a>
              ) : null}
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
