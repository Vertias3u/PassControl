import { redactLogString } from "./redact";
import { sanitizeValue } from "./seclog";

type SentryEvent = Record<string, unknown>;
type SentryModule = typeof import("@sentry/nextjs");
type SafeScalar = string | number | boolean;
type FailOpenScope =
  | "kill_read"
  // The kill switches' durable record (0083), read when a tenant's Redis copy is missing.
  | "kill_record_read"
  | "pass_revocation_mirror"
  | "pass_key_cache_write"
  | "suspend_read"
  | "ratelimit"
  | "lockout"
  | "policy_read"
  | "passport_source_observation"
  | "passport_key_storage_declaration"
  // 1.9.0, the runaway-agent package: accident guards, never the hard limit.
  | "loop_breaker"
  | "session_caps";

export interface ObservabilityContext {
  route: string;
  method?: string;
  status?: number;
  provider?: string;
  agentId?: string;
  jti?: string;
  requestId?: string;
  controlScope?: string;
  code?: string;
  event?: string;
}

const SAFE_TAG_KEYS = new Set(["route", "method", "status", "provider", "code", "event", "controlScope"]);
const SAFE_CONTEXT_KEYS = new Set([
  "route",
  "method",
  "status",
  "provider",
  "agentId",
  "jti",
  "requestId",
  "controlScope",
  "code",
  "event",
]);

const SECRET_FIELD_RE =
  /(auth|authorization|cookie|token|secret|password|key|visa|passport|signature|payload|body|dsn|supabase|service|cache|plaintext)/i;

let sentryPromise: Promise<SentryModule | null> | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The secret-value patterns moved to lib/redact.ts when problem reports needed
 * them too. Keeping the local name means every call site below is unchanged,
 * and there is now one definition rather than two that drift.
 */
const redactString = redactLogString;

function scrubUnknown(value: unknown, key = ""): unknown {
  if (key && SECRET_FIELD_RE.test(key)) return "[redacted]";
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((entry) => scrubUnknown(entry));
  if (!isRecord(value)) return value;

  const out: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    if (childKey === "vars") continue;
    out[childKey] = scrubUnknown(childValue, childKey);
  }
  return out;
}

function toSafeScalar(value: unknown): SafeScalar | undefined {
  if (typeof value === "string") return redactString(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function safeFields(input: unknown, allowed: Set<string>): Record<string, SafeScalar> | undefined {
  if (!isRecord(input)) return undefined;
  const out: Record<string, SafeScalar> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key)) continue;
    const scalar = toSafeScalar(value);
    if (scalar !== undefined) out[key] = scalar;
  }
  return Object.keys(out).length ? out : undefined;
}

function captureShape(context: ObservabilityContext) {
  const safeContext = safeFields(context, SAFE_CONTEXT_KEYS) ?? {};
  const tags = safeFields(context, SAFE_TAG_KEYS) ?? {};
  return { tags, contexts: { passcontrol: safeContext } };
}

/** Final hard scrub before an event can leave the process. Request/response
 * bodies, headers, cookies, user objects, breadcrumbs, and arbitrary extras are
 * removed wholesale. Only allowlisted PassControl context survives. */
export function scrubSentryEvent(event: unknown): SentryEvent {
  const scrubbed = scrubUnknown(event);
  const out: SentryEvent = isRecord(scrubbed) ? { ...scrubbed } : {};
  delete out.request;
  delete out.user;
  delete out.extra;
  delete out.breadcrumbs;

  const tags = safeFields(out.tags, SAFE_TAG_KEYS);
  if (tags) out.tags = tags;
  else delete out.tags;

  const rawContexts = isRecord(out.contexts) ? out.contexts : undefined;
  const passcontrol = rawContexts ? safeFields(rawContexts.passcontrol, SAFE_CONTEXT_KEYS) : undefined;
  if (passcontrol) out.contexts = { passcontrol };
  else delete out.contexts;

  return out;
}

export function isSentryConfigured(): boolean {
  return Boolean(process.env.SENTRY_DSN);
}

/** Fixed-code warning only: never accepts request data or secret-bearing context. */
export function logFailOpen(scope: FailOpenScope): void {
  // eslint-disable-next-line no-console
  console.warn(`[passcontrol:fail_open] ${scope}`);
}

async function sentry(): Promise<SentryModule | null> {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return null;
  if (!sentryPromise) {
    sentryPromise = import("@sentry/nextjs")
      .then((Sentry) => {
        Sentry.init({
          dsn,
          sendDefaultPii: false,
          tracesSampleRate: 0,
          beforeSend: (event) => scrubSentryEvent(event) as never,
          beforeSendTransaction: (event) => scrubSentryEvent(event) as never,
        });
        return Sentry;
      })
      .catch((error: unknown) => {
        // Best-effort observability must not break the credential path.
        // eslint-disable-next-line no-console
        console.error("[sentry:init]", error instanceof Error ? redactString(error.message) : "unknown");
        return null;
      });
  }
  return sentryPromise;
}

export async function captureError(error: unknown, context: ObservabilityContext): Promise<void> {
  const Sentry = await sentry();
  if (!Sentry) return;
  const shape = captureShape({ ...context, status: context.status ?? 500 });
  Sentry.captureException(error instanceof Error ? error : new Error(String(sanitizeValue(error))), {
    level: "error",
    ...shape,
  });
}

export async function captureSecurityEvent(event: string, context: ObservabilityContext): Promise<void> {
  const Sentry = await sentry();
  if (!Sentry) return;
  const safeEvent = redactString(event);
  const shape = captureShape({ ...context, event: safeEvent });
  Sentry.captureMessage(`security:${safeEvent}`, {
    level: "warning",
    ...shape,
  });
}

/**
 * The injection guard's events (1.7.1, external review P10): to Sentry where it is set
 * up, and otherwise one fixed line in the log, so a self-hosted gateway still shows when
 * its guard ran degraded (a gap, a hold that ran late, a format it does not know). The
 * event's name and its code only: both are this codebase's own fixed strings.
 */
export async function captureGuardEvent(event: string, context: ObservabilityContext): Promise<void> {
  if (isSentryConfigured()) return captureSecurityEvent(event, context);
  const safe = (value: unknown) => (typeof value === "string" && /^[a-z0-9_:,.-]{1,200}$/.test(value) ? value : null);
  const name = safe(event);
  if (!name) return;
  const code = safe(context.code);
  // eslint-disable-next-line no-console
  console.warn(`[passcontrol:injection] ${name}${code ? ` ${code}` : ""}`);
}
