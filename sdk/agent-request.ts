// PassControl's deliberately narrow RFC 9421 / Web Bot Auth request profile.
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { doorOrigin, doorDocument, DoorDocumentError, DEFAULT_AGENT_ISSUER, AGENT_NOT_PERMISSION } from "./door.js";

const enc = new TextEncoder();
const BASE_COMPONENTS = ['"@authority"', '"@method"', '"@target-uri"', '"signature-agent";key="pc"'];
export const MANDATE_REQUEST_TAG = "passcontrol-mandate";
export const MANDATE_INTENT_HEADER = "passcontrol-act";
export interface MandateIntent { id: string; act: "read" | "create" | "buy" | "send_message" | "sign_up"; amount?: { value: number; currency: string }; commit: boolean }
/** Canonical signed check intent. Origin is deliberately absent: it comes from aud. */
export function mandateIntentValue(i: MandateIntent): string {
  return b64url(enc.encode(JSON.stringify({id:i.id,act:i.act,...(i.amount?{amount:{value:i.amount.value,currency:i.amount.currency}}:{}),commit:i.commit})));
}
function mandateTag(token: string | null): string {
  if (!token) return "web-bot-auth";
  try { return JSON.parse(new TextDecoder().decode(fromB64url(token.split(".")[1]!))).mnd !== undefined ? MANDATE_REQUEST_TAG : "web-bot-auth"; }
  catch { throw new Error("Malformed Agent-Token"); }
}
/** Atomic claim, called only after cryptographic verification. Scope is issuer+passport+nonce. */
export interface SeenNonce { claim(key: string, expiresAt: number, passport?: string): boolean | Promise<boolean> }
/**
 * For one process and low volume only. Defaults to 10,000 total entries and
 * 1,000 per passport; either full quota refuses with replay, without evicting
 * unexpired nonces. Production doors should back SeenNonce with shared storage
 * (Redis SET NX with expiry). expiresAt is Unix seconds.
 */
export class MemorySeenNonce implements SeenNonce {
  private entries = new Map<string, { expiresAt: number; passport: string }>();
  constructor(private readonly capacity = 10_000, private readonly perPassportCapacity = 1_000) {}
  claim(key: string, expiresAt: number, passport = key.split('|')[1] ?? ''): boolean {
    const now=Math.floor(Date.now()/1000);
    let held = 0;
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(k);
      else if (entry.passport === passport) held++;
    }
    if (this.entries.has(key) || this.entries.size >= this.capacity || held >= this.perPassportCapacity || expiresAt <= now) return false;
    this.entries.set(key, { expiresAt, passport }); return true;
  }
}
export const AGENT_DIRECTORY_MEDIA_TYPE = "application/http-message-signatures-directory+json";
function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid base64url");
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  if (b64url(bytes) !== value) throw new Error("Noncanonical base64url");
  return bytes;
}
function thumbprint(x: string): string {
  return b64url(sha256(enc.encode(JSON.stringify({ crv: "Ed25519", kty: "OKP", x }))));
}
function passportSelector(id: string): boolean {
  try { return id.length === 43 && fromB64url(id).length === 32 && !ed25519.Point.fromHex(fromB64url(id), false).isSmallOrder(); }
  catch { return false; }
}
function signatureBase(request: Request, directory: string, params: string, components = ['"@authority"', '"@method"', '"@target-uri"', '"signature-agent";key="pc"']): Uint8Array {
  const url = new URL(request.url);
  const lines = components.map(component => {
    const value = component === '"@authority"' ? url.host : component === '"@method"' ? request.method :
      component === '"@target-uri"' ? url.href : component.startsWith('"signature-agent";') ? `"${directory}"` : request.headers.get(component.slice(1,-1)) ?? '';
    return `${component}: ${value}`;
  });
  return enc.encode([...lines, `"@signature-params": ${params}`].join("\n"));
}
export interface SignAgentRequestOptions {
  /** Public passport id used to select the per-agent directory. */
  passportId: string;
  /** Ed25519 32-byte private seed, or its canonical base64url spelling. */
  privateKey: Uint8Array | string;
  issuer: string;
  /** Seconds, from 1 to 300; defaults to 300. */
  expiresIn?: number;
  /** Binds act, amount and commit to the request, for a live mandate check. */
  mandate?: MandateIntent;
}
/** Returns a new request, preserving the original headers and body. */
export async function signAgentRequest(request: Request, options: SignAgentRequestOptions): Promise<Request> {
  const issuer = doorOrigin(options.issuer);
  const ttl = options.expiresIn ?? 300;
  if (!issuer || !passportSelector(options.passportId) || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 300) throw new Error("Invalid agent signing options");
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.hash || url.username || url.password) throw new Error("An HTTPS target without credentials or fragment is required");
  const seed = typeof options.privateKey === "string" ? fromB64url(options.privateKey) : options.privateKey;
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("A 32-byte Ed25519 private seed is required");
  const kid = thumbprint(b64url(ed25519.getPublicKey(seed)));
  const directory = `${issuer}/agents/${options.passportId}/keys`;
  const created = Math.floor(Date.now() / 1000);
  const headers = new Headers(request.headers);
  if (options.mandate) headers.set(MANDATE_INTENT_HEADER, mandateIntentValue(options.mandate));
  const components = [...BASE_COMPONENTS];
  if (headers.has("agent-token")) components.push('"agent-token"');
  if (headers.has(MANDATE_INTENT_HEADER)) components.push(`"${MANDATE_INTENT_HEADER}"`);
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const params = `(${components.join(" ")});created=${created};expires=${created + ttl};keyid="${kid}";alg="ed25519";tag="${mandateTag(headers.get("agent-token"))}";nonce="${nonce}"`;
  const signingRequest = new Request(request.clone(), {headers});
  const signature = ed25519.sign(signatureBase(signingRequest, directory, params, components), seed);
  headers.set("signature-agent", `pc="${directory}"`);
  headers.set("signature-input", `pc=${params}`);
  headers.set("signature", `pc=:${btoa(String.fromCharCode(...signature))}:`);
  return new Request(request.clone(), { headers });
}

export interface VerifyAgentRequestOptions {
  /** Same exact ASCII HTTPS origin trust rules as verifyAgent. Replaces defaults. */
  trustedIssuers?: string[];
  /** Maximum age and lifetime, in seconds. Default: 300. */
  maxAgeSeconds?: number;
  fetch?: typeof fetch;
  seenNonce?: SeenNonce;
}
export type VerifyAgentRequestResult =
  | { ok: true; passport: string; issuer: string; keyid: string; signatureAgent: string; nonce: string; expires: number; notPermission: string }
  | { ok: false; reason: "replay" | "malformed" | "invalid_options" | "untrusted_issuer" | "unsupported_algorithm" | "expired" | "not_yet_valid" | "too_old" | "directory_unavailable" | "unknown_key" | "bad_signature" };

/** No network request may be directed to a local/private address, even if opted in. */
function publicDirectoryHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.startsWith("[")) return false;
  if (!host.includes(".")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number) as [number, number];
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)));
  }
  return true;
}

/**
 * Verify this request as observed at the receiving service. A strict, single-
 * signature RFC 9421 profile: required components only, no extension parameters.
 * Body bytes are not covered; PassControl-Act binds mandate check intent.
 * Agent-Token is covered whenever present. A nonce is required; provide seenNonce
 * for atomic replay protection at a door (separate from live-check idempotency).
 */
export async function verifyAgentRequest(request: Request, options: VerifyAgentRequestOptions = {}): Promise<VerifyAgentRequestResult> {
  const maxAge = options.maxAgeSeconds ?? 300;
  if (!Number.isFinite(maxAge) || maxAge <= 0) return { ok: false, reason: "invalid_options" };
  try {
    const input = request.headers.get("signature-input");
    const agent = request.headers.get("signature-agent");
    const signature = request.headers.get("signature");
    if (!input || !agent || !signature || [input, agent, signature].some(h => h.length > 8192)) return { ok: false, reason: "malformed" };
    const target = new URL(request.url);
    if (target.protocol !== "https:" || target.hash || target.username || target.password) return { ok: false, reason: "malformed" };
    const match = /^([a-z*][a-z0-9_.*-]*)=(\([^)]*\))((?:;[a-z]+=(?:"[^"\\]*"|[0-9]+))+)$/u.exec(input);
    if (!match) return { ok: false, reason: "malformed" };
    const [, label, covered, rawParams] = match as unknown as [string, string, string, string];
    const components = covered.slice(1, -1).split(" ");
    const required = ['"@authority"', '"@method"', '"@target-uri"', `"signature-agent";key="${label}"`];
    if (request.headers.has("agent-token")) required.push('"agent-token"');
    if (request.headers.has(MANDATE_INTENT_HEADER)) required.push(`"${MANDATE_INTENT_HEADER}"`);
    if (components.length !== required.length || new Set(components).size !== required.length || required.some(c => !components.includes(c))) return { ok: false, reason: "malformed" };
    const params = new Map<string, string>();
    for (const p of rawParams.matchAll(/;([a-z]+)=("[^"\\]*"|[0-9]+)/g)) {
      if (params.has(p[1]!)) return { ok: false, reason: "malformed" };
      params.set(p[1]!, p[2]!);
    }
    if (params.size !== 6 || !["created", "expires", "keyid", "alg", "tag", "nonce"].every(p => params.has(p)) || params.get("tag") !== `"${mandateTag(request.headers.get("agent-token"))}"` || !/^"[A-Za-z0-9_-]{22,128}"$/.test(params.get("nonce")!)) return { ok: false, reason: "malformed" };
    if (params.get("alg") !== '"ed25519"') return { ok: false, reason: "unsupported_algorithm" };
    const createdRaw = params.get("created")!, expiresRaw = params.get("expires")!;
    if (!/^(0|[1-9][0-9]{0,14})$/.test(createdRaw) || !/^(0|[1-9][0-9]{0,14})$/.test(expiresRaw)) return { ok: false, reason: "malformed" };
    const created = Number(createdRaw), expires = Number(expiresRaw), now = Math.floor(Date.now()/1000);
    if (expires <= now || expires <= created) return { ok: false, reason: "expired" };
    if (created > now) return { ok: false, reason: "not_yet_valid" };
    if (now - created > maxAge || expires - created > maxAge) return { ok: false, reason: "too_old" };
    const keyid = params.get("keyid")!.slice(1, -1);
    if (!/^"[A-Za-z0-9_-]{43}"$/.test(params.get("keyid")!) || fromB64url(keyid).length !== 32) return { ok: false, reason: "malformed" };
    // Preserve the raw authority until doorOrigin has rejected URL normalization.
    const directoryMatch = /^([a-z*][a-z0-9_.*-]*)="(https:\/\/([^/"\\]+)\/agents\/([A-Za-z0-9_-]{43})\/keys)"$/u.exec(agent);
    if (!directoryMatch || directoryMatch[1] !== label) return { ok: false, reason: "untrusted_issuer" };
    const directory = directoryMatch[2]!, passport = directoryMatch[4]!;
    const issuer = doorOrigin(`https://${directoryMatch[3]}`);
    const trusted = (options.trustedIssuers ?? [DEFAULT_AGENT_ISSUER]).map(doorOrigin);
    if (!issuer || !trusted.includes(issuer) || !publicDirectoryHost(new URL(issuer).hostname) || !passportSelector(passport)) return { ok: false, reason: "untrusted_issuer" };
    const sigMatch = /^([a-z*][a-z0-9_.*-]*)=:([A-Za-z0-9+/]{86}==):$/u.exec(signature);
    if (!sigMatch || sigMatch[1] !== label) return { ok: false, reason: "malformed" };
    const sigBytes = Uint8Array.from(atob(sigMatch[2]!), c => c.charCodeAt(0));
    if (btoa(String.fromCharCode(...sigBytes)) !== sigMatch[2]) return { ok: false, reason: "malformed" };
    let document: unknown;
    try {
      document = JSON.parse(await doorDocument(directory, options.fetch ?? fetch, 65_536, { revalidate: true, mediaType: AGENT_DIRECTORY_MEDIA_TYPE }));
    } catch (error) { return { ok: false, reason: error instanceof DoorDocumentError && error.status === 404 ? "unknown_key" : "directory_unavailable" }; }
    if (!document || typeof document !== "object" || !Array.isArray((document as { keys?: unknown }).keys)) return { ok: false, reason: "directory_unavailable" };
    const keys: unknown[] = (document as { keys: unknown[] }).keys;
    const matches = keys.filter((k): k is Record<string, unknown> => k !== null && typeof k === "object" && !Array.isArray(k) && (k as Record<string, unknown>).kid === keyid);
    if (matches.length !== 1) return { ok: false, reason: "unknown_key" };
    const key = matches[0]!;
    const keyTime = Math.floor(Date.now()/1000);
    if (key.kty !== "OKP" || key.crv !== "Ed25519" || typeof key.x !== "string" || !passportSelector(key.x) ||
      thumbprint(key.x) !== keyid || key.d !== undefined || (key.alg !== undefined && key.alg !== "EdDSA") || (key.use !== undefined && key.use !== "sig") ||
      (key.nbf !== undefined && (!Number.isSafeInteger(key.nbf) || (key.nbf as number) > keyTime)) ||
      (key.exp !== undefined && (!Number.isSafeInteger(key.exp) || (key.exp as number) <= keyTime))) return { ok: false, reason: "unknown_key" };
    if (!ed25519.verify(sigBytes, signatureBase(request, directory, input.slice(label.length + 1), components), fromB64url(key.x), { zip215: false })) return { ok: false, reason: "bad_signature" };
    // Network time is inside the lifetime too, including an ETag revalidation.
    if (Math.floor(Date.now()/1000) >= expires) return { ok: false, reason: "expired" };
    const nonce=params.get("nonce")!.slice(1,-1);
    if (options.seenNonce && !(await options.seenNonce.claim(`${issuer}|${passport}|${nonce}`, expires, passport))) return {ok:false,reason:"replay"};
    return { ok: true, passport, issuer, keyid, signatureAgent: directory, nonce, expires, notPermission: AGENT_NOT_PERMISSION };
  } catch { return { ok: false, reason: "malformed" }; }
}
