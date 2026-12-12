"use client";
// Operator-accountability trail: privileged dashboard mutations recorded in
// public.admin_audit (RLS-scoped to the owner). Read-only; mirrors AuditLogTable.
import { useState } from "react";
import { UserPlus, Power, PlayCircle, KeyRound, RefreshCw, ShieldAlert, ShieldCheck, Activity } from "lucide-react";
import { DashboardTimestamp, useDashboardTime } from "@/components/dashboard/DashboardTime";

export interface AdminAuditRow {
  id: string;
  created_at: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown> | null;
}

type Tone = "info" | "warning" | "danger";
const TONE_HEX: Record<Tone, string> = {
  info: "#22d3ee", // neon cyan (mission-control theme)
  warning: "#f59e0b",
  danger: "#ef4444",
};

// Some actions read differently depending on their payload (suspend vs resume,
// arm vs disarm), so the label/tone/icon are derived from the row, not just the
// action name.
function describe(row: AdminAuditRow): { label: string; Icon: typeof UserPlus; tone: Tone } {
  const m = row.metadata ?? {};
  switch (row.action) {
    case "agent.create":
      return { label: "Agent created", Icon: UserPlus, tone: "info" };
    // The installation credential, not the agent: revoking one key stops only
    // the worker that holds it (Session 05 wording, kept here).
    case "agent.direct_key.create":
      return { label: "Installation key created", Icon: KeyRound, tone: "info" };
    case "agent.direct_key.revoke":
      return { label: "Installation key revoked", Icon: KeyRound, tone: "warning" };
    case "agent.update": {
      const fields = String(m.fields ?? "");
      if (fields === "allowed_scopes") return { label: "Allowed access changed", Icon: ShieldCheck, tone: "info" };
      if (fields.includes("budget_period")) return { label: "Spend limits changed", Icon: ShieldCheck, tone: "info" };
      if (fields.startsWith("budget_")) return { label: "Cumulative caps changed", Icon: ShieldCheck, tone: "info" };
      if (fields === "fallbacks") return { label: "Fallback routes changed", Icon: RefreshCw, tone: "info" };
      if (fields === "passport_pubkey") return { label: "Passport key replaced", Icon: KeyRound, tone: "warning" };
      return { label: "Agent updated", Icon: Activity, tone: "info" };
    }
    case "agent.spending_limit_removed":
      return { label: "Created without a spending limit", Icon: ShieldAlert, tone: "warning" };
    case "agent.break_glass":
      return { label: "Temporary access granted (break glass)", Icon: ShieldAlert, tone: "warning" };
    case "agent.delegation_revoke":
      return { label: m.all === true ? "All delegations revoked" : "Delegation revoked", Icon: Power, tone: "warning" };
    case "agent.session_stop":
      return m.stopped === false
        ? { label: "Session resumed", Icon: PlayCircle, tone: "info" }
        : { label: "Session stopped", Icon: Power, tone: "warning" };
    case "agent.authentication_refused":
      return { label: "Authentication refused: agent suspended", Icon: ShieldAlert, tone: "warning" };
    case "agent.suspend":
      return m.suspended === false
        ? { label: "Agent resumed", Icon: PlayCircle, tone: "info" }
        : { label: "Agent suspended", Icon: Power, tone: "warning" };
    case "provider_key.add":
      return { label: "Provider key added", Icon: KeyRound, tone: "info" };
    case "provider_key.rotate":
      return { label: "Provider key rotated", Icon: RefreshCw, tone: "info" };
    // Named for the consequence, not the mechanic: this is the row an operator
    // looks for when an unexpected upstream account starts getting billed.
    case "provider_key.activate":
      return { label: "Provider key switched", Icon: RefreshCw, tone: "warning" };
    case "provider_key.delete":
      return { label: "Provider key deleted", Icon: KeyRound, tone: "warning" };
    // A policy STATEMENT, and the trail must not let it be read as an
    // enforcement change: nothing was gated, refused, or put on a receipt by
    // this row. `info` tone for the same reason — a warning colour on a line
    // that blocked nothing would be the overclaim the feature exists to avoid.
    case "workspace.key_custody_expectation":
      return m.to === "none" || !m.to
        ? { label: "Key custody expectation cleared", Icon: ShieldCheck, tone: "info" }
        : { label: `Key custody expectation stated: ${String(m.to)}`, Icon: ShieldCheck, tone: "info" };
    case "killswitch.master":
      return m.on === true
        ? { label: "Master kill ARMED", Icon: ShieldAlert, tone: "danger" }
        : { label: "Master kill disarmed", Icon: ShieldCheck, tone: "info" };
    default:
      return { label: row.action, Icon: Activity, tone: "info" };
  }
}

// Human-readable context from the metadata/target, minus the fields already
// folded into the label.
function details(row: AdminAuditRow, agentNames: Readonly<Record<string, string>>): string {
  const m = { ...(row.metadata ?? {}) } as Record<string, unknown>;
  if (row.action === "agent.suspend") delete m.suspended;
  if (row.action === "killswitch.master") delete m.on;
  if (row.action === "workspace.key_custody_expectation") delete m.to;
  if (row.action === "agent.update" && typeof m.fields === "string" && m.fields !== "passport_pubkey") delete m.fields;
  const parts = Object.entries(m).map(([k, v]) => `${k}: ${String(v)}`);
  if (row.target_id) {
    // The agent's CURRENT name, resolved here; the stored row keeps only the id,
    // which stays visible so the row can still be matched against the log.
    const name = row.target_type === "agent" ? agentNames[row.target_id] : undefined;
    parts.unshift(
      name
        ? `${name} (agent ${row.target_id.slice(0, 8)}…)`
        : `${row.target_type ?? "target"} ${row.target_id.slice(0, 12)}…`
    );
  }
  return parts.join(" · ") || "—";
}

export function AdminAuditTable({
  rows,
  agentNames = {},
}: {
  rows: AdminAuditRow[];
  /** Current agent names by id, from the same page read as the call history. */
  agentNames?: Readonly<Record<string, string>>;
}) {
  const [filter, setFilter] = useState("");
  const q = filter.toLowerCase();
  const shown = rows.filter((r) =>
    !q ? true : [describe(r).label, r.action, details(r, agentNames)].some((f) => f.toLowerCase().includes(q))
  );
  const { zoneLabel } = useDashboardTime();

  if (rows.length === 0) {
    return <p className="muted" data-state="empty">No admin actions recorded yet.</p>;
  }

  return (
    <div className="grid min-w-0 grid-cols-1">
      <input
        className="w-full min-w-0 max-w-[480px]"
        placeholder="Filter by action / agent name / detail…"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {shown.length === 0 ? (
        <div className="pc-table-empty">
          <span>No operator actions match this filter.</span>
          <button type="button" className="ghost" onClick={() => setFilter("")}>Clear filter</button>
        </div>
      ) : (
        <div className="pc-table-scroll">
          <table className="pc-audit-table">
            <thead>
              <tr>
                <th>Time · {zoneLabel}</th>
                <th>Action</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const { label, Icon, tone } = describe(r);
                const color = TONE_HEX[tone];
                return (
                  <tr key={r.id}>
                    <td className="muted">
                      <DashboardTimestamp value={r.created_at} />
                    </td>
                    <td>
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold"
                        style={{ color, background: `${color}26` }}
                      >
                        <Icon className="h-3 w-3" />
                        {label}
                      </span>
                    </td>
                    <td className="mono">{details(r, agentNames)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
