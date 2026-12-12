import { PASSPORT_RETIRED_MESSAGE } from "./challenge-errors.mjs";

// Import reporting is shared as a tiny pure module so the CLI's terminal
// branch is tested as behaviour, not merely as a source-text string. In
// particular, a file whose agents were all REFUSED must never print the
// reassuring message reserved for a workspace that already owns every agent.

export function noAgentCreateMessage(agents) {
  const rejected = Array.isArray(agents?.rejected) ? agents.rejected.length : 0;
  const skipped = Array.isArray(agents?.skipped) ? agents.skipped.length : 0;

  if (rejected > 0) {
    return `Nothing was created. ${rejected} agent(s) were refused; review the reasons above before retrying.`;
  }
  if (skipped > 0) {
    return "Nothing to create. The workspace already holds every agent in this file.";
  }
  return "Nothing to create.";
}

export function importCompletionMessage(report) {
  const created = Array.isArray(report?.agents?.created) ? report.agents.created.length : 0;
  return report?.complete === false
    ? `Import completed partially: ${created} agent(s) created; review the refused entries above.`
    : `Created ${created} agent(s).`;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Server-supplied text with control characters (terminal escapes) removed. */
export function terminalSafe(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** Pure terminal copy; results are in the server's passports_to_reattach order. */
export function passportReattachmentLines(report, results, { preview = false, dashboardOrigin } = {}) {
  // Absence is the older-server contract, including its previews.
  if (!Array.isArray(report?.passports_to_reattach)) return [];
  if (preview) {
    if (report.agents?.create > 0) {
      return ["Restored agents will need their passport re-attached; this CLI will try using private keys held on this machine after import."];
    }
    const waiting = report.passports_to_reattach.length;
    return waiting > 0
      ? [`${waiting} passport(s) can be re-attached; this CLI will try using private keys held on this machine.`]
      : [];
  }
  const entries = report.passports_to_reattach.filter((e) => e !== null && typeof e === "object");
  if (entries.length === 0) return [];
  const attached = entries.filter((_, i) => results[i]?.attached === true).length;
  const lines = [`Re-attached ${attached} of ${entries.length} passport(s).`];
  entries.forEach((entry, i) => {
    if (results[i]?.attached === true) return;
    const code = results[i]?.code ?? "attach_failed";
    const reason = code === "key_unavailable" ? "private key unavailable on this machine" : code;
    const name = terminalSafe(entry.name);
    if (code === "passport_algorithm_retired") {
      lines.push(`${name} — ${PASSPORT_RETIRED_MESSAGE}`);
      return;
    }
    // A link only for an id that is a real UUID: a server-chosen id must not shape a path.
    lines.push(UUID_SHAPE.test(String(entry.id))
      ? `${name} — restored without a passport (${reason}). Re-attach it from the agent's page in the dashboard: ${dashboardOrigin}/dashboard/agents/${entry.id}`
      : `${name} — restored without a passport (${reason}).`);
  });
  return lines;
}
