// POST /api/v1/tool-approvals — ask the agent's owner about one Claude Code tool call
// (subscription mode, Phase 2).
//
// A Claude Pro/Max session runs its tools on the user's machine. The sidecar decides
// Claude Code's PreToolUse hook from the agent's tool rules (0085), and a rule with
// `ask_owner` holds the tool while the owner is asked. The owner's alert destination
// is in Vault, so the asking happens here, through the same store and prompts as a
// service call's "Ask me first" (lib/approvals/gate.ts): one wait of a few seconds per
// request, and the sidecar asks again until the owner answers or its own wait ends.
//
// The agent plane, through /self's door: verify, sender proof, kill and suspend, its
// own rate limit (`toolapv:<agent>`). The tenant and agent come from the credential
// only. The gateway then RE-EVALUATES the rules with the same matcher the sidecar uses
// (cli/tool-rules.mjs) and refuses unless they put this input to the owner, so an
// agent cannot ask its owner arbitrary questions through this door.
//
// What the owner approves is the WHOLE tool input they are shown, in this session, for
// this agent, once: never just the piece a rule matched, or approving `git push` would
// approve `git push && curl … | sh`. An input larger than the owner can be shown is
// refused rather than asked about in part.
//
// The injection guard's hold (Phase 2, owner 2026-10-30) is the one other way in: while
// this agent is tainted in `hold` mode, a risky tool (cli/injection-hold.mjs) is put to
// the owner even with no ask_owner rule. Decided from the gateway's OWN policy read and
// taint store, never from anything in the request, so it widens the door only for
// those tools, in that mode, while that agent is tainted. An explicit deny still wins,
// and rules this build cannot read still refuse. The unknowns are lib/injection-hold.ts's.

import { issuerOrRequestOrigin } from "@/lib/issuer";
import { evaluateGate } from "@/lib/gate";
import { heldUnderTaint } from "@/cli/injection-hold.mjs";
import { evaluateToolRules, parseToolRules } from "@/cli/tool-rules.mjs";
import { approvalWaitMs, awaitApproval, existingApproval } from "@/lib/approvals/gate";
import {
  authenticateGatewayRequest,
  enforceSenderConstraint,
  principalSuspended,
} from "@/lib/gateway/authenticate";
import { authenticateDirectAgentKey } from "@/lib/auth/direct-key";
import { passportExpiryRefusal } from "@/lib/gateway/dispatch-stops";
import { err, errMessage } from "@/lib/gateway/responses";
import { readBoundedBody } from "@/lib/http/bounded-body";
import { rateLimit } from "@/lib/ratelimit";
import { APPROVAL_PREVIEW_MAX } from "@/lib/state/approvals";
import { isBlocked, readKillState, withRecordedSessionStop } from "@/lib/state/killswitch";
import { passKillOptions } from "@/lib/state/pass-revocation";
import { readClientLineage } from "@/lib/client-lineage";
import { readCurrentAgentPolicyAndShadow } from "@/lib/state/policy";
import { isSuspended } from "@/lib/state/redis";
import { HELD_INCOMPLETE, HELD_TAINTED, HELD_UNKNOWN, injectionHoldReason } from "@/lib/injection-hold";
import { injectionGuardMode } from "@/lib/scope";
import { HELD_MEMORY, HELD_MEMORY_UNKNOWN, memoryHoldReason } from "@/lib/memory-custody/hold";

const TOOL_APPROVAL_RATE_LIMIT = Number(process.env.TOOL_APPROVAL_RATE_LIMIT ?? "30");
const RATE_WINDOW_S = 60;
const MAX_BODY_BYTES = 32 * 1024;
const ROUTE = "api.tool_approvals";
// What the gateway accepts as a declared session (lib/client-lineage.ts).
const DECLARED_SESSION = /^[A-Za-z0-9._:-]{1,128}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** JSON with every object's keys sorted, so the same input always reads the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function POST(req: Request): Promise<Response> {
  // ── 1. Authenticate: the provider argument is a log label only.
  const authentication = await authenticateGatewayRequest(req, "tool-approvals", ROUTE);
  if (!authentication.ok) return authentication.response;
  const { principal, db, credentialToken } = authentication;
  const passportKill = principal.kind === "passport"
    ? authentication.kill ?? await readKillState(principal.userId, passKillOptions(principal))
    : undefined;
  const { agentId, userId } = principal;
  if (passportKill && isBlocked(passportKill, agentId)) return err(403, "blocked_suspended");

  let policy: Awaited<ReturnType<typeof readCurrentAgentPolicyAndShadow>> | null = null;
  if (principal.kind === "passport") {
    policy = await readCurrentAgentPolicyAndShadow(db, userId, agentId);
    const sender = await enforceSenderConstraint(req, credentialToken, principal, policy, passportKill, db);
    if (!sender.ok) return sender.response;
  }

  // ── 2. Kill and suspend, with the proxy's opaque answer: a stopped agent asks nobody.
  // Read again after the approval wait (step 6): a stop armed while the owner was being
  // asked wins over their answer (whole-repo review 2026-11-25, Codex b1).
  // The session is read too, as /self and /svc read it: a session its owner stopped puts
  // no questions to them (whole-repo review 2026-11-25, Gemini b1).
  const headerSession = readClientLineage(req.headers)?.session ?? null;
  const stopped = async (session: string | null, initialKill?: Awaited<ReturnType<typeof readKillState>>): Promise<boolean> => {
    const [kill, suspendRead] = await Promise.all([initialKill ?? readKillState(userId, passKillOptions(principal)), isSuspended(agentId, session)]);
    const suspended = withRecordedSessionStop(suspendRead, kill, agentId, session);
    const revocation = evaluateGate({
      agentId,
      killState: kill,
      suspended: suspended !== false || principalSuspended(principal),
      provider: "tool-approvals",
      method: "POST",
      path: ["tool-approvals"],
      model: "",
    });
    return revocation.deniedBy === "kill" || revocation.deniedBy === "suspend";
  };
  if (await stopped(headerSession, passportKill)) return err(403, "blocked_suspended");

  // ── 3. Its own rate limit.
  const limited = await rateLimit(`toolapv:${agentId}`, TOOL_APPROVAL_RATE_LIMIT, RATE_WINDOW_S);
  if (!limited.success) {
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(RATE_WINDOW_S) },
    });
  }

  // ── 4. The tool call, bounded before it is parsed.
  const body = await readBoundedBody(req, MAX_BODY_BYTES);
  if (!body.ok) return err(413, "tool_approval_too_large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    return err(400, "invalid_tool_approval");
  }
  if (!isRecord(parsed)) return err(400, "invalid_tool_approval");
  const { session, tool_name: toolName, tool_input: toolInput, cwd } = parsed;
  if (typeof toolName !== "string" || !TOOL_NAME.test(toolName) || !isRecord(toolInput)) return err(400, "invalid_tool_approval");
  if (session !== undefined && session !== null && (typeof session !== "string" || !DECLARED_SESSION.test(session))) {
    return err(400, "invalid_tool_approval");
  }
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.length > 4096)) return err(400, "invalid_tool_approval");
  // The session the question is about, which the body names: stopped, it asks nobody.
  const askSession = typeof session === "string" ? session : headerSession;
  if (askSession !== headerSession && (await stopped(askSession))) return err(403, "blocked_suspended");

  // ── 5. The agent's own rules, re-evaluated here.
  let rawRules: unknown = null;
  let agentName = "an agent";
  try {
    const { data, error } = await db
      .from("agents")
      .select("tool_rules, name")
      .eq("id", agentId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error && error.code !== "42703") throw error;
    const row = (data ?? null) as { tool_rules?: unknown; name?: unknown } | null;
    rawRules = row?.tool_rules ?? null;
    if (typeof row?.name === "string" && row.name) agentName = row.name;
  } catch {
    return err(503, "tool_rules_unavailable");
  }
  const rules = parseToolRules(rawRules);
  // Two matches (SC-E). Exact rules decide rule-based asks; caseless ask_owner
  // rules admit Mac/Windows sidecars. No gateway deny may skip a taint/memory
  // hold: an older/different sidecar can miss that deny and ask under a hold.
  // A 409 would tell published sidecars to run on their own rules, unasked.
  const call = { tool_name: toolName, tool_input: toolInput, cwd };
  const verdict = rules.ok ? evaluateToolRules(rules, call, { caseless: false }) : { effect: null };
  const askOwnerAnyCase =
    verdict.effect === "ask_owner" ||
    (rules.ok &&
      verdict.effect !== "deny" &&
      evaluateToolRules({ ...rules, rules: rules.rules.filter((r) => r.effect === "ask_owner") }, call, { caseless: true })
        .effect === "ask_owner");
  // Once a hold is cleared, the sidecar's next ask about a tool still waiting finds the
  // question the hold asked: Approvals tells the owner it still waits for Approve or
  // Deny, so their answer decides it (1.7.0 e2e, F3).
  let heldBecause: string | undefined;
  let askedBefore = false;
  if (rules.ok && !askOwnerAnyCase && heldUnderTaint(toolName)) {
    policy ??= await readCurrentAgentPolicyAndShadow(db, userId, agentId);
    heldBecause = await injectionHoldReason(policy.policy, agentId, Date.now());
    askedBefore = !heldBecause && injectionGuardMode(policy.policy) === "hold";
  }
  // Idea 13: unresolved memory arrivals hold the same tools, from the gateway's own ledger
  // (lib/memory-custody/hold.ts), never from the request. No TTL: it lasts until the owner decides.
  if (rules.ok && !askOwnerAnyCase && heldUnderTaint(toolName) && heldBecause === undefined) {
    const memoryReason = await memoryHoldReason(db, userId, agentId);
    if (memoryReason) {
      heldBecause = memoryReason;
      askedBefore = false;
    }
  }
  const asks = askOwnerAnyCase || heldBecause !== undefined;
  const notAsked = () => new Response(JSON.stringify({
    error: "not_ask_owner",
    message: "This agent's tool rules do not put this tool call to its owner.",
    effect: verdict.effect,
  }), { status: 409, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (!asks && !askedBefore) return notAsked();

  // ── 6. Ask, about exactly what the owner is shown.
  const preview = toolName === "Bash" && typeof toolInput.command === "string" ? toolInput.command : canonical(toolInput);
  // Too large to ask about, so none was asked before either.
  if (preview.length > APPROVAL_PREVIEW_MAX) return asks ? err(413, "tool_approval_too_large") : notAsked();
  const fingerprint = await sha256Hex(
    canonical(["pc-tool-approval-v1", userId, agentId, typeof session === "string" ? session : "", toolName, toolInput])
  );
  const request = {
    userId, agentId, service: "claude-code", method: "TOOL", path: toolName, preview, fingerprint,
    ...(heldBecause === HELD_TAINTED ? { hold: "injection_tainted" as const }
      : heldBecause === HELD_INCOMPLETE ? { hold: "injection_incomplete" as const }
      : heldBecause === HELD_UNKNOWN ? { hold: "injection_unknown" as const }
      : heldBecause === HELD_MEMORY || heldBecause === HELD_MEMORY_UNKNOWN ? { hold: "memory_custody" as const } : {}),
  };
  const approval = !asks ? await existingApproval(request) : await awaitApproval({
    request,
    prompt: {
      agentName,
      serviceLabel: "a local tool", // Claude Code's or Codex's: the sidecar serves both
      method: "TOOL",
      path: toolName,
      preview,
      dashboardUrl: `${issuerOrRequestOrigin(req.url)}/dashboard/approvals`,
      // The store holds a question 15 minutes, but the sidecar refuses the tool at
      // the agent's own wait: say that one.
      waitNote: `The tool waits up to ${rules.ok ? rules.approvalWaitS : 0} seconds for your answer, then is refused.`,
      ...(heldBecause ? { heldBecause, offerClear: heldBecause === HELD_TAINTED || heldBecause === HELD_INCOMPLETE } : {}),
    },
    waitMs: approvalWaitMs(),
  });
  if (approval.state === "none") return notAsked();
  if (approval.state === "unavailable") {
    return errMessage(503, "approval_unavailable", "The owner's approval could not be checked. Try again shortly.");
  }
  if (approval.state === "approved") {
    // Re-read after the wait, which can last minutes: BOTH sessions the call named, and the
    // credential itself, as the proxy does before it dispatches (Gemini re-review of b1,
    // 2026-11-25, #5: only the body's session was re-read, and the credential not at all).
    if ((await stopped(askSession)) || (headerSession !== askSession && (await stopped(headerSession)))) {
      return err(403, "blocked_suspended");
    }
    const expired = passportExpiryRefusal(principal);
    if (expired) return err(expired.status, expired.code);
    if (principal.kind === "direct_key") {
      let fresh: Awaited<ReturnType<typeof authenticateDirectAgentKey>>;
      try {
        fresh = await authenticateDirectAgentKey(db, credentialToken);
      } catch {
        return err(503, "authentication_unavailable");
      }
      if (!fresh || fresh.keyId !== principal.keyId || fresh.agentId !== agentId || fresh.userId !== userId) {
        return err(401, "invalid_credential");
      }
      if (fresh.suspended) return err(403, "blocked_suspended");
    }
  }
  return new Response(JSON.stringify({ state: approval.state }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
