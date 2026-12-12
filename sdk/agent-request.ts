import { authenticatedCutover, type ArchiveEvidence } from "../cli/archive-verification.mjs";
import { findPinnedRoot } from "../cli/pq-artifact-verification.mjs";
import { fetchPinnedJson, JWKS_PATH } from "../cli/artifact-jwks.mjs";
import { acceptSignature, LATTICE_REFUSAL, SIGNATURES_PAUSED } from "../cli/artifact-policy.mjs";
// PassControl's deliberately narrow RFC 9421 / Web Bot Auth request profile.
import { deriveEd25519PublicKey, signEd25519 } from "../cli/ed25519-signing.mjs";
import { ed25519JwkThumbprint } from "../cli/ed25519-thumbprint.mjs";
import { verifyEd25519Zip215False } from "../cli/ed25519-verification.mjs";
import { doorOrigin, doorDocument, DoorDocumentError, DEFAULT_AGENT_ISSUER, AGENT_NOT_PERMISSION, publicDirectoryHost, readDirectoryPass } from "./door.js";

import { INSTANCE_ALG, ROOT_ALG, jwkToPublicKey, parsePassId, parsePassportId, passIdFor,
  b64url as encodeBase64url, sign, verifyArtifactPass, verifySignature } from "../cli/pq-core.mjs";
import type { ArtifactPolicy } from "../cli/artifact-policy.mjs";
import { checkArtifactPassRevocations } from "./verify.js";

import type { ActiveBoardingPass } from "../cli/pass-manager.mjs";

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
/** Sign the JSON proof accepted by POST /api/auth/agent-token. */
export function createAgentTokenProof(options: { passportId: string; pass: ActiveBoardingPass; audience: string; ttl?: number }) {
  const { passportId, pass, audience, ttl } = options;
  const bytes = enc.encode(JSON.stringify({
    passport_id: passportId, pid: pass.pid, ts: Date.now(), nonce: crypto.randomUUID(),
    aud: audience, ...(ttl === undefined ? {} : { ttl }), purpose: "agent-token",
  }));
  return { payload: b64url(bytes), signature: b64url(sign(INSTANCE_ALG, pass.key, bytes)) };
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
  privateKey?: Uint8Array | string;
  /** Current boarding pass for an slh1. passport. */
  pass?: ActiveBoardingPass;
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
  const passport = parsePassportId(options.passportId);
  if (!issuer || !passport || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 300) throw new Error("Invalid agent signing options");
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.hash || url.username || url.password) throw new Error("An HTTPS target without credentials or fragment is required");
  const pass = options.pass;
  const pq = passport.alg === ROOT_ALG;
  const created = Math.floor(Date.now() / 1000);
  let seed: Uint8Array | undefined;
  let kid: string;
  if (pq) {
    if (!pass || created < pass.nbf || created >= pass.exp ||
        passIdFor({ kty: "AKP", alg: INSTANCE_ALG, pub: encodeBase64url(pass.key.publicKey) }) !== pass.pid) {
      throw new Error("A current boarding pass is required");
    }
    kid = pass.pid;
  } else {
    seed = typeof options.privateKey === "string" ? fromB64url(options.privateKey) : options.privateKey;
    if (pass || !(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("A 32-byte Ed25519 private seed is required");
    kid = ed25519JwkThumbprint(b64url(deriveEd25519PublicKey(seed)));
  }
  const directory = `${issuer}/agents/${options.passportId}/keys`;
  const headers = new Headers(request.headers);
  if (options.mandate) headers.set(MANDATE_INTENT_HEADER, mandateIntentValue(options.mandate));
  const components = [...BASE_COMPONENTS];
  if (headers.has("agent-token")) components.push('"agent-token"');
  if (headers.has(MANDATE_INTENT_HEADER)) components.push(`"${MANDATE_INTENT_HEADER}"`);
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const params = `(${components.join(" ")});created=${created};expires=${created + ttl};keyid="${kid}"${pq ? "" : ';alg="ed25519"'};tag="${mandateTag(headers.get("agent-token"))}";nonce="${nonce}"`;
  const signingRequest = new Request(request.clone(), {headers});
  const message = signatureBase(signingRequest, directory, params, components);
  const signature = pass ? sign(INSTANCE_ALG, pass.key, message) : signEd25519(message, seed!);
  headers.set("signature-agent", `pc="${directory}"`);
  headers.set("signature-input", `pc=${params}`);
  headers.set("signature", `pc=:${btoa(String.fromCharCode(...signature))}:`);
  return new Request(request.clone(), { headers });
}

export interface VerifyAgentRequestOptions extends ArtifactPolicy {
  /** Same exact ASCII HTTPS origin trust rules as verifyAgent. Replaces defaults. */
  trustedIssuers?: string[];
  /** Maximum age and lifetime, in seconds. Default: 300. */
  maxAgeSeconds?: number;
  fetch?: typeof fetch;
  archive?: Pick<ArchiveEvidence, "seal">;
  seenNonce?: SeenNonce;
  /** Maximum age of both signed revocation documents. Defaults to 300 seconds. */
  revocation?: { maxAgeSeconds: number };
}
export type VerifyAgentRequestResult =
  | { ok: true; passport: string; issuer: string; keyid: string; signatureAgent: string; nonce: string; expires: number; notPermission: string }
  | { ok: false; reason: typeof LATTICE_REFUSAL; message: string }
  | { ok: false; reason: "replay" | "malformed" | "invalid_options" | "untrusted_issuer" | "unsupported_algorithm" | "expired" | "not_yet_valid" | "too_old" | "directory_unavailable" | "archive_unavailable" | "unknown_key" | "bad_signature" | "revocation_unavailable" | "stale_revocations" | "revoked" };

/**
 * Verify this request as observed at the receiving service. A strict, single-
 * signature RFC 9421 profile: required components only, no extension parameters.
 * Body bytes are not covered; PassControl-Act binds mandate check intent.
 * Agent-Token is covered whenever present. A nonce is required; provide seenNonce
 * for atomic replay protection at a door (separate from live-check idempotency).
 */
export async function verifyAgentRequest(request: Request, options: VerifyAgentRequestOptions = {}): Promise<VerifyAgentRequestResult> {
  if (acceptSignature({ artifact: "request_signature", alg: INSTANCE_ALG }) === LATTICE_REFUSAL) {
    return { ok: false, reason: LATTICE_REFUSAL, message: SIGNATURES_PAUSED };
  }
  const maxAge = options.maxAgeSeconds ?? 300;
  const freshness = options.revocation?.maxAgeSeconds ?? 300;
  if (!Number.isFinite(maxAge) || maxAge <= 0 || !Number.isFinite(freshness) || freshness <= 0) return { ok: false, reason: "invalid_options" };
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
    if (![5, 6].includes(params.size) || !["created", "expires", "keyid", "tag", "nonce"].every(p => params.has(p)) ||
        (params.size === 6 && !params.has("alg")) ||
        params.get("tag") !== `"${mandateTag(request.headers.get("agent-token"))}"` ||
        !/^"[A-Za-z0-9_-]{22,128}"$/.test(params.get("nonce")!)) return { ok: false, reason: "malformed" };
    const createdRaw = params.get("created")!, expiresRaw = params.get("expires")!;
    if (!/^(0|[1-9][0-9]{0,14})$/.test(createdRaw) || !/^(0|[1-9][0-9]{0,14})$/.test(expiresRaw)) return { ok: false, reason: "malformed" };
    const created = Number(createdRaw), expires = Number(expiresRaw), now = Math.floor(Date.now()/1000);
    if (expires <= now || expires <= created) return { ok: false, reason: "expired" };
    if (created > now) return { ok: false, reason: "not_yet_valid" };
    if (now - created > maxAge || expires - created > maxAge) return { ok: false, reason: "too_old" };
    const keyid = params.get("keyid")!.slice(1, -1);
    if (!/^"[A-Za-z0-9_.-]+"$/.test(params.get("keyid")!)) return { ok: false, reason: "malformed" };
    // Preserve the raw authority until doorOrigin has rejected URL normalization.
    const directoryMatch = /^([a-z*][a-z0-9_.*-]*)="(https:\/\/([^/"\\]+)\/agents\/((?:slh1\.)?[A-Za-z0-9_-]{43})\/keys)"$/u.exec(agent);
    if (!directoryMatch || directoryMatch[1] !== label) return { ok: false, reason: "untrusted_issuer" };
    const directory = directoryMatch[2]!, passport = directoryMatch[4]!;
    const issuer = doorOrigin(`https://${directoryMatch[3]}`);
    const trusted = (options.trustedIssuers ?? [DEFAULT_AGENT_ISSUER]).map(doorOrigin);
    if (!issuer || !trusted.includes(issuer) || !publicDirectoryHost(new URL(issuer).hostname) || !parsePassportId(passport)) return { ok: false, reason: "untrusted_issuer" };
    const pq = parsePassportId(passport)?.alg === ROOT_ALG;
    if (acceptSignature({ artifact: "request_signature", alg: pq ? INSTANCE_ALG : "EdDSA", iat: created, policy: { ...options, strictCutover: true } })) {
      return { ok: false, reason: "unsupported_algorithm" };
    }
    if (pq ? params.has("alg") : params.get("alg") !== '"ed25519"') return { ok: false, reason: "unsupported_algorithm" };
    if (pq ? !parsePassId(keyid) : keyid.length !== 43 || fromB64url(keyid).length !== 32) return { ok: false, reason: "malformed" };
    const sigMatch = /^([a-z*][a-z0-9_.*-]*)=:([A-Za-z0-9+/]+={1,2}):$/u.exec(signature);
    if (!sigMatch || sigMatch[1] !== label) return { ok: false, reason: "malformed" };
    const sigBytes = Uint8Array.from(atob(sigMatch[2]!), c => c.charCodeAt(0));
    if (sigBytes.length !== (pq ? 2420 : 64) ||
        btoa(String.fromCharCode(...sigBytes)) !== sigMatch[2]) return { ok: false, reason: "malformed" };
    const transport = options.fetch ?? fetch;
    const message = signatureBase(request, directory, input.slice(label.length + 1), components);
    if (pq) {
      let record;
      try {
        record = await readDirectoryPass(issuer, passport, keyid, transport);
      } catch (error) {
        return { ok: false, reason: error instanceof DoorDocumentError && error.status === 404 ? "unknown_key" : "directory_unavailable" };
      }
      const pass = verifyArtifactPass(record, { issuer, passport, pid: keyid, created });
      if (!pass) return { ok: false, reason: "unknown_key" };
      const key = jwkToPublicKey(pass.key);
      if (!key || !verifySignature(INSTANCE_ALG, key, message, sigBytes)) return { ok: false, reason: "bad_signature" };
      const reason = await checkArtifactPassRevocations({ issuer, passport, pid: keyid, created, freshness, transport, policy: options });
      if (reason) return { ok: false, reason };
    } else {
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
      // The directory can publish multiple keys during rotation. Bind the proof to the selected passport.
      if (key.kty !== "OKP" || key.crv !== "Ed25519" || key.x !== passport ||
        ed25519JwkThumbprint(key.x) !== keyid || key.d !== undefined || (key.alg !== undefined && key.alg !== "EdDSA") || (key.use !== undefined && key.use !== "sig") ||
        (key.nbf !== undefined && (!Number.isSafeInteger(key.nbf) || (key.nbf as number) > keyTime)) ||
        (key.exp !== undefined && (!Number.isSafeInteger(key.exp) || (key.exp as number) <= keyTime))) return { ok: false, reason: "unknown_key" };
      if (!verifyEd25519Zip215False(sigBytes, message, fromB64url(key.x))) return { ok: false, reason: "bad_signature" };
      const { pin } = findPinnedRoot(options.pinnedRoots, issuer);
      if (pin === null) return { ok: false, reason: "archive_unavailable" };
      if (pin !== undefined) {
        const jwks = await fetchPinnedJson(issuer + JWKS_PATH, transport).catch(() => null) as { keys?: unknown } | null;
        if (!Array.isArray(jwks?.keys)) return { ok: false, reason: "archive_unavailable" };
        const archive = await authenticatedCutover(issuer, jwks.keys, options);
        if (!archive.ok) return archive;
        const { cutover } = archive;
        if (cutover !== undefined && acceptSignature({ artifact: "request_signature", alg: "EdDSA", iat: created, policy: { cutover } })) {
          return { ok: false, reason: "unsupported_algorithm" };
        }
      }
    }
    // Network time is inside the lifetime too, including an ETag revalidation.
    if (Math.floor(Date.now()/1000) >= expires) return { ok: false, reason: "expired" };
    const nonce=params.get("nonce")!.slice(1,-1);
    if (options.seenNonce && !(await options.seenNonce.claim(`${issuer}|${passport}|${nonce}`, expires, passport))) return {ok:false,reason:"replay"};
    return { ok: true, passport, issuer, keyid, signatureAgent: directory, nonce, expires, notPermission: AGENT_NOT_PERMISSION };
  } catch { return { ok: false, reason: "malformed" }; }
}
