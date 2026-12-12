import { acceptSignature, LATTICE_REFUSAL } from "@/lib/crypto/registry";
// Work-visa (Scoped Access JWT) mint + verify. HS256 via jose.
//
// The same gateway mints and verifies, so a symmetric secret is appropriate.
// VISA_SECRET_PREV enables zero-downtime rotation: we sign with the current
// secret and accept either current or previous on verify.
import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { sha256 } from "@noble/hashes/sha256";
import { decodeAgentWireBase64 } from "@/cli/ed25519-verification.mjs";
import {
  bytesToBase64url,
  bytesToUtf8,
  utf8ToBytes,
} from "../encoding";
import { ALGS, ROOT_ALG, budgetFor, parsePassId, parsePassportId, verifySignature } from "../crypto/pq";

import { instanceIssuer } from "../crypto/instanceKey";
import { validateScopes } from "../validate";

export const VISA_ISS = "passport.gateway";
export const VISA_AUD = "llm-proxy";
/** Use the configured deployment origin. Unconfigured self-hosts retain the legacy
 * namespace; deployments sharing that fallback AND secrets are not isolated. */
export function visaIdentity(): { issuer: string; audience: string } {
  const issuer = instanceIssuer();
  return issuer ? { issuer, audience: `${issuer}/${VISA_AUD}` } : { issuer: VISA_ISS, audience: VISA_AUD };
}

export const VISA_VER = 5;
export const VISA_DELEGATED_VER = 6;
export const VISA_MISSION_VER = 7;

const PASS_ALG = "ML-DSA-44";
export const SENDER_PROOF_MAX_CHARS = budgetFor("senderProof", PASS_ALG)!;
const isPqPassport = (id: unknown) => parsePassportId(id)?.alg === "SLH-DSA-SHA2-128s";
const MISSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MISSION_HASH_RE = /^[0-9a-f]{64}$/;
export const SENDER_PROOF_HEADER = "x-passcontrol-proof";
export const SENDER_PROOF_WINDOW_SECONDS = 30;

export interface ScopeEntry {
  provider: string;
  models: string[];
}

export interface VisaClaims extends JWTPayload {
  sub: string; // root passport id
  pid: string | null; // null for an emergency root visa
  agid: string; // agent id
  uid: string; // owner user id (tenant-scoped kill + log scoping, no hot-path DB read)
  jti: string; // per-visa id
  scope: ScopeEntry[];
  bt: number | null; // budget_tokens snapshot at mint (null = unlimited)
  bc: number | null; // budget_cents snapshot at mint (null = no cost cap)
  st: number; // spent_tokens snapshot at mint (seeds the Redis counter NX)
  sc: number; // spent_microcents snapshot at mint (seeds the Redis cost counter NX)
  ver: number;
  cnf?: { jkt: string }; // RFC 7638 thumbprint of the acting pass's AKP key
  act?: VisaActor; // v6 only: who actually acts
  dc?: VisaDelegationLink[]; // v6 only: every link's cap, root first
  mid?: string; // v7 only: the mission's id
  mis?: string; // v7 only: the SHA-256 (hex) of the mission revision this visa was minted under
}

/** v6: the worker acting under a delegation. */
export interface VisaActor {
  sub: string; // the worker's passport id
  dlg: string; // the leaf delegation's jti
  dep: number; // the leaf's depth, 1 or 2
  ch: string; // SHA-256 of the whole chain, base64url (lib/delegation/chain.ts)
}

/** v6: one link of the chain, as the budget gate enforces it. */
export interface VisaDelegationLink {
  sub?: string; // signing passport, implicit from the visa root on the first link
  pid: string | null; // null for an emergency root link
  dlg: string;
  cap: number; // micro-cents, the most this link and everything under it may spend
  iat: number; // checked against the agent's delegation watermark
  exp: number;
}

const DELEGATION_JTI_RE = /^[A-Za-z0-9_-]{16,64}$/;
const isSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** Check the delegated layout before minting or accepting it. */
function delegationClaimsValid(root: string, act: unknown, dc: unknown, rootSigned: boolean): act is VisaActor {
  if (typeof act !== "object" || act === null || Array.isArray(act)) return false;
  const a = act as Record<string, unknown>;
  if (Object.keys(a).length !== 4) return false;
  if (!isPqPassport(a.sub)) return false;
  if (typeof a.dlg !== "string" || !DELEGATION_JTI_RE.test(a.dlg)) return false;
  if (a.dep !== 1 && a.dep !== 2) return false;
  if (typeof a.ch !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(a.ch)) return false;
  if (!Array.isArray(dc) || dc.length !== a.dep) return false;
  for (const [index, link] of dc.entries()) {
    if (typeof link !== "object" || link === null || Array.isArray(link)) return false;
    const l = link as Record<string, unknown>;
    const namesSigner = Object.hasOwn(l, "sub");
    if (Object.keys(l).length !== (namesSigner ? 6 : 5) || (rootSigned ? l.pid !== null : !parsePassId(l.pid))) return false;
    if (index === 0 && namesSigner && l.sub !== root) return false;
    if (index > 0 && !isPqPassport(l.sub)) return false;
    if (typeof l.dlg !== "string" || !DELEGATION_JTI_RE.test(l.dlg)) return false;
    if (!isSafeInt(l.cap) || l.cap < 0 || !isSafeInt(l.iat) || l.iat < 0 || !isSafeInt(l.exp)) return false;
    if (l.exp <= Math.floor(Date.now() / 1000) || l.exp <= l.iat) return false;
  }
  return dc[dc.length - 1].dlg === a.dlg;
}

export type SenderProofResult =
  | { ok: true; jti: string }
  | { ok: false; reason: "missing" | "invalid" | "clock_skew" | typeof LATTICE_REFUSAL };

/** Verify the request-bound ML-DSA-44 proof without mutating replay state.
 *  The caller burns the returned jti only after every signed field passes. */
export function verifySenderProof(input: {
  proof: string | null;
  method: string;
  url: string;
  visa: string;
  passPublicKey: Uint8Array;
  nowSeconds?: number;
}): SenderProofResult {
  const refusal = acceptSignature({ artifact: "sender_proof", alg: PASS_ALG });
  if (refusal === LATTICE_REFUSAL) return { ok: false, reason: refusal };
  if (!input.proof) return { ok: false, reason: "missing" };
  if (input.proof.length > SENDER_PROOF_MAX_CHARS) return { ok: false, reason: "invalid" };
  const parts = input.proof.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "invalid" };

  try {
    const payloadBytes = decodeAgentWireBase64(parts[0]);
    const signature = decodeAgentWireBase64(parts[1], ALGS[PASS_ALG].signatureBytes);
    if (!payloadBytes || !signature) return { ok: false, reason: "invalid" };
    const payload: unknown = JSON.parse(bytesToUtf8(payloadBytes));
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return { ok: false, reason: "invalid" };
    }
    const proof = payload as Record<string, unknown>;
    if (
      typeof proof.htm !== "string" ||
      typeof proof.htu !== "string" ||
      typeof proof.iat !== "number" ||
      !Number.isInteger(proof.iat) ||
      typeof proof.jti !== "string" ||
      proof.jti.length < 1 ||
      proof.jti.length > 128 ||
      typeof proof.vh !== "string"
    ) {
      return { ok: false, reason: "invalid" };
    }

    const requestUrl = new URL(input.url);
    const expectedHtu = `${requestUrl.origin}${requestUrl.pathname}`;
    if (proof.htm !== input.method.toUpperCase() || proof.htu !== expectedHtu) {
      return { ok: false, reason: "invalid" };
    }

    const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - proof.iat) > SENDER_PROOF_WINDOW_SECONDS) {
      return { ok: false, reason: "clock_skew" };
    }
    const expectedVisaHash = bytesToBase64url(sha256(utf8ToBytes(input.visa)));
    if (proof.vh !== expectedVisaHash) return { ok: false, reason: "invalid" };

    if (!verifySignature(PASS_ALG, { alg: PASS_ALG, publicKey: input.passPublicKey }, payloadBytes, signature)) {
      return { ok: false, reason: "invalid" };
    }
    return { ok: true, jti: proof.jti };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/** Pull the visa out of whichever header the caller's native SDK uses, so the
 *  gateway is drop-in: the OpenAI SDK sends `Authorization: Bearer <key>`, the
 *  Anthropic SDK sends `x-api-key: <key>`. Authorization Bearer is preferred;
 *  x-api-key is the fallback. The token is verified cryptographically afterwards,
 *  so accepting it from either header carries no extra trust. Returns "" if none. */
export function extractVisaToken(
  headers: Headers,
  // GitHub's clients (Octokit's `auth`, `gh`) send `Authorization: token <x>`.
  // Only the service route opts in, and the scheme is read LAST: a request
  // carrying Bearer or x-api-key reads exactly what it read before, so no
  // request that authenticates today changes. Owner decision 2026-09-30.
  options: { tokenScheme?: boolean } = {}
): string {
  const auth = headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    const t = auth.slice(7).trim();
    if (t) return t;
  }
  const apiKey = (headers.get("x-api-key") ?? "").trim();
  if (apiKey || !options.tokenScheme) return apiKey;
  if (auth.toLowerCase().startsWith("token ")) return auth.slice(6).trim();
  return "";
}

/**
 * A visa's lifetime, in seconds. Default 300, clamped to [300, 900].
 *
 * Exported because the visa carries a SNAPSHOT of the agent's scope (see
 * `mintVisa` below) and the proxy gates on `claims.scope`, not on the row. So
 * an edit to an agent's scope does not bite until the visa holding the old one
 * expires — and any UI explaining that delay must render this number rather
 * than say "5 minutes", which is wrong on any deployment that raised
 * VISA_TTL_SECONDS. Same rule as the advertised version string.
 */
export function visaTtlSeconds(): number {
  const raw = Number(process.env.VISA_TTL_SECONDS ?? "300");
  if (!Number.isFinite(raw)) return 300;
  return Math.min(900, Math.max(300, Math.floor(raw)));
}

export const VISA_SECRET_MIN_BYTES = 32;

/**
 * The secret as actually used for signing: surrounding whitespace is an artefact
 * of how the value was set (`openssl rand -base64 32 | pbcopy`, a dashboard
 * paste), not part of the secret. Returns null if there is no usable secret.
 *
 * Why this matters, given that reading it raw is self-consistent: VISA_SECRET_PREV
 * is set by a human copying the old value. If the old value carried a trailing
 * newline and the copy loses it, _PREV is a DIFFERENT key and every visa minted
 * before the rotation fails — the precise outage zero-downtime rotation exists to
 * prevent. Same class of trap as the CACHE_ENC_KEY newline (see aesgcm.ts).
 *
 * The floor is measured on the trimmed value because whitespace is not entropy.
 * The raw fallback exists only so that a deployment whose secret satisfies the
 * floor TODAY cannot be pushed below it by this change — that would throw on the
 * hot path and take mint and verify down together.
 *
 * Shared with lib/auth/passwordRecovery.ts, which reads the same variable and had
 * always trimmed it. tests/visa-secret-normalisation.test.ts pins the parity.
 */
export function normaliseVisaSecret(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (utf8ToBytes(trimmed).length >= VISA_SECRET_MIN_BYTES) return trimmed;
  if (utf8ToBytes(value).length >= VISA_SECRET_MIN_BYTES) return value;
  return null;
}

/**
 * Every key a token signed under `value` could legitimately carry: the
 * normalised form first (what we sign with), then the raw form when it differs.
 * Accepting the raw form is what makes deploying this change safe — a visa
 * minted moments ago by the previous build was signed with the untrimmed bytes
 * and must keep verifying until it expires. Both forms come from the same
 * operator-set material, so this grants no new capability to a forger.
 */
export function visaSecretCandidates(value: string | undefined): Uint8Array[] {
  const chosen = normaliseVisaSecret(value);
  if (chosen === null || value === undefined) return [];
  const out = [utf8ToBytes(chosen)];
  if (value !== chosen) out.push(utf8ToBytes(value));
  return out;
}

/** Non-empty by construction: the throw is the only path out of an unusable secret. */
function secretVariants(
  name: "VISA_SECRET" | "VISA_SECRET_PREV",
  value: string,
): [Uint8Array, ...Uint8Array[]] {
  const [primary, ...rest] = visaSecretCandidates(value);
  if (!primary) {
    throw new Error(`${name} must be at least ${VISA_SECRET_MIN_BYTES} bytes for HS256 visa signing`);
  }
  return [primary, ...rest];
}

function currentSecret(): Uint8Array {
  const s = process.env.VISA_SECRET;
  if (!s) throw new Error("VISA_SECRET is not set");
  return secretVariants("VISA_SECRET", s)[0];
}

function acceptedSecrets(): Uint8Array[] {
  const s = process.env.VISA_SECRET;
  if (!s) throw new Error("VISA_SECRET is not set");
  const secrets: Uint8Array[] = secretVariants("VISA_SECRET", s);
  // A whitespace-only _PREV means "no rotation in progress", not "broken secret".
  // Blanking a dashboard field leaves "" or "\n" far more often than it deletes
  // the variable, and `"\n"` is truthy — so testing the raw value here used to
  // enter the branch and throw. That throw is on the VERIFY path, which would
  // 500 every agent call. A cleared secret reads as absent.
  const prev = process.env.VISA_SECRET_PREV;
  if (prev && prev.trim()) {
    secrets.push(...secretVariants("VISA_SECRET_PREV", prev));
  }
  return secrets;
}

export interface MintVisaInput {
  passportId: string;
  pid: string | null;
  /** Absolute expiry in Unix seconds, bounded by the pass and any root grace. */
  expiresAt: number;
  /** Caller's Unix-second clock, so deadline checks and minting share one second. */
  nowSeconds?: number;
  agentId: string;
  userId: string;
  jti: string;
  scope: ScopeEntry[];
  budgetTokens: number | null;
  budgetCents: number | null;
  spentTokens: number;
  spentMicrocents: number;
  /** An active mission this agent is bound to. */
  mission?: { id: string; hash: string };
}

/**
 * Would verifyVisa accept this scope claim? Review #3 (1.9.0).
 *
 * verifyVisa runs validateScopes over `claims.scope` and refuses the whole visa on
 * any throw. allowed_scopes is jsonb the service-role client reads back without that
 * validator, so a malformed row used to mint a visa that failed on every call, which
 * an operator reads as a broken passport. Both doors ask this first and refuse with
 * `agent_scope_invalid`; both mints refuse to sign without it as a backstop.
 */
export function scopeIsMintable(scope: unknown): boolean {
  try {
    validateScopes(scope);
    return true;
  } catch {
    return false;
  }
}

function visaPassBinding(input: MintVisaInput, now: number): { jkt: string | null; ttl: number } {
  const jkt = parsePassId(input.pid);
  if (!isPqPassport(input.passportId) || (input.pid !== null && !jkt) ||
      acceptSignature({ artifact: "passport_login", alg: input.pid === null ? ROOT_ALG : PASS_ALG }) ||
      !Number.isSafeInteger(input.expiresAt)) {
    throw new Error("malformed pass binding for a visa");
  }
  const ttl = Math.min(visaTtlSeconds(), input.expiresAt - now);
  if (ttl <= 0) throw new Error("the pass binding has expired");
  return { jkt, ttl };
}

export async function mintVisa(input: MintVisaInput): Promise<{ token: string; expSeconds: number }> {
  if (!scopeIsMintable(input.scope)) throw new Error("malformed scope for a visa");
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const { jkt, ttl } = visaPassBinding(input, now);
  if (input.mission && (!MISSION_ID_RE.test(input.mission.id) || !MISSION_HASH_RE.test(input.mission.hash))) {
    throw new Error("malformed mission for a visa");
  }
  const token = await new SignJWT({
    agid: input.agentId,
    uid: input.userId,
    scope: input.scope,
    bt: input.budgetTokens,
    bc: input.budgetCents,
    st: input.spentTokens,
    sc: input.spentMicrocents,
    ver: input.mission ? VISA_MISSION_VER : VISA_VER,
    pid: input.pid,
    ...(jkt === null ? {} : { cnf: { jkt } }),
    ...(input.mission ? { mid: input.mission.id, mis: input.mission.hash } : {}),
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(visaIdentity().issuer)
    .setAudience(visaIdentity().audience)
    .setSubject(input.passportId)
    .setJti(input.jti)
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(currentSecret());
  return { token, expSeconds: ttl };
}

export interface MintDelegatedVisaInput extends MintVisaInput {
  /** The worker's key: the leaf link's `sub`. `passportId` stays the ROOT passport. */
  actor: string;
  delegationJti: string;
  depth: number;
  chainHash: string;
  links: VisaDelegationLink[];
}

/**
 * Mint a worker's visa after a pass-based exchange verifies the chain, revocations
 * and first-exchange record. The expiry also covers every delegation deadline.
 */
export async function mintDelegatedVisa(
  input: MintDelegatedVisaInput
): Promise<{ token: string; expSeconds: number }> {
  const act: VisaActor = { sub: input.actor, dlg: input.delegationJti, dep: input.depth, ch: input.chainHash };
  if (!delegationClaimsValid(input.passportId, act, input.links, input.pid === null)) throw new Error("malformed delegation for a visa");
  if (!scopeIsMintable(input.scope)) throw new Error("malformed scope for a visa");
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const { jkt, ttl: passTtl } = visaPassBinding(input, now);
  const ttl = Math.min(passTtl, ...input.links.map((l) => l.exp - now));
  if (ttl <= 0) throw new Error("the delegation has expired");
  const token = await new SignJWT({
    agid: input.agentId,
    uid: input.userId,
    scope: input.scope,
    bt: input.budgetTokens,
    bc: input.budgetCents,
    st: input.spentTokens,
    sc: input.spentMicrocents,
    ver: VISA_DELEGATED_VER,
    pid: input.pid,
    ...(jkt === null ? {} : { cnf: { jkt } }),
    act,
    dc: input.links.map((l) => ({
      ...(l.sub === undefined ? {} : { sub: l.sub }),
      pid: l.pid, dlg: l.dlg, cap: l.cap, iat: l.iat, exp: l.exp,
    })),
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(visaIdentity().issuer)
    .setAudience(visaIdentity().audience)
    .setSubject(input.passportId)
    .setJti(input.jti)
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(currentSecret());
  return { token, expSeconds: ttl };
}

/** Verify a visa against current (and previous) secrets. Returns claims or null. */
export async function verifyVisa(token: string): Promise<VisaClaims | null> {
  for (const secret of acceptedSecrets()) {
    try {
      const { payload } = await jwtVerify(token, secret, {
        issuer: visaIdentity().issuer,
        audience: visaIdentity().audience,
        requiredClaims: ["exp"],
        algorithms: ["HS256"],
      });
      const claims = payload as VisaClaims;
      // Reject any token missing a required claim or carrying an unexpected
      // version (jose has already enforced signature, alg, iss, aud, exp/nbf).
      // Identifiers are opaque safe strings (UUIDs in production; older callers
      // also mint short IDs). Never coerce arrays/objects into identity keys.
      const identifier = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
      if (!isPqPassport(claims.sub) ||
          !identifier(claims.agid) || !identifier(claims.uid) || !identifier(claims.jti)) return null;
      // Reuse registration's provider/model validator. Its throws are caught here.
      validateScopes(claims.scope);
      const accounting = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
      if (!accounting(claims.st) || !accounting(claims.sc)) return null;
      if (!(claims.bt === null || accounting(claims.bt))) return null;
      if (!(claims.bc === null || accounting(claims.bc))) return null;
      const jkt = parsePassId(claims.pid);
      if (acceptSignature({ artifact: "passport_login", alg: claims.pid === null ? ROOT_ALG : PASS_ALG }) ||
          (claims.pid === null ? "cnf" in claims : !jkt || claims.cnf?.jkt !== jkt)) return null;
      const carriesMission = "mis" in claims || "mid" in claims;
      const carriesDelegation = "act" in claims || "dc" in claims;
      switch (claims.ver) {
        case VISA_MISSION_VER:
          if (carriesDelegation) return null;
          if (typeof claims.mid !== "string" || !MISSION_ID_RE.test(claims.mid)) return null;
          if (typeof claims.mis !== "string" || !MISSION_HASH_RE.test(claims.mis)) return null;
          break;
        case VISA_DELEGATED_VER:
          if (carriesMission || !delegationClaimsValid(claims.sub, claims.act, claims.dc, claims.pid === null)) return null;
          break;
        case VISA_VER:
          if (carriesMission || carriesDelegation) return null;
          break;
        default:
          return null;
      }
      return claims;
    } catch {
      // try next secret
    }
  }
  return null;
}
