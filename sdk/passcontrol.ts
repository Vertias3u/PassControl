// PassControl client SDK — the thin layer that hides visa minting.
//
// A PassControl-issued passport lets an agent sign a challenge, mint a
// short-lived (5 min) work visa, and send
// it instead of the real provider key. This SDK does that — and refreshes the visa
// transparently — so integration is *re-pointing* an existing OpenAI/Anthropic SDK,
// not rewriting the agent:
//
//   Construct PassControl with gateway, passportId and passportSecret, then pass
//   pc.clientOptions("openai") to the existing OpenAI client constructor.
//   // …use `openai` normally. Visas mint/refresh under the hood.
//
// Uses the platform `fetch`/`crypto` without a filesystem dependency.
// Do not place a passport secret in
// an end-user browser bundle even though the underlying Web APIs are portable.
import { deriveEd25519PublicKey, signPassportChallenge } from "../cli/ed25519-signing.mjs";
import { requireGatewayOrigin } from "./gateway.js";
import { PASSPORT_RETIRED_MESSAGE } from "../cli/challenge-errors.mjs";
import { createDelegationLink } from "../cli/delegation.mjs";
import { decodeCanonical, deriveKeyPair, formatPassportId, ROOT_ALG } from "../cli/pq-core.mjs";
import { createPqVisaClient, type PassStore, type StoredPass } from "../cli/pq-visa-client.mjs";
export type { PassStore, StoredPass } from "../cli/pq-visa-client.mjs";

export type ProviderId =
  | "openai"
  | "anthropic"
  | "groq"
  | "mistral"
  | "together"
  | "deepseek"
  | "gemini"
  | "xai"
  | "openrouter"
  | "azure"
  | "local";

export interface PassControlOptions {
  /**
   * Gateway origin, e.g. https://passcontrol.example.com — scheme, host and
   * optional port only. Validated at construction against the same bare-origin
   * rule as `ControlClient`; plain HTTP is accepted only on loopback. See
   * ./gateway.
   */
  gateway: string;
  /** Passport ID, including the `slh1.` prefix for post-quantum passports. */
  passportId: string;
  /** Local base64url passport seed. Post-quantum seeds also accept the pc_slh1_ prefix. */
  passportSecret: string;
  /**
   * Optional private storage for a boarding pass. On Node, defaults to the CLI's
   * private file store (`~/.config/passcontrol/passes/<hash>.json`, 0600/0700)
   * with silent fallback to memory if unavailable; where no Node filesystem
   * exists, keeps the pass in memory.
   */
  passStore?: PassStore;
  /** Re-mint when fewer than this many seconds remain on the visa. Default 30. */
  refreshSkewSeconds?: number;
  /** Override the transport (tests / custom fetch). Defaults to global fetch. */
  fetch?: typeof fetch;
}

/** A worker's side of a signed delegation (Bet D). */
export interface PassControlDelegationOptions {
  gateway: string;
  /** The chain the worker was handed, root first. */
  chain: string[];
  /** The worker's passport secret. Its passport ID is the chain's last `sub`. */
  workerPrivateKey: string;
  passStore?: PassStore;
  refreshSkewSeconds?: number;
  fetch?: typeof fetch;
}

export interface DelegateOptions {
  /** The worker's public key. The worker keeps its private key; the parent never holds it. */
  workerPublicKey: string;
  scope: { provider: ProviderId | string; models: string[] }[];
  /** The most this delegation and everything under it may spend, in micro-cents. */
  capMicrocents: number;
  /** At most 24 hours, and never past the signer's own delegation. */
  ttlSeconds: number;
  /** false: the worker may not delegate on. */
  allowFurtherDelegation?: boolean;
  /**
   * The gateway's issuer (receipts' `iss`). Defaults to the gateway origin, which is
   * the issuer unless the gateway is reached through another address.
   */
  audience?: string;
}

interface ChallengeResponse {
  visa: string;
  token_type: string;
  expires_in: number;
  jti: string;
}

// --- base64url over raw bytes (no Buffer dependency; works everywhere) -------
function bytesToB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 =
    typeof btoa !== "undefined" ? btoa(bin) : Buffer.from(bin, "binary").toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin =
    typeof atob !== "undefined" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/**
 * Can this `init.body` be sent a second time?
 *
 * Only matters for the one-time 401 retry, and it is the whole question — because
 * `init.body`, when it is non-null, IS the body each attempt sends. `send()` passes
 * `{ ...init, headers }` next to the cloned `Request` template, and per the fetch
 * spec an init body overrides the input request's; the clone's teed copy is then
 * never read. So a `Request` input does not make a retry safe on its own: what
 * decides is the *effective* body, which is `init.body` whenever one is supplied.
 *
 * Every shape below is a re-readable value. Anything else (a ReadableStream, an
 * async iterable, a Node stream) is consumed by the first attempt; replaying one
 * either throws a platform TypeError or, worse, sends an empty body to the
 * provider — so we don't.
 *
 * `null`/`undefined` answer true, and that is what makes the caller's single call
 * to this function complete: with no init body the effective body is the template
 * `Request`'s own, which `clone()` tees and can therefore be sent again — or there
 * is no template and no body at all. (It also means the answer does not hinge on
 * whether a given runtime treats an explicit `body: null` as an override: both
 * readings leave a replay-safe body.)
 *
 * Deliberately an allow-list. A body shape this does not recognise is treated as
 * single-use, which costs one avoidable retry and can never send a wrong body.
 */
function isReplayableBody(body: unknown): boolean {
  if (body === null || body === undefined || typeof body === "string") return true;
  if (typeof ArrayBuffer !== "undefined" && (ArrayBuffer.isView(body) || body instanceof ArrayBuffer)) return true;
  if (typeof Blob !== "undefined" && body instanceof Blob) return true;
  if (typeof FormData !== "undefined" && body instanceof FormData) return true;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return true;
  return false;
}

const DEFAULT_PASS_STORE_MODULE: string = "../cli/pass-store.mjs";

function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && typeof process?.versions?.node === "string";
}

/**
 * Default boarding-pass store for the SDK.
 *
 * On Node, lazily imports `cli/pass-store.mjs` on first pass use so the SDK
 * shares the CLI's private file cache without introducing a top-level `node:`
 * import. In runtimes without Node filesystem access — or if the import or
 * first save fails — it falls back silently to memory.
 */
function createDefaultPassStore(): PassStore {
  let disabled = false;
  let storePromise: Promise<PassStore | null> | null = null;

  async function resolveStore(): Promise<PassStore | null> {
    if (disabled) return null;
    if (!isNodeRuntime()) {
      disabled = true;
      return null;
    }
    if (!storePromise) {
      storePromise = (async () => {
        try {
          const mod = (await import(DEFAULT_PASS_STORE_MODULE)) as {
            createFilePassStore?: () => PassStore;
          };
          if (typeof mod?.createFilePassStore !== "function") {
            disabled = true;
            return null;
          }
          return mod.createFilePassStore();
        } catch {
          disabled = true;
          return null;
        }
      })();
    }
    return storePromise;
  }

  return {
    async load(key: string): Promise<StoredPass | null> {
      const store = await resolveStore();
      if (!store) return null;
      try {
        return await store.load(key);
      } catch {
        // ENOENT on first run or an unreadable cache file is a cache miss;
        // keep the store enabled so the subsequent save can create it.
        return null;
      }
    },
    async save(key: string, entry: StoredPass): Promise<void> {
      const store = await resolveStore();
      if (!store) return;
      try {
        await store.save(key, entry);
      } catch {
        disabled = true;
      }
    },
  };
}

export class PassControl {
  private readonly gateway: string;
  private readonly gatewayOrigin: string;
  private readonly passportId: string;
  private readonly secret: Uint8Array;
  private readonly pqVisas?: ReturnType<typeof createPqVisaClient>;
  private readonly skewMs: number;
  private readonly transport: typeof fetch;

  /** Set only on a worker's client: its chain, sent to /api/auth/delegated. */
  private delegationChain: string[] | null = null;

  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(opts: PassControlOptions) {
    if (!opts.gateway || !opts.passportId || !opts.passportSecret) {
      throw new Error("PassControl: gateway, passportId, and passportSecret are required.");
    }
    // Same rule, same code as ControlClient's `pc_` key — see ./gateway. Both
    // clients hand a bearer credential to whatever this option names, so the two
    // must not be allowed to drift apart.
    const origin = requireGatewayOrigin("PassControl", opts.gateway);
    this.gateway = origin;
    this.gatewayOrigin = origin;
    this.passportId = opts.passportId;
    this.skewMs = Math.max(0, (opts.refreshSkewSeconds ?? 30) * 1000);
    // Bind so the global fetch keeps its expected `this`.
    const f = opts.fetch ?? globalThis.fetch;
    if (!f) throw new Error("PassControl: no fetch available; pass options.fetch.");
    this.transport = (...args: Parameters<typeof fetch>) => f(...args);
    if (opts.passportId.startsWith("slh1.")) {
      this.pqVisas = createPqVisaClient({
        origin, passportId: opts.passportId, passportSecret: opts.passportSecret,
        fetch: this.transport, passStore: opts.passStore ?? createDefaultPassStore(), refreshSkewSeconds: opts.refreshSkewSeconds,
        missingVisaMessage: "PassControl: challenge returned no visa.",
      });
      this.secret = new Uint8Array();
    } else {
      // Ed25519 keys remain available for the offline delegation API and workers.
      this.secret = b64urlToBytes(opts.passportSecret);
      if (b64urlToBytes(opts.passportId).length !== 32 || this.secret.length !== 32) {
        throw new Error("PassControl: passportId and passportSecret must each encode 32 bytes.");
      }
    }
  }

  /** Exchange the worker's Ed25519 delegation for a visa. */
  private async mintDelegated(chain: string[]): Promise<{ token: string; expiresAt: number }> {
    // `purpose` is signed, so this proof is good at one passport door only (cloud
    // review CP5). An older gateway ignores the field.
    const payloadObj = {
      passport_id: this.passportId,
      ts: Date.now(),
      nonce: crypto.randomUUID(),
      purpose: "delegated",
    };
    const payloadBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
    const payload = bytesToB64url(payloadBytes);
    const signature = bytesToB64url(signPassportChallenge(payloadBytes, this.secret));

    // A worker exchanges its chain, signing the challenge with its OWN key: the
    // delegation token alone does nothing at the gateway.
    const res = await this.transport(
      `${this.gateway}/api/auth/delegated`,
      {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload, signature, chain }),
      }
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`PassControl: challenge failed (${res.status}) ${detail}`.trim());
    }
    const data = (await res.json()) as ChallengeResponse;
    if (!data.visa) throw new Error("PassControl: challenge returned no visa.");
    return { token: data.visa, expiresAt: Date.now() + (data.expires_in ?? 300) * 1000 };
  }

  /** Return a valid visa, minting or refreshing as needed. Concurrent callers
   *  share a single in-flight mint (no thundering herd of challenges). */
  async getVisa(): Promise<string> {
    if (this.pqVisas) return this.pqVisas.getVisa();
    // Existing Ed25519 agents can still sign delegation links offline.
    if (!this.delegationChain) {
      throw new Error(PASSPORT_RETIRED_MESSAGE);
    }
    if (this.cached && Date.now() < this.cached.expiresAt - this.skewMs) {
      return this.cached.token;
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.mintDelegated(this.delegationChain)
      .then((v) => {
        this.cached = v;
        return v.token;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /** Drop the cached visa so the next getVisa() re-mints. */
  invalidate(): void {
    this.pqVisas?.invalidate();
    this.cached = null;
  }

  /**
   * A client for a WORKER holding a delegation (Bet D). Its calls are refused past the
   * delegation's scope, cap or expiry, and the agent's kill switch and suspension stop
   * it too. Its receipts name the worker, never the agent's passport.
   */
  static fromDelegation(opts: PassControlDelegationOptions): PassControl {
    if (!Array.isArray(opts.chain) || opts.chain.length < 1) {
      throw new Error("PassControl: fromDelegation needs the chain the worker was handed.");
    }
    const encoded = opts.workerPrivateKey.replace(/^pc_slh1_/, "");
    const pqSeed = decodeCanonical(encoded, 48);
    let workerId: string;
    if (pqSeed) {
      const key = deriveKeyPair(ROOT_ALG, pqSeed);
      try {
        workerId = formatPassportId(ROOT_ALG, key.publicKey);
      } finally {
        pqSeed.fill(0);
        key.secretKey.fill(0);
      }
    } else {
      const priv = decodeCanonical(opts.workerPrivateKey, 32);
      if (!priv) throw new Error("PassControl: workerPrivateKey must encode a passport seed.");
      try {
        workerId = bytesToB64url(deriveEd25519PublicKey(priv));
      } finally {
        priv.fill(0);
      }
    }
    const client = new PassControl({
      gateway: opts.gateway,
      passportId: workerId,
      ...(opts.passStore ? { passStore: opts.passStore } : {}),
      passportSecret: opts.workerPrivateKey,
      ...(opts.refreshSkewSeconds !== undefined ? { refreshSkewSeconds: opts.refreshSkewSeconds } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    client.delegationChain = [...opts.chain];
    client.pqVisas?.setDelegation(opts.chain);
    return client;
  }

  /**
   * Hand a worker a narrower slice of this client's authority.
   * For post-quantum passports, wait for the current boarding pass before signing.
   * The returned chain lists the root link first.
   */
  delegate(opts: DelegateOptions): { token: string; chain: string[] } | Promise<{ token: string; chain: string[] }> {
    const parentChain = this.delegationChain ?? [];
    const signLink = (signer: Pick<Parameters<typeof createDelegationLink>[0], "pass" | "signerPrivateKey">) => {
      const token = createDelegationLink({
        ...signer,
        signerKeyId: this.passportId,
        audience: opts.audience ?? this.gatewayOrigin,
        workerPublicKey: opts.workerPublicKey,
        scope: opts.scope,
        capMicrocents: opts.capMicrocents,
        ttlSeconds: opts.ttlSeconds,
        allowFurtherDelegation: opts.allowFurtherDelegation,
        parentChain,
      });
      return { token, chain: [...parentChain, token] };
    };
    if (this.pqVisas) return this.pqVisas.withPass(pass => signLink({ pass }));
    return signLink({ signerPrivateKey: bytesToB64url(this.secret) });
  }

  /** A `fetch` that injects the visa and refreshes it transparently. Pass this as
   *  the `fetch` option to the OpenAI/Anthropic SDK. Retries once on a 401 (the
   *  visa was rejected/expired) after forcing a re-mint. */
  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const inputRequest = typeof Request !== "undefined" && input instanceof Request ? input : null;
    const rawUrl = inputRequest ? inputRequest.url : String(input);
    const target = new URL(rawUrl, `${this.gateway}/`);
    // `URL.origin` discards userinfo, so `https://a:b@gateway/...` compares equal to
    // the gateway and would otherwise pass. Reject it here for the same reason the
    // constructor does, instead of relying on the platform's Request to throw.
    if (
      target.origin !== this.gatewayOrigin ||
      target.username ||
      target.password ||
      !target.pathname.startsWith("/api/v1/")
    ) {
      throw new Error("PassControl: refusing to send a visa outside the configured gateway provider path.");
    }
    // Keep a pristine template so a Request input retains its method and body and
    // each send gets an unread clone — clone() tees the body, streams included.
    // That tee only covers the template's OWN body: a non-null `init.body` travels
    // beside the clone and overrides it, so the effective body of every attempt is
    // `init.body` when there is one. isReplayableBody decides on that basis alone.
    const requestTemplate = inputRequest?.clone() ?? null;
    const canReplay = isReplayableBody(init.body);
    const send = async (visa: string): Promise<Response> => {
      const requestHeaders = inputRequest?.headers;
      const headers = new Headers(init.headers ?? requestHeaders);
      // The visa is the credential. Set it as Authorization (the gateway prefers
      // Bearer) and strip any x-api-key the SDK added so only the visa travels.
      headers.set("authorization", `Bearer ${visa}`);
      headers.delete("x-api-key");
      if (this.pqVisas) {
        headers.set("x-passcontrol-proof", this.pqVisas.createProof(visa, init.method ?? inputRequest?.method ?? "GET", target));
      }
      return this.transport(requestTemplate?.clone() ?? target.toString(), {
        ...init, headers, ...(this.pqVisas ? { redirect: "manual" } : {}),
      });
    };

    if (this.pqVisas) return this.pqVisas.fetchWithVisa(send, { retry: canReplay });

    let res = await send(await this.getVisa());
    if (res.status === 401) {
      // The gateway rejected this visa, so stop serving it either way — a caller
      // we cannot retry for still deserves a fresh visa on its next call.
      this.invalidate();
      if (canReplay) {
        // Release the rejected response's body before replacing it; an unread
        // body holds its connection open until the runtime collects it.
        void res.body?.cancel().catch(() => {});
        res = await send(await this.getVisa());
      }
    }
    return res;
  };

  /** Options to spread into an OpenAI/Anthropic SDK constructor. The fetch wrapper
   *  owns auth, so `apiKey` is a non-secret placeholder (the SDK requires one). */
  clientOptions(provider: ProviderId): { baseURL: string; apiKey: string; fetch: typeof fetch } {
    return {
      baseURL: `${this.gateway}/api/v1/${provider}`,
      apiKey: "passcontrol-visa",
      fetch: this.fetch,
    };
  }
}
