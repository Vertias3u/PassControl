import Link from "next/link";
import { redirect } from "next/navigation";
import { ChevronDown } from "lucide-react";

import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { ServiceLogo } from "@/components/ServiceLogo";
import { ServiceStopControl } from "@/components/ServiceStopControl";
import { needsMfaStepUp } from "@/lib/mfa";
import { SERVICE_CATALOG } from "@/lib/services/catalog";
import { defaultHourlyCapFor } from "@/lib/services/rules";
import { SERVICE_DISPLAY } from "@/lib/services/display";
import { isServiceId } from "@/lib/services/catalog";
import { observeServiceKill } from "@/lib/state/killswitch";
import { userClient } from "@/lib/supabase/server";
import { readServicesOverview, type ServiceOverview } from "./services-data";

export const dynamic = "force-dynamic";
export const metadata = { title: "Services" };

function describeServicesLead(services: readonly ServiceOverview[]): string {
  const connected = services.filter((service) => service.token.state === "stored").length;
  const tokenUnavailable = services.filter((service) => service.token.state === "unavailable").length;
  const stopped = services.filter((service) => service.stopped === true).length;
  const stopUnknown = services.filter((service) => service.stopped === null).length;

  const connectedPart =
    tokenUnavailable > 0
      ? `${connected} of ${services.length} connected (${tokenUnavailable} unreadable)`
      : connected === 0
        ? "No services connected"
        : `${connected} of ${services.length} ${services.length === 1 ? "service" : "services"} connected`;

  const stoppedPart =
    stopped > 0 && stopUnknown > 0
      ? `${stopped} stopped, ${stopUnknown} unreadable`
      : stopped > 0
        ? `${stopped} stopped`
        : stopUnknown > 0
          ? `${stopUnknown} stop ${stopUnknown === 1 ? "state" : "states"} unreadable`
          : "none stopped";

  return `${connectedPart} · ${stoppedPart}.`;
}

// Services (any-API phase 2): the APIs other than model providers that agents
// reach through PassControl. Per service: the stop switch, the token in use,
// which agents have access, and the last hour. Tokens are added and rotated
// under Settings; this page is where an operator looks during an incident.
export default async function ServicesPage() {
  const db = await userClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) redirect("/login");
  if (await needsMfaStepUp(db)) redirect("/login/verify");

  const services = await readServicesOverview(db, user.id, { observeKill: observeServiceKill });
  const failClosed = process.env.KILL_SWITCH_FAIL_CLOSED === "true";
  const connectedCount = services.filter((service) => service.token.state === "stored").length;
  const stoppedCount = services.filter((service) => service.stopped === true).length;

  return (
    <DashboardShell
      userId={user.id}
      active="services"
      eyebrow=""
      title="Services"
      description="Which outside services your agents can reach, and how to stop one."
      contentClassName="pc-agent-content"
    >
      <div className="grid gap-7">
        <section className="pc-agent-group" aria-label="Outside services">
          <p
            className="pc-services-lead max-w-prose"
            data-services-lead
            data-connected-count={connectedCount}
            data-stopped-count={stoppedCount}
          >
            {describeServicesLead(services)}
          </p>

          <div className="pc-agent-group__rows" data-services-list>
            {services.map((service) => (
              <ServiceRow key={service.id} service={service} failClosed={failClosed} />
            ))}
          </div>
        </section>

        <details className="pc-section pc-disclosure pc-disclosure--inline pc-disclosure--help" data-services-help>
          <summary className="pc-disclosure__summary">
            <span className="pc-disclosure__text">
              <strong>How it works</strong>
            </span>
            <ChevronDown aria-hidden="true" className="pc-disclosure__chevron" />
          </summary>
          <div className="pc-section__body grid gap-3 text-sm leading-6 text-muted-foreground">
            <p className="max-w-prose">
              These are APIs other than model providers that your agents reach through PassControl.
              Tokens stay in Vault and are added or rotated in{" "}
              <Link href="/dashboard/settings#services" className="pc-service-row__link">
                Settings
              </Link>
              .
            </p>
            <p className="max-w-prose">
              Access is deny by default: each agent gets its own method and path rules on its page.
              Stopping a service here refuses every call to that service from every agent without
              touching their model calls.
            </p>
          </div>
        </details>
      </div>
    </DashboardShell>
  );
}

function serviceRowStatus(service: ServiceOverview): {
  state: "stopped" | "unreadable" | "connected" | "not-connected";
  label: string;
  signal?: "danger" | "warning" | "ok";
} {
  if (service.stopped === true) return { state: "stopped", label: "Stopped", signal: "danger" };
  if (service.stopped === null) return { state: "unreadable", label: "Stop state unreadable", signal: "warning" };
  if (service.token.state === "unavailable") return { state: "unreadable", label: "Token unreadable", signal: "warning" };
  if (service.token.state === "stored") return { state: "connected", label: "Connected", signal: "ok" };
  return { state: "not-connected", label: "Not connected" };
}

function ServiceRow({ service, failClosed }: { service: ServiceOverview; failClosed: boolean }) {
  const { token, agents, lastHour } = service;
  const status = serviceRowStatus(service);
  const quietNotConnected =
    token.state === "none" &&
    service.stopped === false &&
    agents.state === "ok" &&
    agents.withAccess.length === 0 &&
    lastHour.state === "ok" &&
    lastHour.calls === 0;

  if (quietNotConnected) {
    return (
      <section
        className="pc-service-row pc-service-row--empty"
        data-service-card={service.id}
        data-service-state="not-connected"
        aria-labelledby={`service-${service.id}`}
      >
        <div className="pc-empty-feature-row pc-service-empty-row">
          <div className="pc-empty-feature-row__text">
            <h2 id={`service-${service.id}`} className="pc-service-row__name">
              <ServiceLogo service={service.id} />
              <span>{service.label}</span>
            </h2>
            <span className="pc-service-row__status" data-service-status="not-connected">
              Not connected
            </span>
          </div>
          <Link href="/dashboard/settings#services" className="pc-service-row__action">
            Add token in Settings
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section
      className="pc-service-row"
      data-service-card={service.id}
      data-service-state={status.state}
      aria-labelledby={`service-${service.id}`}
    >
      <div className="pc-service-row__head">
        <h2 id={`service-${service.id}`} className="pc-service-row__name">
          <ServiceLogo service={service.id} />
          <span>{service.label}</span>
        </h2>
        <span
          className="pc-service-row__status"
          data-service-status={status.state}
          data-signal={status.signal}
        >
          {status.label}
        </span>
      </div>

      <ServiceStopControl
        service={service.id}
        serviceLabel={service.label}
        initialStopped={service.stopped}
        failClosed={failClosed}
      />

      <dl className="pc-summary-list pc-service-row__facts">
        <div className="pc-summary-list__row" data-service-token={token.state}>
          <dt className="pc-summary-list__label">Token</dt>
          <dd className="pc-summary-list__value" data-signal={token.state === "unavailable" ? "danger" : undefined}>
            {token.state === "stored" ? (
              <>
                <strong>{token.label?.trim() || "Unnamed"}</strong>, added {token.createdAt.slice(0, 10)}
                {token.count > 1 ? ` (${token.count} stored)` : ""}.{" "}
                <Link href="/dashboard/settings#services" className="pc-service-row__link">
                  Manage in Settings
                </Link>
              </>
            ) : token.state === "none" ? (
              <span role="status">
                No {service.label} token is stored, so every {service.label} call is refused.{" "}
                <Link href="/dashboard/settings#services" className="pc-service-row__link">
                  Add token in Settings
                </Link>
                .
              </span>
            ) : (
              <span role="alert">
                The stored {service.label} token could not be read. This says nothing about whether one is stored.
              </span>
            )}
          </dd>
        </div>

        <div className="pc-summary-list__row" data-service-agents={agents.state}>
          <dt className="pc-summary-list__label">Agents with access</dt>
          <dd className="pc-summary-list__value" data-signal={agents.state === "unavailable" ? "danger" : undefined}>
            {agents.state === "unavailable" ? (
              <span role="alert">Which agents can reach {service.label} could not be read.</span>
            ) : agents.withAccess.length === 0 ? (
              <span data-service-agents-count="0">
                None of your {agents.total} {agents.total === 1 ? "agent" : "agents"} can call {service.label}. Access is
                deny by default; give an agent rules on its own page, under {service.label} access.
              </span>
            ) : (
              <ul className="pc-service-agents" aria-label={`Agents with ${service.label} access`}>
                {agents.withAccess.map((agent) => (
                  <li key={agent.id} className="pc-service-agents__item" data-service-agent={agent.id} data-access={agent.state}>
                    <Link
                      href={`/dashboard/agents/${agent.id}#${isServiceId(service.id) ? SERVICE_DISPLAY[service.id].sectionId : "agent-services"}`}
                      className="pc-service-row__link"
                    >
                      {agent.name}
                    </Link>
                    {agent.state === "malformed" ? (
                      <span className="pc-service-agents__error" role="alert">
                        Rules not valid: every {service.label} call is refused
                      </span>
                    ) : (
                      <span className="pc-service-agents__meta">
                        {agent.rules} {agent.rules === 1 ? "rule" : "rules"}
                        {agent.writes > 0 ? `, ${agent.writes} ${agent.writes === 1 ? "write" : "writes"}` : ", read-only"} ·{" "}
                        {agent.cap ?? defaultHourlyCapFor(service.id)} calls/hour
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </dd>
        </div>

        <div className="pc-summary-list__row" data-service-last-hour={lastHour.state}>
          <dt className="pc-summary-list__label">Last hour</dt>
          <dd className="pc-summary-list__value" data-signal={lastHour.state === "unavailable" ? "danger" : undefined}>
            {lastHour.state === "ok" ? (
              <>
                {lastHour.calls} {lastHour.calls === 1 ? "call" : "calls"}, {lastHour.refused} refused by PassControl.{" "}
                <Link href="/dashboard#activity" className="pc-service-row__link">
                  See activity
                </Link>
              </>
            ) : (
              <span role="alert">The last hour&apos;s {service.label} calls could not be counted.</span>
            )}
          </dd>
        </div>
      </dl>

      <p className="pc-service-row__never max-w-prose" data-service-never>
        {SERVICE_CATALOG[service.id].neverSummary}
      </p>
    </section>
  );
}
