import { loopbackInstanceOrigin } from "@/cli/artifact-jwks.mjs";
import { decodePqArtifact } from "@/cli/pq-artifact-verification.mjs";
// Turning a verified receipt — or a failed verification — into words a stranger
// can act on.
//
// Pure by design: no React, no DOM, no network. Everything here is a judgement
// about wording, and the judgements are the part worth testing.
//
// The audience is the thing to keep in mind. This is not the Control Tower. The
// reader is a client's finance manager, a supplier's ops person, an auditor —
// someone handed a receipt who has no account here and no reason to get one. So
// the departures board's vocabulary ("CLEARED", "NO VISA") is deliberately NOT
// reused: it is exactly right for an operator watching their own fleet and
// meaningless to someone reading a single receipt from a company they are
// checking up on. The TONE mapping is shared; the words are not.
import type { DepartureTone } from "@/lib/departures";
import { MICROCENTS_PER_CENT } from "@/lib/pricing";
import { acceptCompactSignature, malformedSignatureStep, RECEIPT_VERSION, UPGRADE_DOCS, type ArtifactVersion } from "@/cli/artifact-policy.mjs";
import { familyLabel } from "@/lib/injection-labels";
import {
  AGENT_TOKEN_TYP,
  RECEIPT_TYP,
  type ReceiptClaims,
  type VerifyFailure,
  type VerifyStepName,
} from "@/sdk/verify";

/**
 * Why a failure happened, in the only two categories that matter to a reader.
 *
 * `forged` — a statement about the artifact. Something is wrong with it.
 * `unchecked` — a statement about US. We could not complete the check, which is
 *   NOT a claim that the receipt is bad. Conflating the two either slanders a
 *   genuine receipt or launders a forged one, and both are worse than saying
 *   "we don't know".
 */
export type FailureKind = "forged" | "unchecked";

export interface FailurePresentation {
  title: string;
  body: string;
  kind: FailureKind;
  docs?: string;
}

/** Every reason sdk/verify.ts can return. Kept exhaustive by tests/receipt-view.test.ts. */
export const ALL_FAILURES = [
  "claims",
  "malformed",
  "untrusted_issuer",
  "unknown_key",
  "bad_signature",
  "wrong_type",
  "unsupported_version",
  "jwks_unreachable",
  "expired",
  "wrong_audience",
  "revoked",
  "status_unavailable",
  "root_not_pinned",
  "archive_proof_required",
  "archive_unavailable",
  "legacy_after_cutover",
] as const satisfies readonly VerifyFailure[];

const FAILURES: Record<VerifyFailure, FailurePresentation> = {
  algorithm_downgrade: { kind: "forged", title: "Signature algorithm downgraded.", body: "A legacy signature follows a post-quantum signature." },
  lattice_signatures_refused: { kind: "unchecked", title: "Lattice signatures are refused.", body: "Emergency verification policy refused this signature." },
  root_not_pinned: {
    kind: "unchecked",
    title: "This issuer needs a trusted root thumbprint.",
    body: "Enter the issuer’s post-quantum root thumbprint from a source you already trust.",
  },
  archive_proof_required: {
    kind: "unchecked",
    title: "This signature requires an archive proof.",
    body: "The verifier requires archive inclusion to authenticate this Ed25519 signature.",
  },
  archive_unavailable: {
    kind: "unchecked",
    title: "The archive cutover could not be verified.",
    body: "The verifier needs an authenticated archive seal from the issuer to check when this signing algorithm was retired.",
  },
  legacy_after_cutover: {
    kind: "forged",
    title: "The signing algorithm was retired before this artifact was issued.",
    body: "The issuer must sign artifacts with a post-quantum key after cutover.",
  },
  claims: {
    kind: "forged",
    title: "This artifact's signed claims contradict each other.",
    body: "The signature is genuine, and the receipt has missing or conflicting claims. Do not rely on it.",
  },
  bad_signature: {
    kind: "forged",
    title: "This receipt has been altered.",
    body:
      "The signature does not match the contents. Either something in the receipt was changed after it was signed, or it was never signed by the issuer it names. Do not rely on anything it says.",
  },
  // Still "forged" — the reader's action is the same as for a bad signature:
  // nothing here has been checked, so rely on none of it. But the WORDS must
  // not convict. Two different things land on this reason: a receipt signed by
  // someone who is not this issuer, and a genuine receipt whose signing key the
  // issuer has withdrawn. Nothing available to a verifier tells them apart, so
  // the copy says what is known and stops there.
  unknown_key: {
    kind: "forged",
    title: "The issuer does not publish this signing key.",
    body:
      "The receipt names a key this issuer does not currently list as one of theirs, so nothing in it has been checked. Either it was not signed by the issuer it names, or that key has been withdrawn — a PassControl deployment is expected to keep publishing retired keys precisely so old receipts stay checkable. Ask the issuer before relying on it.",
  },
  malformed: {
    kind: "forged",
    title: "This is not a receipt.",
    body:
      "The text pasted is not a signed PassControl receipt. Check you copied the whole thing — a receipt is one long line with exactly two dots in it, and no spaces.",
  },
  wrong_type: {
    kind: "forged",
    title: "This is a different kind of artifact.",
    body:
      "It is signed by PassControl, but it is not a call receipt. This page checks receipts. The type is part of what gets signed, so it cannot be changed to make it fit.",
  },
  untrusted_issuer: {
    kind: "forged",
    title: "This receipt names no issuer we could check.",
    body:
      "A receipt has to say who issued it, as a plain https address. This one does not, so there is nowhere to fetch a key from.",
  },
  // Deliberately NOT "forged". We are behind, the receipt is not wrong.
  unsupported_version: {
    kind: "unchecked",
    docs: UPGRADE_DOCS,
    title: "This receipt is newer than this page.",
    body:
      "It was signed by a newer version of PassControl than this page understands, so it is not checked rather than checked wrongly. Try again later, or verify it with an up-to-date copy of the passcontrol command-line tool.",
  },
  jwks_unreachable: {
    kind: "unchecked",
    title: "The issuer's key list could not be reached.",
    body:
      "We could not fetch the public keys from the address this receipt names, so the signature has not been checked either way. This says nothing about the receipt itself — the issuer's site may simply be down, or may not be a PassControl deployment at all.",
  },
  status_unavailable: {
    kind: "unchecked",
    title: "The issuer could not be asked about this passport.",
    body:
      "The signature checks out, but the issuer did not answer when asked whether the passport is still active. Treat the live status as unknown rather than as revoked.",
  },
  expired: {
    kind: "forged",
    title: "This artifact has expired.",
    body:
      "Receipts do not expire, so this is a short-lived token rather than a receipt. It was valid once and is not now.",
  },
  wrong_audience: {
    kind: "forged",
    title: "This was issued for someone else.",
    body: "It names an audience other than the one it was checked against.",
  },
  revoked: {
    kind: "forged",
    title: "The passport behind this has been revoked.",
    body:
      "The signature is genuine, but the issuer reports that the passport that made this call has since been withdrawn.",
  },
};

const UNRECOGNISED: FailurePresentation = {
  // Unknown means unknown. Guessing "forged" here would let a future SDK reason
  // read as an accusation the moment this page falls behind the verifier.
  kind: "unchecked",
  title: "This receipt could not be checked.",
  body:
    "Verification stopped for a reason this page does not recognise. This is not a statement that the receipt is invalid — try again, or check it with the passcontrol command-line tool.",
};

const ALGORITHM_MISMATCH: FailurePresentation = {
  kind: "forged",
  title: "This is not signed the way PassControl signs things.",
  body:
    "This artifact version requires a different signature algorithm.",
};

export function describeFailure(
  reason: VerifyFailure,
  step?: VerifyStepName
): FailurePresentation {
  if ((reason === "malformed" || reason === "bad_signature") && step === "algorithm") return ALGORITHM_MISMATCH;
  return FAILURES[reason] ?? UNRECOGNISED;
}

// ── What the reader pasted, read locally before any network call ─────────────

export type PeekKind = "receipt" | "agent_token" | "other_jws" | "not_jws";

export interface PeekResult {
  kind: PeekKind;
  /**
   * The issuer the artifact CLAIMS, read from an unverified payload. Never
   * present it as a fact — at this point nothing has been checked.
   */
  issuer: string | null;
  /** The `alg` header, likewise unverified. */
  algorithm: string | null;
}

const NOT_JWS: PeekResult = { kind: "not_jws", issuer: null, algorithm: null };

export function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const parsed: unknown = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)))
    );
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * A free, instant, offline read of pasted text — purely so the page can respond
 * before it touches the network. Catches the most likely real mistake (pasting
 * an agent token, or a JSON wrapper instead of the receipt itself) and says so,
 * rather than sending someone through a round trip that ends in "wrong_type"
 * and reads like their receipt is broken.
 */
export function peekArtifact(input: string): PeekResult {
  const parts = input.trim().split(".");
  if (parts.length !== 3) return NOT_JWS;
  const [headerPart, payloadPart] = parts as [string, string, string];
  if (!headerPart || !payloadPart) return NOT_JWS;

  const header = decodeSegment(headerPart);
  if (!header) return NOT_JWS;

  const payload = decodeSegment(payloadPart);
  const issuer = typeof payload?.iss === "string" ? payload.iss : null;
  const algorithm = typeof header.alg === "string" ? header.alg : null;

  if (header.typ === RECEIPT_TYP) return { kind: "receipt", issuer, algorithm };
  if (header.typ === AGENT_TOKEN_TYP) return { kind: "agent_token", issuer, algorithm };
  return { kind: "other_jws", issuer, algorithm };
}

/**
 * The endpoint a stored row's receipt records, as `METHOD /path`, or null.
 *
 * Every row carries `mth` + `path` in its receipt — `logBlocked` builds one too,
 * so refused rows have it as well. Nothing surfaced it, which is why a board
 * full of `NO ROUTE` could not tell an operator *which* route was refused, and
 * why diagnosing a client that pings an unrouted path meant decoding a JWS by
 * hand.
 *
 * ── This is a DISPLAY read of an UNVERIFIED payload ─────────────────────────
 *
 * No signature is checked here, and the caller must label it as recorded rather
 * than proven. Rendering a decoded claim as an asserted fact is exactly the
 * defect that once showed "Signature matches the contents ✓" against a forged
 * receipt. The claims are attacker-influenceable until the verifier says
 * otherwise, so this treats them as untrusted text: non-strings are refused
 * outright, control characters are stripped, and the result is bounded.
 */
const RECORDED_ENDPOINT_MAX = 128;

export function readRecordedEndpoint(receipt: string | null | undefined): string | null {
  if (!receipt) return null;
  const parts = receipt.trim().split(".");
  if (parts.length !== 3) return null;
  const claims = decodeSegment(parts[1] ?? "");
  if (!claims) return null;

  const { mth, path } = claims;
  // Both required: a method with no path (or the reverse) is a half-answer, and
  // a half-answer on a diagnostic surface is worse than an honest blank.
  if (typeof mth !== "string" || typeof path !== "string") return null;
  if (!mth || !path) return null;

  const clean = (value: string) => value.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ");
  const method = clean(mth);
  const route = clean(path.startsWith("/") ? path : `/${path}`);
  return `${method} ${route}`.slice(0, RECORDED_ENDPOINT_MAX);
}

/**
 * The HTTP status a stored row's receipt records, or null.
 *
 * `res: { status, http }` has been on every receipt since v1, and `logBlocked`
 * builds one too, so refused rows carry it as well. Nothing surfaced it, which
 * is why the board reported a 401, a 404 and a 429 all as "Provider error" —
 * and why an expired provider key was indistinguishable from a wrong model id
 * without decoding a JWS by hand. Found the hard way on 2026-08-17.
 *
 * Presentation only, and retroactive: no migration, and every historical row
 * already has the claim. `agent_logs` rejects UPDATE even for service_role
 * (migration 0006), so a new column could never have been backfilled — reading
 * the receipt is not a shortcut here, it is the only option that classifies
 * history.
 *
 * ── This is a DISPLAY read of an UNVERIFIED payload ─────────────────────────
 *
 * Same contract as readRecordedEndpoint above: no signature is checked, the
 * caller must label it as recorded rather than proven, and the claim is treated
 * as untrusted. A status is refused unless it is an integer inside the real HTTP
 * range — coercing a non-number to 0, or rendering 99, would put a status on the
 * screen that no provider ever returned.
 */
export function readRecordedUpstreamStatus(receipt: string | null | undefined): number | null {
  if (!receipt) return null;
  const parts = receipt.trim().split(".");
  if (parts.length !== 3) return null;
  const claims = decodeSegment(parts[1] ?? "");
  if (!claims) return null;

  const res = claims.res;
  // Arrays are objects; an array here is a malformed claim, not a one-element
  // result, so it is refused rather than indexed into.
  if (typeof res !== "object" || res === null || Array.isArray(res)) return null;

  const http = (res as Record<string, unknown>).http;
  if (typeof http !== "number" || !Number.isInteger(http)) return null;
  if (http < 100 || http > 599) return null;
  return http;
}

/**
 * What an upstream status means, or null when there is no honest reading.
 *
 * The number alone is not the answer an operator needs. PassControl holds TWO
 * credentials on a call — the agent's (passport visa or Direct Agent Key) and
 * the tenant's provider key — and by the time a status like this exists the
 * agent's has already been accepted. So a 401 here is ALWAYS about the injected
 * provider key, and the wording must never let it read as the agent's, which
 * would send an operator to rotate the one credential that is working.
 *
 * Deliberately silent on anything without a specific reading: an unexplained
 * status beside the number is better than a plausible-sounding guess on a
 * diagnostic surface.
 */
export function describeUpstreamStatus(status: number): string | null {
  if (status === 401 || status === 403) {
    return "The provider rejected the stored provider key — expired, revoked, or not valid for this account.";
  }
  if (status === 404) {
    return "The provider has no such model or endpoint. Usually a model id the provider does not publish.";
  }
  if (status === 429) {
    return "The provider rate-limited this call. PassControl's own budget was not the limit here.";
  }
  if (status >= 500 && status <= 599) {
    return "The provider failed to answer. Nothing was refused by PassControl.";
  }
  return null;
}

/**
 * The checks that can be settled locally, before touching the network.
 *
 * Returns the step that fails and the reason, or null when the artifact gets as
 * far as needing the issuer's keys.
 *
 * ── This must agree with sdk/verify.ts, gate for gate ────────────────────────
 *
 * The page draws the inspection sequence from whichever of the two answered, so
 * if they disagreed the page would report a check as failing at a point the real
 * verifier never fails at — and the durations beside it would be describing
 * something that never ran. The order below is verify.ts's order, and
 * tests/receipt-view.test.ts cross-checks every branch against the real trace
 * rather than against a second copy of my assumptions.
 *
 * The issuer branch is the one that is here for its own sake: `iss` comes from
 * an unverified payload, so until a signature says otherwise it is a string the
 * receipt's author chose. It is checked before anything is handed to fetch().
 */
export function preflight(input: string): { step: VerifyStepName; reason: VerifyFailure } | null {
  return preflightArtifact(input, RECEIPT_TYP, RECEIPT_VERSION);
}

export function preflightArtifact(input: string, typ: string, profile: ArtifactVersion):
  { step: VerifyStepName; reason: VerifyFailure } | null {
  const parts = input.trim().split(".");
  if (parts.length !== 3 || !parts.every(Boolean)) return { step: "parse", reason: "malformed" };
  const header = decodeSegment(parts[0]!);
  const claims = decodeSegment(parts[1]!);
  if (!header || !claims) return { step: "parse", reason: "malformed" };
  const rule = acceptCompactSignature(header, claims, profile);
  if (!rule && header.alg !== "EdDSA" && !decodePqArtifact(parts)) return { step: "parse", reason: "malformed" };
  if (rule === "bad_signature" ||
      (rule === "malformed" && malformedSignatureStep(header, claims, profile) === "algorithm"))
    return { step: "algorithm", reason: rule };
  if (header.typ !== typ) return { step: "type", reason: "wrong_type" };
  if (!isFetchableIssuer(typeof claims.iss === "string" ? claims.iss : null))
    return { step: "issuer", reason: "untrusted_issuer" };
  return rule ? { step: "version", reason: rule } : null;
}

/**
 * Is this issuer something we can safely go and fetch a key set from?
 *
 * The page trusts whatever issuer the receipt names — that is the design, and it
 * is what makes the page work for self-hosted deployments. But "trust the name"
 * must not become "hand an arbitrary string to fetch()". An https origin, or
 * loopback http so the local Docker stack works, and nothing else: no
 * javascript:, no data:, no file:, no credentials smuggled in the userinfo.
 *
 * Mirrors instanceIssuer() in lib/crypto/instanceKey.ts, which applies the same
 * rule at the signing end. Both ends agreeing on what an issuer may look like is
 * the point.
 */
export function isFetchableIssuer(issuer: string | null): boolean {
  if (!issuer) return false;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.search || url.hash) return false;
  if (url.pathname !== "/" && url.pathname !== "") return false;
  if (url.protocol === "https:") return true;
  return loopbackInstanceOrigin(issuer) !== null;
}

// ── The verdict the receipt records ──────────────────────────────────────────

export interface VerdictPresentation {
  label: string;
  detail: string;
  tone: DepartureTone;
}

const VERDICTS: Record<string, VerdictPresentation> = {
  ok: {
    label: "Allowed",
    detail: "The gateway checked this call against its rules and let it through.",
    tone: "clear",
  },
  upstream_error: {
    label: "Allowed, then failed upstream",
    detail:
      "The gateway permitted this call, but the provider it was forwarded to returned an error.",
    tone: "held",
  },
  blocked_scope: {
    label: "Refused — outside what this agent may call",
    detail: "The agent is not permitted to use this provider or this model.",
    tone: "held",
  },
  blocked_budget: {
    label: "Refused — over budget",
    detail: "The call would have taken the agent past the spending limit set for it.",
    tone: "held",
  },
  blocked_budget_subagent: {
    label: "Refused — a sub-agent over its session cap",
    detail:
      "The call came from a sub-agent that had used the spending cap its agent's owner set for one sub-agent in one session. The sub-agent and session were declared by the coding tool.",
    tone: "held",
  },
  blocked_budget_delegation: {
    label: "Refused — a worker over its delegation's cap",
    detail:
      "The call came from a worker acting under a signed delegation from this agent, and that delegation, or one above it, had used its spending cap.",
    tone: "held",
  },
  blocked_loop: {
    label: "Refused — the loop breaker paused the agent",
    detail:
      "The agent had sent the same request over and over within a few minutes, so its owner's loop breaker paused its model calls for a while. Nothing was sent.",
    tone: "held",
  },
  blocked_session_cap: {
    label: "Refused — a session over its cap",
    detail:
      "The call came from a session that had reached a cap its agent's owner set for one session: money, calls or minutes. The session was declared by the client.",
    tone: "held",
  },
  blocked_delegation_revoked: {
    label: "Refused — the delegation was revoked",
    detail: "The call came from a worker whose delegation from this agent had been revoked by the owner.",
    tone: "held",
  },
  blocked_delegation_unavailable: {
    label: "Refused — the delegation could not be confirmed",
    detail: "The gateway could not confirm that the worker's delegation was still valid, and refused rather than guess.",
    tone: "held",
  },
  blocked_budget_pause: {
    label: "Paused — at its owner's pause line",
    detail:
      "The agent had used the share of its spending limit at which its owner asked PassControl to pause it. The limit itself was not reached; the owner can let the agent go on.",
    tone: "held",
  },
  blocked_budget_period: {
    label: "Refused — over its daily or monthly limit",
    detail:
      "The call would have taken the agent past the spending limit set for the current calendar day or month (UTC). The limit resets at the next period boundary.",
    tone: "held",
  },
  // A reader of this page is checking someone else's receipt, so the distinction
  // from blocked_budget carries real weight: one says the operator's own limit
  // stopped the call, the other says the call was permitted and the provider's
  // account had run dry. Nothing here may read as "over budget".
  provider_exhausted: {
    label: "Allowed, then refused by the provider for credit",
    detail:
      "The gateway permitted this call and forwarded it. The provider rejected it because the account it was billed to had no credit left.",
    tone: "held",
  },
  // A reader of someone else's receipt must not confuse this with the line
  // above. That one was forwarded and rejected; this one never left the gateway
  // at all, so it says nothing about the provider's account or availability.
  no_provider_key: {
    label: "Refused — no provider credential was stored",
    detail:
      "The gateway had no stored credential for this provider, so it refused the call before forwarding it. The provider never received this request.",
    tone: "held",
  },
  // Also never forwarded, and deliberately worded so a reader cannot mistake it
  // for the line below: that one is a permission answer, this one is the gateway
  // admitting it did not know where the call was supposed to go.
  // Adjacent to the line below and NOT the same admission. That one says the
  // gateway never learned where the call was meant to go; this one says it did,
  // and then the answer stopped being true before the call could be sent. A
  // reader of someone else's receipt should be able to tell that nothing was
  // misdelivered — which is the entire reason the call was refused.
  // A refusal a reader of someone else's receipt must not mistake for "out of
  // money". It says the opposite: the limit could not be applied at all.
  blocked_secret: {
    label: "Refused — the request carried what looks like a key",
    detail:
      "The agent's owner set the gateway to refuse requests that carry something shaped like a key or token. This one did, so it was never sent and nothing was charged. The receipt does not contain the key.",
    tone: "held",
  },
  blocked_server_tool: {
    label: "Refused — the request asked for a hosted tool the gateway cannot price",
    detail:
      "The call asked the provider to run a tool on its own side (an advisor model, tool search, an MCP connector) whose cost is billed outside the call's tokens and which the gateway has no price for. Rather than let a cost no limit could hold go out, the gateway refused the call. It was never sent and nothing was charged.",
    tone: "held",
  },
  blocked_unpriced_model: {
    label: "Refused — the spending limit could not be applied to this model",
    detail:
      "This agent has a limit set in dollars, and the gateway has no price for the model the call asked for. Rather than enforce that limit with a fallback rate that need not resemble the bill, the gateway refused the call. It was never sent and nothing was charged. This is not a statement that the agent had run out.",
    tone: "held",
  },
  blocked_unpriced_endpoint: {
    label: "Refused — the spending limit could not be applied to this destination",
    detail:
      "This agent has a limit set in dollars, and the call was bound for a custom endpoint whose price the gateway cannot know. Rather than enforce that limit with a built-in provider's list price, which need not resemble the bill, the gateway refused the call. It was never sent and nothing was charged. This is not a statement that the agent had run out.",
    tone: "held",
  },
  credential_changed: {
    label: "Refused — the credential changed while the call was being assembled",
    detail:
      "The gateway resolves where a credential is sent and what the credential is as two separate steps. This provider credential was changed between them, so the destination and the secret no longer came from the same version of it. Rather than deliver a re-issued secret to an address that had already been replaced, the gateway refused. The provider never received this request.",
    tone: "held",
  },
  credential_state_unavailable: {
    label: "Refused — the gateway could not confirm the credential was unchanged",
    detail:
      "Before sending, the gateway re-checks that the destination and the secret still come from the same version of the credential. That check could not be completed — not because anything had changed, but because the gateway could not read its own record of it. It refused rather than send on an unchecked pair. The provider never received this request, and this says nothing about the credential itself.",
    tone: "held",
  },
  credential_unavailable: {
    label: "Refused — the gateway could not read the provider key",
    detail:
      "The gateway reads the provider key from its vault only at the last step before sending. Here that read failed: the vault did not answer, so the gateway could not tell whether a key was stored. It refused rather than guess. The provider never received this request, and this says nothing about whether a key is stored.",
    tone: "held",
  },
  endpoint_required: {
    label: "Refused — the credential has no destination",
    detail:
      "This provider has no fixed address: each customer's resource is its own, and the address is stored with the credential. None was stored, so the gateway refused the call rather than send the credential somewhere it chose. The provider never received this request.",
    tone: "held",
  },
  endpoint_not_allowed: {
    label: "Refused — the credential's own address is not allowed here",
    detail:
      "The credential was stored with its own address, a server other than the provider's, and this gateway's settings do not allow that address. The credential was made for that server, so the gateway refused rather than send it to the provider's own host instead. The provider never received this request.",
    tone: "held",
  },
  endpoint_unavailable: {
    label: "Refused — the destination could not be read",
    detail:
      "The gateway could not look up which endpoint this credential is meant to reach, so it refused the call rather than sending it somewhere on a guess. The provider never received this request.",
    tone: "held",
  },
  blocked_endpoint: {
    label: "Refused — endpoint not allowed",
    detail: "The agent may use this provider, but not this particular endpoint.",
    tone: "held",
  },
  blocked_policy: {
    label: "Refused by policy",
    detail: "A rule the operator set on this agent rejected the call.",
    tone: "held",
  },
  blocked_suspended: {
    label: "Refused — agent suspended",
    detail: "The operator had paused this agent when the call was made.",
    tone: "denied",
  },
  blocked_killed: {
    label: "Refused — kill switch active",
    detail: "The operator had stopped all calls when this one was attempted.",
    tone: "denied",
  },
  // A stranger checking this receipt is entitled to know that the numbers on it
  // are a floor rather than a measurement. Saying so plainly is the whole point
  // of publishing receipts: the alternative is a page that shows a token count
  // and lets the reader assume it was confirmed.
  usage_unknown: {
    label: "Allowed and sent — usage never confirmed",
    detail:
      "The gateway permitted this call and forwarded it, but no usage report ever came back from the provider — the connection ended, or it closed without one. The provider may have done and billed for work that nobody could measure. The tokens and cost shown here are what was actually observed, which may be less than what was really consumed; the gateway charged the agent's budget the greater of that and what it had set aside.",
    tone: "held",
  },
  // Must not read as "over budget". It is the gateway admitting a fault of its
  // own, and a reader who mistakes it for a spending limit draws exactly the
  // wrong conclusion about the operator who set that limit.
  // Reads to a stranger as an infrastructure refusal, which is what it is. It
  // must NOT read as "the request failed at the provider": the provider never
  // heard of it.
  dispatch_unavailable: {
    label: "Refused — the gateway could not confirm this was the only send",
    detail:
      "Every attempt gets exactly one permission to reach the provider, claimed immediately before the request goes out. This attempt could not claim its own — either the record of it was unreadable, or something else had already claimed it. Rather than risk sending the same request twice and being billed twice, the gateway sent nothing at all. The provider never received this request, and the budget the attempt had set aside is still set aside.",
    tone: "held",
  },
  blocked_budget_state: {
    label: "Refused — the gateway could not verify its own spend records",
    detail:
      "The gateway's running record of what this agent had already spent was unavailable, so it refused the call rather than assume a starting balance. This is not a spending limit and the agent was not out of budget: guessing here would have let the call through on money that may already have been spent. The provider never received this request.",
    tone: "held",
  },
};

/** An unrecognised status is shown as itself rather than dressed up as a known one. */
export function describeVerdict(status: string, http: number): VerdictPresentation {
  // `upstream_error` beside a 2xx is not the same event as `upstream_error`
  // beside a 500, and the generic wording contradicts itself here: the provider
  // did not "return an error", it returned 200 and then stopped part-way through
  // the body — a stream that broke mid-answer. The generic line would put
  // "returned an error. (HTTP 200)" on the public verification page, which is a
  // sentence that argues with its own number.
  if (status === "upstream_error" && http >= 200 && http < 300) {
    return {
      label: "Allowed, then cut off mid-answer",
      detail:
        "The gateway permitted this call and the provider began answering, but the connection ended before the answer was complete — so the caller received a partial response. The tokens recorded here are what the provider had produced by then." +
        ` (HTTP ${http})`,
      tone: "held",
    };
  }
  const known = VERDICTS[status];
  if (known) return { ...known, detail: `${known.detail} (HTTP ${http})` };
  return {
    label: `Recorded as ${status}`,
    detail: `This page does not recognise that verdict, so it is shown exactly as the receipt records it. (HTTP ${http})`,
    tone: "held",
  };
}

// ── The failover chain ───────────────────────────────────────────────────────
//
// A receipt carrying `prev` is one attempt in a chain: an earlier provider
// failed in an allowlisted way and the gateway retried on another. `why` says
// which way.
//
// The reason a stranger needs this at all is money. After a server error or a
// dropped connection the FIRST provider may already have run the call and billed
// it — the gateway cannot tell, and does not pretend to. So one client request
// can appear on two invoices, and this copy is what tells the person holding
// both that it is expected rather than a duplicate charge.
//
// The mapping is deliberately duplicated here rather than imported from
// lib/providers/fallbacks.ts. That module is the gateway; this page verifies
// receipts issued by ANY deployment the reader chooses to trust, including ones
// running a different version, so it must not be coupled to our current enum —
// and must resolve an unknown value downward, never dressing it up.

export interface FailoverPresentation {
  label: string;
  detail: string;
  /**
   * Whether the attempt this receipt REPLACED may already have been billed.
   *
   * An unrecognised reason resolves to `true`. That is the safe direction: it
   * tells a reader to go and check, which costs them a look at an invoice,
   * where the other direction would tell them not to bother about a charge that
   * might be real.
   */
  mayHaveBeenCharged: boolean;
  /** False when the page is showing the raw value because it does not know it. */
  recognised: boolean;
}

const FAILOVERS: Record<string, Omit<FailoverPresentation, "recognised">> = {
  credit_exhausted: {
    label: "The first provider had no credit left",
    detail:
      "The provider the agent asked for refused the call because the account it would have been billed to was empty. It refused before doing any work, so there is nothing to pay for on that attempt.",
    mayHaveBeenCharged: false,
  },
  rate_limited: {
    label: "The first provider was rate limiting",
    detail:
      "The provider the agent asked for was refusing calls for being too frequent. It refused before doing any work, so there is nothing to pay for on that attempt.",
    mayHaveBeenCharged: false,
  },
  upstream_5xx: {
    label: "The first provider returned a server error",
    detail:
      "The provider the agent asked for failed on its own side. It may already have run this call before failing, so it may have charged for it — check that provider's bill as well as this one.",
    mayHaveBeenCharged: true,
  },
  unreachable: {
    label: "The first provider could not be reached",
    detail:
      "The connection to the provider the agent asked for failed. There is no way to tell whether the call arrived, so it may have run and been charged for — check that provider's bill as well as this one.",
    mayHaveBeenCharged: true,
  },
};

/**
 * Describe a `why` claim, or null when there is nothing to describe.
 *
 * An unrecognised value is shown exactly as the receipt records it, the same
 * rule describeVerdict follows: this page never invents a friendlier meaning for
 * a claim signed by someone else.
 */
export function describeFailover(why: unknown): FailoverPresentation | null {
  if (typeof why !== "string" || !why) return null;
  const known = FAILOVERS[why];
  if (known) return { ...known, recognised: true };
  return {
    label: `Recorded as ${why}`,
    detail:
      "This page does not recognise that reason, so it is shown exactly as the receipt records it. Whether the earlier attempt was charged for cannot be told from here — check the other provider's bill.",
    mayHaveBeenCharged: true,
    recognised: false,
  };
}

// ── Formatting ───────────────────────────────────────────────────────────────

export function describeCall(
  claims: Pick<ReceiptClaims, "mth" | "path" | "prov" | "mdl">
): string {
  const target = claims.mdl ? `${claims.prov}/${claims.mdl}` : claims.prov;
  return `${claims.mth} ${claims.path} → ${target}`;
}

export interface ReceiptAuthenticationPresentation {
  label:
    | "Ended by PassControl"
    | "Passport verified"
    | "Passport proof verified per request"
    | "Direct Agent Key accepted"
    | "Worker's delegation verified"
    | "Worker's delegation and proof verified"
    | "Door act evaluated"
    | "Authentication method not recognised";
  detail: string;
  subjectLabel: "Gateway" | "Agent passport" | "Agent identity" | "Worker key" | "Subject";
  subject: string;
  keyId: string | null;
  /** What `keyId` is, said on the page beside it. Null when there is no keyId. */
  keyIdLabel: "Direct key" | "Delegation" | null;
}

/**
 * The receipt signature proves what the gateway attests. It does not upgrade a
 * bearer credential into cryptographic agent identity, so the two modes get
 * deliberately different words everywhere this artifact is rendered.
 */
export function describeReceiptAuthentication(
  claims: Pick<ReceiptClaims, "sub" | "agid" | "auth" | "end">
): ReceiptAuthenticationPresentation {
  if (claims.auth?.kind === "gateway_ending") {
    const trigger = claims.end ? { kill_switch: "kill switch", session: "session stop", service: "service stop", mission_end: "mission end", budget_pause: "budget pause line" }[claims.end.trg] : "stop";
    return {
      label: "Ended by PassControl",
      detail: `Ended by PassControl on the owner's stop (${trigger}), not a call by the agent. No passport or agent key signed it.`,
      subjectLabel: "Gateway", subject: claims.sub, keyId: null, keyIdLabel: null,
    };
  }
  if (claims.auth?.kind === "passport_proof_per_request" || (claims.auth?.kind === "passport" && claims.auth.prf)) {
    return {
      label: "Passport proof verified per request",
      detail:
        "The gateway verified possession of this passport's private key for this request, bound to the exact visa, method, and path.",
      subjectLabel: "Agent passport",
      subject: claims.sub,
      keyId: null,
      keyIdLabel: null,
    };
  }
  if (claims.auth?.kind === "delegated") {
    const auth = claims.auth;
    return {
      label: auth.prf ? "Worker's delegation and proof verified" : "Worker's delegation verified",
      detail:
        "A worker acting under a signed delegation from this agent made the call, not the agent itself. " +
        "The gateway checked the delegation chain back to the agent's passport" +
        (auth.prf ? ", and the worker's own key signed this exact request." : ". The worker presented a bearer visa minted from it."),
      subjectLabel: "Worker key",
      subject: auth.act,
      keyId: auth.dlg,
      keyIdLabel: "Delegation",
    };
  }
  if (claims.auth?.kind === "direct_key") {
    return {
      label: "Direct Agent Key accepted",
      detail:
        "The gateway accepted possession of a bearer Direct Agent Key for this agent. This is not a claim that the agent signed with a passport.",
      subjectLabel: "Agent identity",
      subject: claims.agid || claims.sub,
      keyId: typeof claims.auth.kid === "string" && claims.auth.kid ? claims.auth.kid : null,
      keyIdLabel: typeof claims.auth.kid === "string" && claims.auth.kid ? "Direct key" : null,
    };
  }
  // A kind this build does not know must never fall through to "Passport verified":
  // that is how a newer credential type would be shown as the agent's own signature.
  if (claims.auth && claims.auth.kind !== "passport" && claims.auth.kind !== "door_act") {
    return {
      label: "Authentication method not recognised",
      detail: "This receipt names a way of authenticating that this verifier does not know. Its signature is valid; update the verifier to read what it attests.",
      subjectLabel: "Subject",
      subject: claims.sub,
      keyId: null,
      keyIdLabel: null,
    };
  }
  if (claims.auth?.kind === "door_act") return {
    label: "Door act evaluated",
    detail: "The gateway recorded the door’s mandate decision for this agent.",
    subjectLabel: "Agent passport", subject: claims.sub, keyId: null, keyIdLabel: null,
  };
  return {
    label: "Passport verified",
    detail: claims.auth?.kind === "passport"
      ? "The gateway accepted a short-lived visa minted from this agent’s passport proof."
      : "The gateway accepted a short-lived visa minted from this agent passport's Ed25519 proof.",
    subjectLabel: "Agent passport",
    subject: claims.sub,
    keyId: null,
    keyIdLabel: null,
  };
}

export interface CostPresentation {
  /** Readable headline figure. */
  primary: string;
  /** The exact recorded value, or null when there is nothing to be exact about. */
  exact: string | null;
}

/**
 * `cost` is recorded in MICROCENTS — a millionth of a cent — because the gateway
 * has to add up per-token prices without rounding error accumulating.
 *
 * Rendering that directly is doubly wrong on this page. "61 µ¢" is jargon, and
 * the obvious fix of converting to dollars and fixing to four places prints
 * "$0.0000" for any small call, which on a document whose entire job is to be an
 * accurate financial record reads as "this cost nothing". It didn't.
 *
 * So: an adaptive headline that never rounds a real charge down to zero, plus
 * the exact recorded figure underneath, because an auditor reading a receipt is
 * entitled to the number that was actually signed.
 */
export function formatCost(microcents: number, unpriced?: boolean): CostPresentation {
  if (!Number.isFinite(microcents) || microcents < 0) {
    return { primary: "Not recorded", exact: null };
  }
  // Checked before the zero below, because the two are different statements and
  // this page exists to keep statements straight. A receipt carrying `unp` went
  // to an endpoint the gateway does not price — it may mark up, re-route, alias
  // onto a local model, or be free — so its `cost: 0` is a placeholder the claim
  // shape requires, not a finding. "No charge recorded" would report the
  // placeholder as the answer.
  //
  // A recorded charge wins over the flag: the number was actually signed.
  if (unpriced && microcents === 0) {
    return { primary: "Not priced", exact: null };
  }
  if (microcents === 0) return { primary: "No charge recorded", exact: null };

  const dollars = microcents / (100 * MICROCENTS_PER_CENT);
  const exact = `${microcents.toLocaleString("en-GB")} microcents recorded`;

  if (dollars >= 0.01) return { primary: `$${dollars.toFixed(2)}`, exact };
  if (dollars >= 0.0001) return { primary: `$${dollars.toFixed(4)}`, exact };
  return { primary: "Under $0.0001", exact };
}

/**
 * The token line under the recorded cost.
 *
 * A cached call is why this is not just "in · out". Anthropic reports the cached
 * part of a prompt separately, so a receipt for an agent with an 18k cached
 * prefix records `in: 12` beside a cost several times larger than 12 input tokens
 * could explain — and a stranger checking that receipt has no way to see where
 * the money went. Naming the cache traffic makes the cost add up on the page.
 *
 * Omits either cache figure when the receipt does not carry it, so an uncached
 * call reads exactly as it did before these claims existed.
 */
export function describeTokenUse(use: ReceiptClaims["use"]): string {
  const n = (v: number) => v.toLocaleString("en-GB");
  const parts = [`${n(use.in)} tokens in`, `${n(use.out)} out`];
  if (use.cr) parts.push(`${n(use.cr)} cached read`);
  if (use.cw) parts.push(`${n(use.cw)} written to cache`);
  return parts.join(" · ");
}

const DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});

/** `iat` is whole seconds. A zero or non-finite value is missing, not 1970. */
export function formatSignedAt(iat: number): string {
  if (!Number.isFinite(iat) || iat <= 0) return "Not recorded";
  return `${DATE.format(new Date(iat * 1000))} UTC`;
}

// ── The owner claim ──────────────────────────────────────────────────────────

export interface OwnerPresentation {
  subject: string;
  note: string;
  verified: boolean;
}

/**
 * Worded off `tier`, never off `kind` — the same rule as OwnerValue on the
 * passport page. `kind` records the method attempted; `tier` records what was
 * actually proven. Reading "domain" from `kind` would let anyone type a domain
 * into a form and have this page vouch for it on the verifier's own domain.
 *
 * An unrecognised tier resolves DOWNWARD to unproven, so a future tier this page
 * has not learned about can never be shown as verified by accident.
 */
export function describeOwner(own: ReceiptClaims["own"] | null): OwnerPresentation | null {
  if (!own || typeof own.sub !== "string" || !own.sub) return null;

  const proven = own.tier === "domain" || own.tier === "idv";
  if (!proven) {
    return {
      subject: own.sub,
      note: "Self-declared by the operator. The issuer has not verified this claim.",
      verified: false,
    };
  }

  const how =
    own.tier === "domain" ? "Verified by control of this domain" : "Verified by identity check";
  const when = own.vat ? ` · last confirmed ${DATE.format(new Date(own.vat))}` : "";
  return { subject: own.sub, note: `${how}${when}`, verified: true };
}

// ── The declared lineage (sprint T5) ─────────────────────────────────────────

export interface LineagePresentation {
  session: string;
  who: string;
  note: string;
}

/** Printable ASCII, capped: a signed value is still not the page's to render raw. */
const shownValue = (v: unknown) => String(v).replace(/[^\x20-\x7e]/g, "?").slice(0, 128);

/**
 * A receipt's `ctx`, or a log row's `client_*` columns in the same shape, worded
 * as `passcontrol verify receipt` words it. These values come from headers the
 * coding tool sent, so the note always says "declared by the client, not
 * verified", whatever `src` claims: they group calls, they never prove who made
 * them (trust boundary 1). Null without a session, which is how a call with no
 * lineage has always rendered.
 */
export function describeLineage(ctx: unknown): LineagePresentation | null {
  if (typeof ctx !== "object" || ctx === null || Array.isArray(ctx)) return null;
  const c = ctx as Record<string, unknown>;
  if (typeof c.ses !== "string" || !c.ses) return null;
  const agt = typeof c.agt === "string" && c.agt ? c.agt : null;
  const par = typeof c.par === "string" && c.par ? c.par : null;
  return {
    session: shownValue(c.ses),
    who: agt ? `sub-agent ${shownValue(agt)}${par ? `, spawned by ${shownValue(par)}` : ""}` : "main agent",
    note: `declared by the client (${shownValue(typeof c.cli === "string" && c.cli ? c.cli : "unknown")}), not verified`,
  };
}

// ── The injection guard's findings (owner, 2026-10-30) ───────────────────────

export interface InjectionPresentation {
  summary: string;
  kinds: string[];
  detector: string;
}

/**
 * A receipt's `inj`: what the issuing gateway's detector flagged in this call's tool
 * output, kinds only. Null for anything malformed, and on every receipt without it,
 * which is how a call with nothing found has always rendered.
 */
export function describeInjection(inj: unknown): InjectionPresentation | null {
  if (typeof inj !== "object" || inj === null || Array.isArray(inj)) return null;
  const c = inj as Record<string, unknown>;
  if (typeof c.d !== "string" || !c.d || !Number.isSafeInteger(c.n) || (c.n as number) < 1 || !Array.isArray(c.f)) return null;
  const n = c.n as number;
  return {
    summary: `${n} block${n === 1 ? "" : "s"} of tool output carried injection tells`,
    kinds: c.f.slice(0, 16).map((f) => familyLabel(shownValue(f))),
    detector: shownValue(c.d),
  };
}

// ── The inspection sequence's state, as a pure reduction ─────────────────────
//
// This lives here, next to the failure copy, and not in the component, for the
// reason the whole page exists: the row list is the *evidence* a reader is being
// shown. It has to be exactly as trustworthy as the verifier's own answer, and
// evidence assembled inside a React updater closure is not testable.
//
// It was got wrong once in precisely that way. The component held a mutable
// `shown` counter and read it from inside a setState updater, which React
// invokes lazily — by then the counter had already advanced, so every step's
// result landed on the following row. On a FORGED receipt that rendered
// "Signature matches the contents ✓" above a red "this receipt has been
// altered" card: the evidence panel vouching for a signature the verifier had
// just rejected. Passing the index in explicitly, to a function that cannot see
// a counter at all, is what makes that class of bug unrepresentable.

export type RowState = "waiting" | "active" | "pass" | "fail" | "not-reached";

export interface StepRow {
  name: VerifyStepName;
  state: RowState;
  ms: number | null;
  reason?: VerifyFailure;
}

/** The verifier's real gate order. The rows are this list, always, in this order. */
export const STEP_ORDER: readonly VerifyStepName[] = [
  "parse",
  "algorithm",
  "type",
  "issuer",
  "version",
  "jwks",
  "key",
  "signature",
] as const;

export const initialStepRows = (): StepRow[] =>
  STEP_ORDER.map((name, i) => ({ name, state: i === 0 ? "active" : "waiting", ms: null }));

/**
 * One shared way to draw a failure, whether it came from preflight or from a
 * trace. Everything before the failing step passed; everything after it never
 * ran — the distinction the entire failure design rests on, so it must not be
 * open to being got subtly wrong in two places.
 */
export function rowsFailingAt(step: VerifyStepName, ms = 0): StepRow[] {
  const at = STEP_ORDER.indexOf(step);
  return STEP_ORDER.map((name, i) => ({
    name,
    state: i < at ? "pass" : i === at ? "fail" : "not-reached",
    ms: i <= at ? ms : null,
  }));
}

/**
 * Apply one traced step to the rows. `index` is the position of the step being
 * applied and is always passed by the caller — never inferred, never read from
 * a counter that could have moved.
 */
export function applyStep(
  rows: readonly StepRow[],
  index: number,
  step: { ok: boolean; ms: number; reason?: VerifyFailure }
): StepRow[] {
  return rows.map((row, i) => {
    if (i === index) return { ...row, state: step.ok ? "pass" : "fail", ms: step.ms, ...(step.reason ? { reason: step.reason } : {}) };
    // A failed gate stops the run: nothing after it was ever attempted, and
    // saying so is what separates "forged" from "we never got that far".
    if (!step.ok && i > index) return { ...row, state: "not-reached", ms: null };
    if (step.ok && i === index + 1) return { ...row, state: "active", ms: null };
    return row;
  });
}

/**
 * The honest total: the sum of the real check durations, so a reader can add the
 * rows up and get this number. Deliberately NOT wall-clock — the sequence is
 * revealed on a paced timeline, and reporting that pacing as the cost of
 * verification would be inventing duration on the one page that promises not to.
 */
export function totalCheckMs(rows: readonly StepRow[]): number {
  return rows.reduce((sum, row) => sum + (row.ms ?? 0), 0);
}
