// Server-side input validation for the dashboard server actions. These run on
// the server regardless of any client-side checks. Each validator throws an
// Error with a safe, generic message (no internals) on bad input; callers let it
// surface to the action's error boundary.
import { LOCAL_NO_KEY, isProvider, isScopeProvider } from "./providers";
import { MIN_SECRET_LENGTH } from "./providers/secret-redaction";
import {
  MAX_FALLBACKS,
  MAX_FALLBACK_MODEL_LEN,
  type FallbackEntry,
} from "./providers/fallbacks";
import { passportIdToPublicKey } from "./crypto/ed25519";
import { modelPatternIsUsable, policyIsWellFormed } from "./scope";

export const LIMITS = {
  agentName: 80,
  label: 80,
  providerKey: 500, // provider API keys are well under this
  models: 50, // max model patterns per scope entry
  // Kept for the callers that bound a pattern's LENGTH (break-glass's scope
  // union). Whether a pattern is one the gateway will actually evaluate is asked
  // of the matcher itself — modelPatternIsUsable — not decided from this number.
  modelPattern: 200,
  scopes: 20, // max scope entries
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Validate the identity-independent part of a new agent. Direct-first and
 * passport-first creation must share this exact scope/budget boundary. */
export function validateAgentProfileInput(input: {
  name?: unknown;
  scopes?: unknown;
  budget_tokens?: unknown;
  budget_cents?: unknown;
}): {
  name: string;
  scopes: { provider: string; models: string[] }[];
  budget_tokens: number | null;
  budget_cents: number | null;
} {
  const name = str(input.name).trim();
  if (name.length < 1 || name.length > LIMITS.agentName) {
    throw new Error(`Agent name must be 1–${LIMITS.agentName} characters.`);
  }

  return {
    name,
    scopes: validateScopes(input.scopes),
    budget_tokens: input.budget_tokens === undefined ? null : budget(input.budget_tokens, "budget_tokens"),
    budget_cents: input.budget_cents === undefined ? null : budget(input.budget_cents, "budget_cents", MAX_PERIOD_CENTS),
  };
}

/** Validate + normalize a new passport-agent payload. Throws on invalid input. */
export function validateAgentInput(input: {
  name?: unknown;
  passportPubkey?: unknown;
  scopes?: unknown;
  budget_tokens?: unknown;
  budget_cents?: unknown;
}): {
  name: string;
  passportPubkey: string;
  scopes: { provider: string; models: string[] }[];
  budget_tokens: number | null;
  budget_cents: number | null;
} {
  const profile = validateAgentProfileInput(input);
  const passportPubkey = str(input.passportPubkey).trim();
  // Must decode to a raw 32-byte Ed25519 public key.
  if (!passportPubkey || !passportIdToPublicKey(passportPubkey)) {
    throw new Error("Invalid passport public key.");
  }
  return { ...profile, passportPubkey };
}

/** Validate + normalize a scopes array. Throws on invalid input. */
export function validateScopes(raw: unknown): { provider: string; models: string[] }[] {
  if (!Array.isArray(raw) || raw.length > LIMITS.scopes) {
    throw new Error("Invalid scopes.");
  }
  return raw.map((s: unknown) => {
    const entry = (s ?? {}) as { provider?: unknown; models?: unknown };
    const provider = str(entry.provider).trim();
    // Scopes admit the keyless demo provider; keys and fallbacks below do not.
    // See SCOPE_ONLY_PROVIDERS for why the asymmetry is the point.
    if (!isScopeProvider(provider)) throw new Error("Unknown provider in scope.");
    if (!Array.isArray(entry.models) || entry.models.length > LIMITS.models) {
      throw new Error("Invalid models in scope.");
    }
    const models = entry.models.map((m: unknown) => {
      const pattern = str(m).trim();
      // Asked of the matcher rather than re-derived, for the reason
      // validateFallbacks sets out below: a pattern this accepts but the matcher
      // will not evaluate saves cleanly, appears in the scope list, and then
      // matches nothing — every call 403s and the scope row says it shouldn't.
      // The matcher refuses over-long and wildcard-stuffed patterns, so this
      // must too.
      if (!pattern || !modelPatternIsUsable(pattern)) {
        throw new Error("Invalid model pattern in scope.");
      }
      return pattern;
    });
    return { provider, models };
  });
}

/**
 * Validate + normalize an ordered fallback list. Throws on invalid input.
 *
 * ── This must never be looser than parseFallbacks ────────────────────────────
 *
 * The gateway re-parses this column out of untrusted jsonb (a tenant can PATCH
 * it directly through PostgREST), and that parser rejects the ENTIRE list on any
 * violation rather than skipping the offending entry. So a validator that
 * accepts even one thing the parser refuses produces the worst outcome
 * available: the operator's save succeeds, the editor reads the list back, and
 * the gateway silently honours none of it — indistinguishable from a provider
 * that simply never failed. Both bounds are therefore imported from the parser's
 * own module rather than retyped beside LIMITS. tests/validate.test.ts pins the
 * round-trip property.
 *
 * `[]` is a legitimate value and means "no failover" — the same thing the column
 * default means, and the way an operator turns the feature back off.
 */
export function validateFallbacks(raw: unknown): FallbackEntry[] {
  if (!Array.isArray(raw)) throw new Error("Invalid fallbacks.");
  if (raw.length > MAX_FALLBACKS) {
    throw new Error(`At most ${MAX_FALLBACKS} fallback providers.`);
  }
  return raw.map((f: unknown) => {
    const entry = (f ?? {}) as { provider?: unknown; model?: unknown };
    const provider = str(entry.provider).trim();
    if (!isProvider(provider)) throw new Error("Unknown provider in fallbacks.");
    const model = str(entry.model).trim();
    if (!model || model.length > MAX_FALLBACK_MODEL_LEN) {
      throw new Error("Invalid model in fallbacks.");
    }
    // A fallback names a model to CALL, not a pattern to match. `*` is
    // legitimate in a scope entry and meaningless sent upstream.
    if (model.includes("*")) {
      throw new Error("A fallback must name one exact model, not a pattern.");
    }
    return { provider, model };
  });
}

/**
 * Validate a policy document — the live one or a shadow candidate.
 *
 * The bounds are NOT restated here. `policyIsWellFormed` is the gateway's own
 * read-side boundary (`parsePolicy`) asked directly, so this validator cannot
 * drift from what the proxy will actually honour. Retyping the shape is how
 * `validateFallbacks` nearly went wrong, and policy has more surface than
 * fallbacks does.
 *
 * `null` is a legitimate value and means "no policy" — the way an operator turns
 * a live policy off, and the way they turn shadow mode off.
 *
 * Note the asymmetry with the read path, which is deliberate. A malformed LIVE
 * policy is read as `policy:malformed` and denies; a malformed SHADOW policy is
 * inert, because diagnostics that can change a decision are not diagnostics.
 * Neither is a reason to let a malformed document into either column in the
 * first place: an operator who typed a bad rule should be told so at the form,
 * not discover it from traffic.
 */
export function validatePolicy(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (!policyIsWellFormed(raw)) {
    throw new Error("That policy is not valid. Check the deny rules, windows and rate limit.");
  }
  return raw;
}

/** A non-negative integer budget, or null (= unlimited / no cap). Throws otherwise. */
function budget(v: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number | null {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > max) {
    throw new Error(`${label} must be a non-negative integer or null.`);
  }
  return v;
}

/** The largest limit `budget_cents` and `budget_period_cents` (integer columns) hold. */
const MAX_PERIOD_CENTS = 2_147_483_647;

/**
 * Validate a periodic spend limit (K1, migration 0073) as the PAIR it is stored
 * as: a calendar UTC period and a limit in cents, or both null for no limit.
 * The database refuses a half pair too; this says why before it gets there.
 */
export function validatePeriodBudget(
  period: unknown,
  cents: unknown
): { budget_period: "day" | "month" | null; budget_period_cents: number | null } {
  if (period === null && cents === null) return { budget_period: null, budget_period_cents: null };
  if (
    (period === "day" || period === "month") &&
    typeof cents === "number" &&
    Number.isInteger(cents) &&
    cents >= 0 &&
    cents <= MAX_PERIOD_CENTS
  ) {
    return { budget_period: period, budget_period_cents: cents };
  }
  throw new Error(
    "budget_period must be \"day\" or \"month\" with budget_period_cents a non-negative whole number of cents, or both null."
  );
}

/** Validate a partial agent-update payload → a DB column patch with only the
 *  provided fields. Throws on invalid input. Allows name / scopes / budgets /
 *  fallbacks / the pause line — the columns the `authenticated` role may UPDATE
 *  (migrations 0011, 0018, 0073 and 0087). A column absent from that grant must
 *  not appear here. */
export function validateAgentUpdate(input: {
  name?: unknown;
  scopes?: unknown;
  budget_tokens?: unknown;
  budget_cents?: unknown;
  budget_period?: unknown;
  budget_period_cents?: unknown;
  pause_percent?: unknown;
  pause_switch?: unknown;
  fallbacks?: unknown;
}): {
  name?: string;
  allowed_scopes?: { provider: string; models: string[] }[];
  budget_tokens?: number | null;
  budget_cents?: number | null;
  budget_period?: "day" | "month" | null;
  budget_period_cents?: number | null;
  pause_percent?: number | null;
  pause_action?: "pause" | "switch";
  pause_switch_provider?: string | null;
  pause_switch_model?: string | null;
  fallbacks?: FallbackEntry[];
} {
  const patch: {
    name?: string;
    allowed_scopes?: { provider: string; models: string[] }[];
    budget_tokens?: number | null;
    budget_cents?: number | null;
    budget_period?: "day" | "month" | null;
    budget_period_cents?: number | null;
    pause_percent?: number | null;
    pause_action?: "pause" | "switch";
    pause_switch_provider?: string | null;
    pause_switch_model?: string | null;
    fallbacks?: FallbackEntry[];
  } = {};
  if (input.name !== undefined) {
    const name = str(input.name).trim();
    if (name.length < 1 || name.length > LIMITS.agentName) {
      throw new Error(`Agent name must be 1–${LIMITS.agentName} characters.`);
    }
    patch.name = name;
  }
  if (input.scopes !== undefined) patch.allowed_scopes = validateScopes(input.scopes);
  if (input.budget_tokens !== undefined) patch.budget_tokens = budget(input.budget_tokens, "budget_tokens");
  if (input.budget_cents !== undefined) patch.budget_cents = budget(input.budget_cents, "budget_cents", MAX_PERIOD_CENTS);
  // The periodic limit moves as a pair or not at all: half of it would be a
  // limit nobody set, and the database refuses one.
  if (input.budget_period !== undefined || input.budget_period_cents !== undefined) {
    if (input.budget_period === undefined || input.budget_period_cents === undefined) {
      throw new Error("budget_period and budget_period_cents must be set together.");
    }
    Object.assign(patch, validatePeriodBudget(input.budget_period, input.budget_period_cents));
  }
  // The soft pause line (1.6.0, 0087): a whole share of the agent's limits, below
  // the limit itself. The database's check says the same thing.
  if (input.pause_percent !== undefined) {
    const v = input.pause_percent;
    if (v !== null && !(typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 99)) {
      throw new Error("pause_percent must be a whole number from 1 to 99, or null for no pause line.");
    }
    patch.pause_percent = v;
  }
  // What happens at that line (1.6.0, L7, 0088): pause (null), or go on with one
  // exact, cheaper model. The three columns move together, as the database's own
  // check requires. Whether the model is in the agent's scope is the fleet's
  // check (lib/fleet.ts), which can read the agent's row; the gateway checks it
  // again on every switched call.
  if (input.pause_switch !== undefined) {
    const v = input.pause_switch;
    if (v === null) {
      Object.assign(patch, { pause_action: "pause", pause_switch_provider: null, pause_switch_model: null });
    } else {
      const entry = (typeof v === "object" ? v : {}) as { provider?: unknown; model?: unknown };
      const provider = str(entry.provider).trim();
      const model = str(entry.model).trim();
      if (typeof v !== "object" || !isProvider(provider) || !model || model.length > MAX_FALLBACK_MODEL_LEN || model.includes("*")) {
        throw new Error("pause_switch must be null, or a known provider and one exact model to switch to.");
      }
      if (patch.pause_percent === null) {
        throw new Error("A cheaper model at the pause line needs a pause line. Set one, or choose to pause.");
      }
      Object.assign(patch, { pause_action: "switch", pause_switch_provider: provider, pause_switch_model: model });
    }
  } else if (patch.pause_percent === null) {
    // No line, no switch: the database's shape check refuses a switch without a
    // line, so clearing the line alone clears the switch with it.
    Object.assign(patch, { pause_action: "pause", pause_switch_provider: null, pause_switch_model: null });
  }
  // `[]` is a value, not an absence: it is how failover is switched off. Only an
  // undefined field leaves the column untouched.
  if (input.fallbacks !== undefined) patch.fallbacks = validateFallbacks(input.fallbacks);
  return patch;
}

/** Validate a provider-key add payload. Throws on invalid input. */
export function validateProviderKeyInput(input: {
  provider?: unknown;
  label?: unknown;
  key?: unknown;
}): { provider: string; label: string; key: string } {
  const provider = str(input.provider).trim();
  if (!isProvider(provider)) throw new Error("Unknown provider.");

  const label = str(input.label).trim();
  if (label.length > LIMITS.label) throw new Error("Label too long.");

  // A local server usually takes no key (Ollama, LM Studio). Rather than asking
  // for a made-up one, store the marker that tells the proxy to send none.
  // Trimmed, because that is what is SENT: Fetch strips a header value's surrounding
  // whitespace, so a padded key reached the upstream as its short core while the
  // redactor looked for the padded one (Gemini re-review of b1, 2026-11-25, #3).
  const key = provider === "local" && str(input.key).trim() === "" ? LOCAL_NO_KEY : str(input.key).trim();
  // The echo redactor protects nothing shorter than MIN_SECRET_LENGTH (masking a
  // value that short would scramble ordinary output), so such a key is refused here
  // rather than stored without protection (whole-repo review 2026-11-25, Codex b1).
  if ((key !== LOCAL_NO_KEY && key.length < MIN_SECRET_LENGTH) || key.length > LIMITS.providerKey) {
    throw new Error("Invalid provider key.");
  }
  return { provider, label, key };
}

/** Validate a provider-key rotation payload. Throws on invalid input. */
export function validateRotateInput(input: {
  credentialId?: unknown;
  key?: unknown;
}): { credentialId: string; key: string } {
  const credentialId = str(input.credentialId).trim();
  if (!UUID_RE.test(credentialId)) throw new Error("Invalid credential id.");

  const key = str(input.key).trim(); // as sent; see validateProviderKeyInput
  if (key.length < MIN_SECRET_LENGTH || key.length > LIMITS.providerKey) {
    throw new Error("Invalid provider key.");
  }
  return { credentialId, key };
}
