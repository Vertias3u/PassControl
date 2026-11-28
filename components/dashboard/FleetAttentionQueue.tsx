"use client";

import Link from "next/link";
import { AlertTriangle, ArrowUpRight, CheckCircle2 } from "lucide-react";
import { attentionItemTone, type AttentionReason, type FleetAttentionItem } from "@/lib/dashboard-attention";
import { DashboardTimestamp } from "@/components/dashboard/DashboardTime";

export function AttentionReasons({
  reasons,
  className = "pc-attention-reasons",
}: {
  reasons: readonly AttentionReason[];
  className?: string;
}) {
  if (!reasons.length) return null;
  return (
    <div className={className}>
      {reasons.map((reason) => (
        <span key={reason.kind} data-tone={reason.tone} title={reason.detail}>
          {reason.tone === "danger" ? <AlertTriangle aria-hidden="true" /> : null}
          {reason.label}
        </span>
      ))}
    </div>
  );
}

export function FleetAttentionQueue({ items }: { items: FleetAttentionItem[] }) {
  return (
    <section className="pc-attention-queue" aria-labelledby="fleet-attention-heading" data-state={items.length ? "attention" : "clear"}>
      <div className="pc-attention-queue__heading">
        <div>
          <h3 id="fleet-attention-heading">What needs attention</h3>
        </div>
        <span>{items.length ? `${items.length} ranked` : "All clear"}</span>
      </div>
      {items.length === 0 ? (
        <div className="pc-attention-empty" data-state="empty">
          <CheckCircle2 aria-hidden="true" />
          <div><strong>Nothing needs attention.</strong><span>No loaded agent crosses an operational threshold.</span></div>
        </div>
      ) : (
        <ol className="pc-attention-list">
          {/* Three tiers, not two. The row tone read "danger, otherwise
              warning", which labelled a row whose only entry was "Set a
              passport expiry" a warning — nothing is wrong with that agent.
              The severity rule lives in lib/dashboard-attention.ts so a row
              and the headline card cannot disagree about what the queue holds. */}
          {items.map((item, index) => (
            <li key={item.agentId} data-tone={attentionItemTone(item)}>
              <span className="pc-attention-rank">{String(index + 1).padStart(2, "0")}</span>
              <div className="pc-attention-main">
                <div className="pc-attention-agent">
                  <Link href={`/dashboard/agents/${item.agentId}`}>{item.agentName}</Link>
                  <span>{Math.round(item.budgetRatio * 100)}% tighter budget used</span>
                </div>
                <AttentionReasons reasons={item.reasons} />
                <dl>
                  <div>
                    <dt>Projected budget exhaustion</dt>
                    <dd>{item.projectedExhaustionAt ? <DashboardTimestamp value={item.projectedExhaustionAt} kind="short" /> : "No date from recent burn"}</dd>
                  </div>
                  <div>
                    <dt>Last recorded call</dt>
                    <dd>{item.lastSeenAt ? <DashboardTimestamp value={item.lastSeenAt} kind="short" /> : "Outside the 30-day scan"}</dd>
                  </div>
                </dl>
              </div>
              <Link className="pc-attention-open" href={`/dashboard/agents/${item.agentId}`} aria-label={`Open ${item.agentName}`}>
                <ArrowUpRight aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
