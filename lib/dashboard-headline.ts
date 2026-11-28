// The home page title: one honest answer to "does anything need me".
//
// It counts what asks for the owner's attention: each engaged stop, each
// approval waiting for a yes or no, and each agent whose worst attention reason
// is a warning or worse. Housekeeping (no expiry set, gone quiet) stays in the
// queue below but is not "something needs you", or the title teaches people to
// ignore it. A source that could not be read is never reported as quiet.
import { attentionItemTone, type FleetAttentionItem } from "@/lib/dashboard-attention";

export interface HomeHeadlineInput {
  /** The raw stop flags; null when unreadable. */
  stop: { platform: boolean | null; tenant: boolean | null };
  /** Approvals waiting for an answer; null when the queue could not be read. */
  pendingApprovals: number | null;
  attention: readonly FleetAttentionItem[];
  agentsAvailable: boolean;
  logsAvailable: boolean;
}

export function homeHeadline(input: HomeHeadlineInput): string {
  const count =
    (input.stop.platform === true ? 1 : 0) +
    (input.stop.tenant === true ? 1 : 0) +
    (input.pendingApprovals ?? 0) +
    input.attention.filter((item) => attentionItemTone(item) !== "neutral").length;
  const unread =
    input.stop.platform === null ||
    input.stop.tenant === null ||
    input.pendingApprovals === null ||
    !input.agentsAvailable ||
    !input.logsAvailable;
  const things = count === 1 ? "1 thing needs your attention" : `${count} things need your attention`;
  if (unread) {
    return count === 0
      ? "Could not check whether anything needs your attention."
      : `${things}, and the rest could not be checked.`;
  }
  // "All clear", not "Nothing needs you": the old line read as "you are not needed" (owner, 2026-11-26).
  // "Within their limits" holds: an agent at or near its budget is a warning reason, so it is counted.
  return count === 0 ? "All clear. Your agents are within their limits." : `${things}.`;
}

export interface HomeStatusLineInput {
  /** The raw stop flags; null when unreadable. */
  stop: { platform: boolean | null; tenant: boolean | null };
  /** Approvals waiting for an answer; null when the queue could not be read. */
  pendingApprovals: number | null;
  /** Count of agents with warning or danger attention items (excluding housekeeping). */
  urgentAgents: number;
  activeAgents: number;
  totalAgents: number;
  agentsAvailable: boolean;
  logsAvailable: boolean;
}

/**
 * One-line operational status under the home title answering "is anything wrong
 * with my agents right now?". Reports active stops, waiting approvals, and
 * urgent agent alerts first; never claims all clear while any live check failed.
 */
export function homeStatusLine(input: HomeStatusLineInput): string {
  const issues: string[] = [];
  if (input.stop.platform === true) issues.push("platform stop is on");
  if (input.stop.tenant === true) issues.push("fleet kill switch is armed");
  if (input.pendingApprovals !== null && input.pendingApprovals > 0) {
    issues.push(
      input.pendingApprovals === 1
        ? "1 approval waiting"
        : `${input.pendingApprovals} approvals waiting`,
    );
  }
  if (input.urgentAgents > 0) {
    issues.push(
      input.urgentAgents === 1
        ? "1 agent needs attention"
        : `${input.urgentAgents} agents need attention`,
    );
  }

  const unread =
    input.stop.platform === null ||
    input.stop.tenant === null ||
    input.pendingApprovals === null ||
    !input.agentsAvailable ||
    !input.logsAvailable;

  if (issues.length > 0) {
    const joined = issues.join(" · ");
    const sentence = `${joined[0]!.toUpperCase()}${joined.slice(1)}`;
    return unread ? `${sentence} · some live checks could not be read.` : `${sentence}.`;
  }

  if (unread) {
    return "Some live fleet checks could not be read — inspect the sections below.";
  }

  if (input.totalAgents === 0) {
    return "No agents connected yet · kill switch disarmed · no approvals waiting.";
  }

  return `${input.activeAgents} of ${input.totalAgents} agent${input.totalAgents === 1 ? "" : "s"} active · kill switch disarmed · no approvals waiting.`;
}
