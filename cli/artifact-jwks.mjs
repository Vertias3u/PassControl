import cloudRoot from "./cloud-root.json" with { type: "json" };

export const DEFAULT_AGENT_ISSUER = cloudRoot.issuer;
export const CLOUD_ROOT_THUMBPRINT = cloudRoot.thumbprint;

// These deployment-independent caps are the same for both PQ algorithms.
export const JWKS_BYTES = 262_144;
export const DOOR_TOKEN_MAX_CHARS = 65_536;
export const JWKS_PATH = "/.well-known/jwks.json";
export const PQ_ANCHOR_PATH = "/.well-known/passcontrol-pq-root.json";

export async function boundedResponseText(response, cap = JWKS_BYTES, signal) {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > cap)) throw new Error("document too large");
  if (!response.body) throw new Error("missing document");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > cap) throw new Error("document too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function readJwks(response) {
  // A custom transport may provide a pre-parsed JSON adapter.
  if (!response.headers && !response.body) {
    const document = await response.json();
    if (new TextEncoder().encode(JSON.stringify(document)).length > JWKS_BYTES) throw new Error("document too large");
    return document;
  }
  return JSON.parse(await boundedResponseText(response));
}

export const AGENT_NOT_PERMISSION = "A valid passport is not permission; the receiving service decides.";

/** URL canonicalisation must never turn a human lookalike into a trusted name. */
export function doorOrigin(raw) {
  if (typeof raw !== "string" || !/^[\x21-\x7e]+$/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    if (url.hostname.endsWith(".") || url.hostname.split(".").some((label) => label.startsWith("xn--"))) return null;
    // Accept only the canonical origin, optionally ending in '/'. This also
    // rejects explicit :443, backslashes, percent-encoded hosts and userinfo.
    if (raw !== url.origin && raw !== `${url.origin}/`) return null;
    return url.origin;
  } catch { return null; }
}

/** Bound the response body and the transport, including injected fetch implementations. */
export async function fetchPinnedJson(url, transport, revalidate = false, statusPolicy) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await transport(url, { signal, redirect: "error", credentials: "omit",
          ...(revalidate ? { cache: "no-cache" } : {}) });
        signal.throwIfAborted();
        if (response.redirected || (response.url && response.url !== url)) throw new Error("document unavailable");
        if (statusPolicy === "optional") {
          if (response.status !== 200) {
            void response.body?.cancel().catch(() => {});
            if (response.status === 404) return undefined;
            throw new Error("document unavailable");
          }
        } else if (!response.ok && response.status !== statusPolicy) {
          throw new Error("document unavailable");
        }
        return JSON.parse(await boundedResponseText(response, JWKS_BYTES, signal));
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("document timed out")); }, 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Validate the raw authority before URL parsing can normalize a lookalike. */
export function loopbackInstanceOrigin(raw) {
  if (typeof raw !== "string") return null;
  const match = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/.exec(raw);
  if (match?.[0] !== raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/** Accept a canonical HTTPS origin (optional final slash) or an exact HTTP loopback host. */
export function instanceRootOrigin(raw) {
  if (typeof raw !== "string" || !raw.startsWith("https://")) return loopbackInstanceOrigin(raw);
  try {
    const { origin } = new URL(raw);
    return raw === origin || raw === origin + "/" ? origin : null;
  } catch {
    return null;
  }
}

/** Door artifacts keep their HTTPS origin checks and add HTTP only for PQ instance issuers. */
export function instanceArtifactOrigin(raw) {
  return doorOrigin(raw) ?? loopbackInstanceOrigin(raw);
}
