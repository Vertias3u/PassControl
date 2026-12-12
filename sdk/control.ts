// PassControl control-plane SDK — a typed client for the developer API
// (/api/control/v1), authenticated with a `pc_` API key. Mirrors the REST
// resources 1:1. Distinct from the data-plane client in ./passcontrol (visa
// minting for agents); this manages the fleet.
//
//   Load ControlClient from the package SDK export, then construct it with the
//   gateway and a server-side developer API key.
//   const agents = await pc.agents.list({ status: "active" });
//
// Responses are unwrapped (the API's `{ data }` envelope → the value); non-2xx
// throws ControlApiError carrying the API error code + request id.
import { requireGatewayOrigin } from "./gateway.js";

export interface ControlClientOptions {
  /**
   * Gateway origin, e.g. https://gateway.example.com — scheme, host and optional
   * port only. Validated at construction against the same bare-origin rule as
   * `PassControl`; plain HTTP is accepted only on loopback. See ./gateway.
   */
  gateway: string;
  /** Developer API key (`pc_…`). Keep server-side. */
  apiKey: string;
  /** Override the transport (tests / custom fetch). Defaults to global fetch. */
  fetch?: typeof fetch;
}

export class ControlApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string
  ) {
    super(message);
    this.name = "ControlApiError";
  }
}

export interface WriteOpts {
  /** Idempotency-Key — a retry with the same key won't re-apply the mutation. */
  idempotencyKey?: string;
}

export interface ControlAccount {
  user_id: string;
  email: string | null;
  control_key_scope: "read" | "write";
}

export interface SpendReconciliation {
  state: "reconciled" | "pending" | "unavailable";
  settled_tokens: number;
  settled_microcents: number;
  log_attributed_tokens: number | null;
  log_attributed_microcents: number | null;
  adjustment_tokens: number | null;
  adjustment_microcents: number | null;
  attributable_tokens: number | null;
  attributable_microcents: number | null;
  difference_tokens: number | null;
  difference_microcents: number | null;
  contributing_logs: number | null;
  contributing_adjustments: number | null;
  last_reconciled_at: string | null;
  holds_state: "available" | "unavailable";
  open_reserved_tokens: number | null;
  open_reserved_microcents: number | null;
  open_holds: number | null;
}

export interface SpendResponse {
  fleet: { spent_tokens: number; spent_microcents: number; basis: "enforced" };
  agents: Array<{
    id: string;
    name: string;
    spent_tokens: number;
    spent_microcents: number;
    basis: "enforced";
  }>;
  reconciliation: SpendReconciliation;
}

type PassportOwnershipProof = { passportPubkey: string; passportProof: string };
type AttachedPassport = { id: string; passport_pubkey: string };

type Query = Record<string, string | number | undefined>;

export class ControlClient {
  private readonly base: string;
  /**
   * A real `#private` field, not a TypeScript `private` one.
   *
   * `private` is erased at compile time: the key would be an ordinary own
   * property, so `console.log(client)` and `JSON.stringify(client)` — the two
   * things every debugging session and error reporter does to an object —
   * would print a long-lived, tenant-wide control-plane credential. A `#` field
   * is invisible to both.
   */
  readonly #apiKey: string;
  private readonly transport: typeof fetch;

  constructor(opts: ControlClientOptions) {
    if (!opts.gateway || !opts.apiKey) throw new Error("ControlClient: gateway and apiKey are required.");
    // First, and before anything else in this constructor: the `pc_` key is
    // long-lived, tenant-wide, and the only credential the control plane
    // accepts, so `gateway` is not configuration — it decides who receives it.
    // Validating here means an invalid value never reaches a stored base, never
    // has the key held beside it, and never touches the default *or* a
    // caller-supplied transport. The base is then built from the parsed origin,
    // so no path material from the option survives into the request URL.
    const origin = requireGatewayOrigin("ControlClient", opts.gateway);
    this.base = `${origin}/api/control/v1`;
    this.#apiKey = opts.apiKey;
    const f = opts.fetch ?? globalThis.fetch;
    if (!f) throw new Error("ControlClient: no fetch available; pass options.fetch.");
    this.transport = (...a: Parameters<typeof fetch>) => f(...a);
  }

  private async request(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown; idempotencyKey?: string } = {}
  ): Promise<any> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { authorization: `Bearer ${this.#apiKey}` };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;

    const res = await this.transport(url.toString(), {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const e = (json?.error ?? {}) as { code?: string; message?: string; request_id?: string };
      throw new ControlApiError(res.status, e.code ?? "error", e.message ?? res.statusText, e.request_id);
    }
    return json;
  }

  private async req<T = unknown>(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown; idempotencyKey?: string } = {}
  ): Promise<T> {
    return (await this.request(method, path, opts)).data as T;
  }

  readonly agents = {
    list: (params?: { status?: string; limit?: number }) =>
      this.req<any[]>("GET", "/agents", { query: params }),
    get: (id: string) => this.req<any>("GET", `/agents/${encodeURIComponent(id)}`),
    create: (
      body: PassportOwnershipProof & { name: string; scopes: { provider: string; models: string[] }[]; budget_tokens?: number | null; budget_cents?: number | null; expiresAt?: string | null },
      opts?: WriteOpts
    ) => this.req<{ id: string; name: string; expires_at: string | null }>("POST", "/agents", { body, idempotencyKey: opts?.idempotencyKey }),
    rotate: (
      id: string,
      body: PassportOwnershipProof & { graceSeconds?: number | string | null; expiresAt?: string | null },
      opts?: WriteOpts
    ) => this.req<AttachedPassport & {
      previous_valid_until: string;
      expires_at: string | null;
      max_grace_seconds: number;
    }>("POST", `/agents/${encodeURIComponent(id)}/rotate`, { body, idempotencyKey: opts?.idempotencyKey }),
    attachPassport: (id: string, body: PassportOwnershipProof, opts?: WriteOpts) =>
      this.req<AttachedPassport>("POST", `/agents/${encodeURIComponent(id)}/passport`, { body, idempotencyKey: opts?.idempotencyKey }),
    passes: {
      revoke: (id: string, body: { pid: string }, opts?: WriteOpts) =>
        this.req<{ id: string; pid: string; revoked_at: string; immediate: boolean }>(
          "POST", `/agents/${encodeURIComponent(id)}/passes/revoke`, { body, idempotencyKey: opts?.idempotencyKey }
        ),
    },
    update: (
      id: string,
      patch: {
        name?: string;
        scopes?: { provider: string; models: string[] }[];
        budget_tokens?: number | null;
        budget_cents?: number | null;
        /** Periodic spend limit: send both, or both null to remove it. */
        budget_period?: "day" | "month" | null;
        budget_period_cents?: number | null;
      },
      opts?: WriteOpts
    ) => this.req<{ id: string }>("PATCH", `/agents/${encodeURIComponent(id)}`, { body: patch, idempotencyKey: opts?.idempotencyKey }),
    suspend: (id: string, opts?: WriteOpts) =>
      this.req<{ id: string; status: string }>("POST", `/agents/${encodeURIComponent(id)}/suspend`, { idempotencyKey: opts?.idempotencyKey }),
    resume: (id: string, opts?: WriteOpts) =>
      this.req<{ id: string; status: string }>("POST", `/agents/${encodeURIComponent(id)}/resume`, { idempotencyKey: opts?.idempotencyKey }),
    revoke: (id: string, opts?: WriteOpts) =>
      this.req<{ id: string; status: string }>("DELETE", `/agents/${encodeURIComponent(id)}`, { idempotencyKey: opts?.idempotencyKey }),
  };

  readonly account = {
    get: () => this.req<ControlAccount>("GET", "/account"),
  };

  readonly logs = {
    /**
     * `class` selects a view, never a different record: omitted returns every
     * call, `inference` returns model calls only (no SDK housekeeping — startup
     * model-listing probes — and no service calls), `housekeeping` returns only
     * those probes, and `service` returns only calls to a non-LLM API such as
     * GitHub. The limit is applied before the filter, so a filtered page can be
     * shorter than the limit asked for.
     */
    list: (params?: {
      agent_id?: string;
      status?: string;
      class?: "inference" | "housekeeping" | "service";
      limit?: number;
      cursor?: string;
    }) => this.req<any[]>("GET", "/logs", { query: params }),
    page: (params?: {
      agent_id?: string;
      status?: string;
      class?: "inference" | "housekeeping" | "service";
      limit?: number;
      cursor?: string;
    }) => this.request("GET", "/logs", { query: params }) as Promise<{
      data: any[];
      next_cursor: string | null;
    }>,
  };

  readonly audit = {
    list: (params?: { limit?: number }) => this.req<any[]>("GET", "/audit", { query: params }),
  };

  readonly statements = {
    /**
     * The chain of signed spend statements, newest first. Metadata only — fetch
     * `get(seq)` for the signed artifact, which is ~600 bytes each.
     *
     * `row_count` may exceed `covered_count`, and `unpriced_count` /
     * `unknown_pricing_count` are not decoration: they are the statement's own
     * account of calls it could not cover or could not price. Rendering only
     * `covered_count` and `cost_microcents` converts "we cannot say" into "zero".
     */
    list: (params?: { limit?: number }) => this.req<any[]>("GET", "/statements", { query: params }),

    get: (seq: number) => this.req<any>("GET", `/statements/${encodeURIComponent(String(seq))}`),

    /**
     * One statement plus proof that `receiptId` is among the receipts it
     * committed to. Pass the returned `inclusion.proof` and `inclusion.root` to
     * `verifyInclusion` from the verifier.
     *
     * Three outcomes worth handling separately, because they are not all errors:
     * a 404 `receipt_not_in_statement` means that call is simply not in this
     * window; a 200 carrying `drift: "statement_window_grew"` means rows arrived
     * after the window was attested, which is benign and expected; and a **409**
     * (`statement_receipts_missing` / `statement_receipts_altered`) means the
     * record no longer matches what was signed. The last is the finding this
     * whole mechanism exists to surface — do not swallow it as a generic error.
     */
    inclusion: (seq: number, receiptId: string) =>
      this.req<any>("GET", `/statements/${encodeURIComponent(String(seq))}`, {
        query: { receipt_id: receiptId },
      }),
  };

  readonly spend = {
    get: () => this.req<SpendResponse>("GET", "/spend"),
  };

  readonly killSwitch = {
    get: () => this.req<{ armed: boolean; platform_kill: boolean }>("GET", "/kill-switch"),
    set: (armed: boolean, opts?: WriteOpts) =>
      this.req<{ armed: boolean; affected: number }>("PUT", "/kill-switch", { body: { armed }, idempotencyKey: opts?.idempotencyKey }),
  };
}
