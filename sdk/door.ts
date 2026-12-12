/** HTTP failure from a pinned document fetch; transport failures remain ordinary errors. */
export class DoorDocumentError extends Error {
  constructor(readonly status: number) { super('document unavailable'); }
}

// Shared trust and bounded transport for the token and HTTP-signature doors.
/** The hosted issuer is the only default trust anchor. Self-host trust is explicit. */
export { DEFAULT_AGENT_ISSUER, AGENT_NOT_PERMISSION, doorOrigin } from "../cli/artifact-jwks.mjs";
const DOCUMENT_TTL_MS = 300_000;
const DOCUMENT_TIMEOUT_MS = 3_000;

type CachedDocument = { text: string; etag: string | null; expires: number };
// Transport-local caches prevent a custom fetch from poisoning another caller's
// trust context. WeakMap also releases caches when that transport is discarded.
const doorDocuments = new WeakMap<typeof fetch, Map<string, CachedDocument>>();
const doorPending = new WeakMap<typeof fetch, Map<string, Promise<string>>>();

export async function doorDocument(url: string, transport: typeof fetch, cap: number, policy?: { revalidate: true; mediaType?: string }): Promise<string> {
  let cache = doorDocuments.get(transport);
  if (!cache) { cache = new Map(); doorDocuments.set(transport, cache); }
  const cached = cache.get(url);
  if (!policy?.revalidate && cached && cached.expires > Date.now()) return cached.text;
  let pending = doorPending.get(transport);
  if (!pending) { pending = new Map(); doorPending.set(transport, pending); }
  const existing = pending.get(url);
  if (existing) return existing;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const task = Promise.race([
    (async () => {
      const response = await transport(url, {
        redirect: "error", signal: controller.signal, credentials: "omit",
        ...(policy?.revalidate && !policy.mediaType ? { cache: "no-cache" as const } : {}),
        headers: { ...(cached?.etag ? { "if-none-match": cached.etag } : {}), ...(policy?.mediaType ? { accept: policy.mediaType } : {}) },
      });
      if (controller.signal.aborted) throw new Error("timeout");
      if (response.redirected || (response.url && response.url !== url)) throw new Error("redirect");
      if (response.status === 304 && cached) {
        cache.set(url, { ...cached, expires: Date.now() + DOCUMENT_TTL_MS });
        return cached.text;
      }
      if (!response.ok || response.status >= 300) throw new DoorDocumentError(response.status);
      if (policy?.mediaType && response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== policy.mediaType) throw new Error("wrong directory media type");
      const length = response.headers.get("content-length");
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > cap)) throw new Error("document too large");
      if (!response.body) throw new Error("empty document");
      const reader = response.body.getReader();
      const cancel = () => { void reader.cancel().catch(() => {}); };
      controller.signal.addEventListener("abort", cancel, { once: true });
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) throw new Error("timeout");
          if (done) break;
          size += value.byteLength;
          if (size > cap) throw new Error("document too large");
          chunks.push(value);
        }
      } finally {
        // Do not await cancel: a hostile stream can leave that promise pending.
        controller.signal.removeEventListener("abort", cancel);
        cancel();
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (controller.signal.aborted) throw new Error("timeout");
      // A bounded cache per transport; entries are only for explicitly trusted origins.
      if (cache.size >= 128 && !cache.has(url)) cache.delete(cache.keys().next().value!);
      cache.set(url, { text, etag: response.headers.get("etag"), expires: Date.now() + DOCUMENT_TTL_MS });
      return text;
    })(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, DOCUMENT_TIMEOUT_MS);
    }),
  ]).finally(() => { clearTimeout(timer); pending.delete(url); });
  pending.set(url, task);
  return task;
}

/** No network request may be directed to a local/private address, even if opted in. */
export function publicDirectoryHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.startsWith("[")) return false;
  if (!host.includes(".")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number) as [number, number];
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)));
  }
  return true;
}

export async function readDirectoryPass(issuer: string, passport: string, pid: string, transport: typeof fetch) {
  const record = JSON.parse(await doorDocument(`${issuer}/agents/${passport}/passes/${pid}`, transport, 65_536,
    { revalidate: true, mediaType: "application/json" }));
  return {
    certificate: record?.certificate,
    revokedAt: record?.revoked_at === null ? null
      : typeof record?.revoked_at === "string" ? Date.parse(record.revoked_at) / 1000 : NaN,
  };
}
