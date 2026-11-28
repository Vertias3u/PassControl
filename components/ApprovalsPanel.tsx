"use client";
// "Ask me first": the open questions, with an answer button on each.
//
// What the owner reads here is what they approve: the method and path the
// gateway will send and the start of the body. Everything shown is agent-
// chosen text, rendered as text by React, never as markup.
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, ChevronDown, RefreshCw, X } from "lucide-react";

import { clearInjectionTaint } from "@/app/dashboard/agents/[id]/injection-actions";
import { useHydratedNow } from "@/components/dashboard/useHydratedNow";
import { HELD_INCOMPLETE, HELD_TAINTED, HELD_UNKNOWN } from "@/lib/injection-hold";
import { decideApprovalAction, type DecideResult } from "@/app/dashboard/approvals/actions";

export interface PendingApprovalView {
  id: string;
  agentId: string;
  agentName: string;
  serviceLabel: string;
  method: string;
  path: string;
  preview: string;
  createdAt: number;
  onTelegram: boolean;
  /** A tool on the agent's machine (Claude Code or Codex), held by the sidecar rather than the gateway. */
  tool?: boolean;
  hold?: "tainted" | "unchecked" | "cleared" | "unknown" | null;
}

export type Outcome = { ok: boolean; text: string };

/**
 * What the page says once the owner has answered. A service call waits in the gateway
 * and goes on the agent's next try; a Claude Code tool waits in the sidecar, which runs
 * it on seeing the yes, but only while Claude Code is still waiting for it.
 */
export function approvalOutcome(result: DecideResult, tool: boolean): Outcome {
  if ("error" in result) return { ok: false, text: result.error };
  if (result.state === "approved") {
    return { ok: true, text: tool ? "Approved. If the agent is still waiting, the tool runs now, once." : "Approved. The agent's next try sends it, once." };
  }
  if (result.state === "denied") return { ok: true, text: tool ? "Denied. The tool is refused." : "Denied. The agent's retries are refused." };
  return { ok: false, text: "Already answered somewhere else, or expired." };
}

/**
 * Split waiting items from already-answered ones and sort each group newest first.
 * Waiting items always come first; confirmed answers move to the quieter section below.
 */
export function partitionApprovals(
  items: PendingApprovalView[],
  outcomes: Record<string, Outcome> = {},
): { waiting: PendingApprovalView[]; answered: PendingApprovalView[] } {
  const waiting: PendingApprovalView[] = [];
  const answered: PendingApprovalView[] = [];
  for (const item of items) {
    if (outcomes[item.id]?.ok) answered.push(item);
    else waiting.push(item);
  }
  const newestFirst = (a: PendingApprovalView, b: PendingApprovalView) => b.createdAt - a.createdAt;
  waiting.sort(newestFirst);
  answered.sort(newestFirst);
  return { waiting, answered };
}

function ago(createdAt: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - createdAt) / 60_000));
  return minutes < 1 ? "just now" : minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
}

export function ApprovalsPanel({ items }: { items: PendingApprovalView[] | null }) {
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [clearErrors, setClearErrors] = useState<Record<string, string>>({});
  const [pending, start] = useTransition();
  // After mount only: a server sample and a browser one a second later can round to
  // different minutes, and a mismatch left Approve and Deny dead on the first click.
  const now = useHydratedNow();

  if (items === null) {
    return (
      <p className="pc-inline-notice is-danger max-w-prose" role="alert" data-approvals="unavailable">
        The waiting requests could not be read. Calls under an “Ask me first” rule are refused until
        they can be; try again shortly.
      </p>
    );
  }

  const answer = (id: string, decision: "approved" | "denied", tool: boolean) =>
    start(async () => {
      const outcome = approvalOutcome(await decideApprovalAction(id, decision), tool);
      setOutcomes((current) => ({ ...current, [id]: outcome }));
    });

  const clear = (item: PendingApprovalView) =>
    start(async () => {
      const result = await clearInjectionTaint(item.agentId);
      setClearErrors((current) => ({ ...current, [item.id]: result.error ?? "" }));
      if (!result.error) router.refresh();
    });

  const { waiting, answered } = partitionApprovals(items, outcomes);

  const renderRow = (item: PendingApprovalView, isAnswered: boolean) => {
    const outcome = outcomes[item.id];
    const holdClass =
      item.hold === "tainted" || item.hold === "unchecked"
        ? "pc-inline-notice is-warning"
        : "pc-inline-notice";

    return (
      <li
        key={item.id}
        className={`pc-approval pc-approval-row${isAnswered ? " pc-approval-row--answered" : ""}`}
        data-approval={item.id}
        data-hold={item.hold ?? undefined}
        data-state={outcome ? (outcome.ok ? "answered" : "error") : "pending"}
      >
        <div className="pc-approval-row__head">
          <p className="pc-approval-row__who">
            <a href={`/dashboard/agents/${encodeURIComponent(item.agentId)}`}>{item.agentName}</a>{" "}
            <span className="pc-approval-row__what">asks to call {item.serviceLabel}</span>
          </p>
          <span className="pc-approval-row__when">
            {now === null ? "Waiting" : ago(item.createdAt, now)}
            {item.onTelegram ? " · also asked on Telegram" : ""}
          </span>
        </div>

        <code className="pc-approval-row__code" data-approval-request>
          {item.method} {item.path}
        </code>

        {item.preview ? (
          <pre className="pc-approval-row__preview" data-approval-preview>
            {item.preview}
          </pre>
        ) : null}

        {item.hold ? (
          <p className={`${holdClass} max-w-prose`}>
            {item.hold === "cleared"
              ? "Held by the injection guard when it was asked. The hold has since been cleared; this request still waits for Approve or Deny."
              : item.hold === "tainted"
                ? HELD_TAINTED
                : item.hold === "unchecked"
                  ? HELD_INCOMPLETE
                  : HELD_UNKNOWN}
          </p>
        ) : null}

        {!isAnswered && (item.hold === "tainted" || item.hold === "unchecked") ? (
          <div className="grid gap-2">
            <button
              type="button"
              className="ghost justify-self-start"
              disabled={!mounted || pending}
              onClick={() => clear(item)}
              data-action="clear-hold"
            >
              Clear the hold
            </button>
            <p className="max-w-prose text-sm text-muted-foreground">
              Clearing ends the hold for the agent’s next actions; this request still waits for Approve or Deny.
            </p>
            {clearErrors[item.id] ? (
              <p className="pc-approval__outcome pc-inline-notice is-danger max-w-prose" role="status">
                {clearErrors[item.id]}
              </p>
            ) : null}
          </div>
        ) : null}

        {outcome ? (
          <p
            className={`pc-approval__outcome max-w-prose ${outcome.ok ? "pc-inline-notice is-success" : "pc-inline-notice is-danger"}`}
            role="status"
          >
            {outcome.text}
          </p>
        ) : (
          <div className="pc-approval-row__actions">
            <button
              type="button"
              className="inline-flex items-center gap-1.5"
              disabled={!mounted || pending}
              onClick={() => answer(item.id, "approved", item.tool === true)}
              data-action="approve"
            >
              <Check aria-hidden="true" className="size-4" /> Approve
            </button>
            <button
              type="button"
              className="ghost inline-flex items-center gap-1.5"
              disabled={!mounted || pending}
              onClick={() => answer(item.id, "denied", item.tool === true)}
              data-action="deny"
            >
              <X aria-hidden="true" className="size-4" /> Deny
            </button>
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="grid gap-7" data-approvals={waiting.length === 0 ? "empty" : "pending"}>
      <section className="pc-agent-group" aria-label="Waiting requests" data-approvals-section="waiting">
        <div className="pc-approvals-bar pb-3">
          <p className="pc-approvals-lead max-w-prose">
            {waiting.length === 0
              ? "Nothing is waiting for you."
              : `${waiting.length} ${waiting.length === 1 ? "request is" : "requests are"} waiting for you.`}
          </p>
          <button
            type="button"
            className="ghost inline-flex items-center gap-2"
            onClick={() => router.refresh()}
            data-action="refresh-approvals"
          >
            <RefreshCw aria-hidden="true" className="size-4" /> Refresh
          </button>
        </div>

        {waiting.length === 0 ? (
          <p className="pc-approvals-note max-w-prose">
            Questions also go to your alert destination in{" "}
            <a href="/dashboard/settings#settings-alerts">Settings</a> (on Telegram, with Approve and Deny buttons).
          </p>
        ) : (
          <ul className="pc-approval-list" aria-label="Requests waiting for approval">
            {waiting.map((item) => renderRow(item, false))}
          </ul>
        )}
      </section>

      {answered.length > 0 ? (
        <section className="pc-agent-group" aria-label="Answered requests" data-approvals-section="history">
          <details className="pc-section pc-disclosure pc-disclosure--inline pc-disclosure--help" open>
            <summary className="pc-disclosure__summary">
              <span className="pc-disclosure__text">
                <strong>Answered ({answered.length})</strong>
              </span>
              <ChevronDown aria-hidden="true" className="pc-disclosure__chevron" />
            </summary>
            <div className="pc-section__body">
              <ul className="pc-approval-list" aria-label="Answered requests">
                {answered.map((item) => renderRow(item, true))}
              </ul>
            </div>
          </details>
        </section>
      ) : null}

      <details className="pc-section pc-disclosure pc-disclosure--inline pc-disclosure--help" data-approvals-help>
        <summary className="pc-disclosure__summary">
          <span className="pc-disclosure__text">
            <strong>How it works</strong>
          </span>
          <ChevronDown aria-hidden="true" className="pc-disclosure__chevron" />
        </summary>
        <div className="pc-section__body grid gap-3 text-sm leading-6 text-muted-foreground">
          <p className="max-w-prose">
            Requests held by a rule set to “Ask me first” or by the injection guard wait here for
            your answer. Approving sends that exact request once; denying refuses it every time the
            agent retries.
          </p>
          <p className="max-w-prose">
            To be asked before an agent acts, open the agent, find its service access (GitHub,
            Discord, Notion, Telegram…) and tick <strong>Ask me first before each write</strong>, or
            tick “Ask me first” on one custom rule. Questions also go to your alert destination in
            Settings: on Telegram with Approve and Deny buttons.
          </p>
        </div>
      </details>
    </div>
  );
}
