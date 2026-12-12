import { authenticatedCutover, verifyArchivedReceipt, type ArchiveEvidence } from "../cli/archive-verification.mjs";
export type { ArchiveEvidence, ArchiveInclusion } from "../cli/archive-verification.mjs";
import { stripTrailingSlashes } from "../cli/text-suffix.mjs";
import { isCheckpointReceiptId, receiptCheckpointFinality, type CheckpointCache, type CheckpointEvidence, type ReceiptFinality } from "../cli/checkpoint-verification.mjs";
export { CHECKPOINT_TYP, verifyCheckpoint, verifyCheckpointChain } from "../cli/checkpoint-verification.mjs";
export type { CheckpointCache, CheckpointClaims, CheckpointEvidence, CheckpointInclusion, ReceiptFinality } from "../cli/checkpoint-verification.mjs";
export { verifyIndexedMerkleProof } from "../cli/indexed-merkle.mjs";
import { checkDelegationChain, delegationPassHints, type DelegationCheck } from "../cli/delegation.mjs";
import { publicDirectoryHost, readDirectoryPass } from "./door.js";
import { evaluateMandateClaims, MANDATE_ACTS, MANDATE_CREDENTIAL_TYP, prepareMandateEvaluation } from "../cli/mandate-credential.mjs";
import { validReceiptClaims } from "../cli/receipt-claims.mjs";
import { acceptSignature, acceptCompactSignature, malformedSignatureStep, AGENT_TOKEN_VERSION, CRL_VERSION, MANDATE_VERSION, RECEIPT_VERSION,
  SESSION_VERSION, STATEMENT_VERSION, type ArtifactPolicy, type ArtifactVersion } from "../cli/artifact-policy.mjs";
import { DOOR_TOKEN_MAX_CHARS, JWKS_BYTES, JWKS_PATH, fetchPinnedJson, instanceArtifactOrigin, instanceRootOrigin, loopbackInstanceOrigin, readJwks } from "../cli/artifact-jwks.mjs";
import { decodeCanonical, parsePassId, parsePassportId, ROOT_ALG } from "../cli/pq-core.mjs";
import { decodePqArtifact, findPinnedRoot, validPqAgentTokenIdentity, instanceCandidates, matchPqSignature, pqSessionReceiptLimit, resolveInstanceRoot } from "../cli/pq-artifact-verification.mjs";
import { decodeEd25519Signature, verifyEd25519WithCanonicalPublicKey } from "../cli/ed25519-verification.mjs";
import { DEFAULT_AGENT_ISSUER, AGENT_NOT_PERMISSION, doorOrigin, doorDocument } from "./door.js";
// Verifying what PassControl signs — from outside PassControl.
//
// This is the half of the system that runs on someone ELSE'S machine. A party
// handed a signed call receipt fetches the issuer's JWK Set once and verifies
// offline: no account here, no callback, and it keeps working after the issuing
// deployment is gone.
//
// Runs with platform fetch in Node, edge runtimes and browsers.
import { sha256 } from "@noble/hashes/sha256";

export const RECEIPT_TYP = "passcontrol-receipt+jwt";
export const AGENT_TOKEN_TYP = "passcontrol-agent+jwt";

/** The newest artifact version this verifier understands. */
export const SUPPORTED_VER = RECEIPT_VERSION.max;

export type VerifyFailure =
  | "lattice_signatures_refused"
  | "algorithm_downgrade"
  | "root_not_pinned"
  | "archive_proof_required"
  | "archive_unavailable"
  | "legacy_after_cutover"
  | "claims"
  | "malformed"
  | "untrusted_issuer"
  | "unknown_key"
  | "bad_signature"
  | "wrong_type"
  | "unsupported_version"
  | "jwks_unreachable"
  | "expired"
  | "wrong_audience"
  | "revoked"
  | "status_unavailable";

export type VerifyResult<T> = { ok: true; claims: T } | { ok: false; reason: VerifyFailure };
export type ReceiptVerifyResult =
  | { ok: true; claims: ReceiptClaims; finality?: ReceiptFinality }
  | { ok: false; reason: VerifyFailure };

/**
 * The checks this verifier runs, in the order it runs them. Exposed so a UI can
 * show what it actually did rather than a spinner — see `onStep`.
 */
export type VerifyStepName =
  | "parse"
  | "algorithm"
  | "type"
  | "issuer"
  | "version"
  | "jwks"
  | "key"
  | "signature";

export interface VerifyStep {
  step: VerifyStepName;
  ok: boolean;
  /** Present only on the failing step; equals the reason the caller receives. */
  reason?: VerifyFailure;
  /** Real elapsed milliseconds for this step. Not a target, not a minimum. */
  ms: number;
}

export interface ReceiptClaims {
  iss: string;
  sub: string;
  jti: string;
  iat: number;
  agid: string;
  vjti?: string;
  auth?:
    | { kind: "gateway_ending" }
    | { kind: "door_act" }
    | { kind: "direct_key"; kid: string; use: string }
    | { kind: "passport_proof_per_request" }
    | { kind: "passport"; prf?: true }
    // ver 3: a WORKER acting under a signed delegation from the agent. `sub` is the
    // root passport; `act` is the worker's key; `ch` commits to the chain
    // (verifyDelegationChain checks a chain you hold against it).
    | { kind: "delegated"; act: string; dlg: string; dep: number; ch: string; prf?: true };
  /** ver 4: the gateway ended this standing thing on the owner's stop. */
  end?: { thg: string; knd: string; trg: "kill_switch" | "session" | "service" | "mission_end" | "budget_pause"; sat: number };
  prov: string;
  mdl: string | null;
  mth: string;
  path: string;
  req?: { alg: string; dig: string; len: number };
  /**
   * Tokens the call consumed. `in` is the provider's own uncached input count;
   * `cr` / `cw` are prompt-cache reads and writes, present only when the provider
   * reported them, so the whole input is `in + (cr ?? 0) + (cw ?? 0)`. Do not sum
   * them into `in` — it is already exclusive of both, and `cost` covers all three.
   *
   * Added after v2 shipped and readable by verifiers that predate them, because
   * unknown claims inside a supported version are ignored by design.
   */
  use: { in: number; out: number; cr?: number; cw?: number };
  cost: number;
  /**
   * Present and true only when the gateway could not price this call: it went to
   * a custom endpoint, which may mark up, re-route, alias onto a local model, or
   * be free. `cost` is then 0 because this field is required, AND THAT ZERO MEANS
   * NOTHING — do not add it to a total or report it as a free call.
   *
   * Optional and added like `cr` / `cw` above, so receipts that predate it are
   * unaffected and verifiers that predate it ignore it by design.
   */
  unp?: boolean;
  res: { status: string; http: number };
  t0: number;
  lat: number;
  /** Revision of the effective live policy, scope and budget rules. */
  pol?: string;
  own?: { kind: string; sub: string; tier: string; vat: string | null };
  /**
   * Present only on an attempt that followed a failed one: the `jti` of the
   * receipt for the attempt this one replaced. Walk it backwards to read the
   * whole chain — a receipt binds ONE call to ONE provider decision, so a
   * failover is two receipts linked, never one compound artifact.
   *
   * Both attempts carry the same `req` digest, because that digest covers the
   * bytes the CLIENT sent and those do not change between attempts. Matching
   * two receipts by a shared digest is therefore a guess; this claim is the
   * link.
   *
   * Optional, and `ver` stays 1: a verifier that predates these claims ignores
   * what it does not recognise, and must not be invalidated for a feature it
   * does not need to understand.
   */
  prev?: string;
  /**
   * Why the gateway moved on. An allowlisted enum at the issuing end, but treat
   * it as an arbitrary string here — a receipt you verify may come from a
   * different deployment or a newer version. Do not switch on it exhaustively.
   *
   * `upstream_5xx` and `unreachable` are the values where the attempt this
   * receipt replaced MAY ALREADY HAVE BEEN BILLED by the other provider: it may
   * have run the call before failing, and no one can tell. The other values mean
   * the earlier provider refused before doing any work.
   */
  why?: string;
  /**
   * Present only when the issuing gateway's injection guard flagged tool output in
   * this call's request: the detector, how many blocks, and their kinds (for example
   * `instruction_override`). Kinds only, never the text. A tell is a hint, not proof.
   *
   * Optional, and `ver` stays where it was: a verifier that predates it ignores it.
   * Treat `f` as open-ended strings: a newer detector may add kinds.
   */
  inj?: { d: string; n: number; f: string[] };
  msn?: {id:string;h:string;d:string};
  door?: {kind:"special";act:string;amount?:{value:number;currency:string};clause:number|null;where:string;reason?:string;signature_hash:string;at:number;claimed:string;current:string};
  ver: number;
  [claim: string]: unknown;
}

export interface MandateReference { id: string; hash: string }
export interface AgentTokenClaims {
  sandbox?: { approval: string };
  mnd?: MandateReference;
  pid?: string | null;
  iss: string;
  sub: string;
  aud: string;
  jti: string;
  iat: number;
  exp: number;
  agid: string;
  own?: { kind: string; sub: string; tier: string; vat: string | null } | null;
  ver: number;
  [claim: string]: unknown;
}

export interface VerifyOptions extends ArtifactPolicy {
  /**
   * Origins whose signatures this verifier accepts. REQUIRED, with no default,
   * ever — a verifier that trusts whatever issuer the token names is not
   * verifying anything. Compared by exact string match (see matchesIssuer).
   */
  trustedIssuers: string[];
  fetch?: typeof fetch;
  /** Supply saved evidence or disable the default online v6 inclusion lookup. */
  checkpoint?: CheckpointEvidence | false;
  /** Saved archive seal and proof for a legacy historical artifact under requirePostQuantum. */
  archive?: ArchiveEvidence;
  /** Cache of issuer origin -> JWK Set, reused across calls. */
  jwksCache?: Map<string, PublicJwk[]>;
  /** Cache of verified online checkpoints, reused across calls. Defaults to sharing the JWKS cache lifetime. */
  checkpointCache?: CheckpointCache;
  /**
   * Called as each check resolves, in order, stopping at the first failure.
   *
   * Purely observational: supplying it cannot change the outcome, and a callback
   * that throws is swallowed rather than turned into a verification failure — a
   * presentation bug must never be able to answer a security question.
   *
   * Note the trace covers the SIGNATURE checks only. verifyAgentToken's audience
   * and expiry checks run after these and are not reported here.
   */
  onStep?: (step: VerifyStep) => void;
}

export interface PublicJwk {
  kty: string;
  crv?: string;
  x?: string;
  pub?: string;
  pc_use?: string;
  pc_cert?: string;
  alg?: string;
  use?: string;
  kid?: string;
}

const b64urlToBytes = (value: string): Uint8Array => {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const utf8 = (s: string) => new TextEncoder().encode(s);

/**
 * Exact string match, deliberately. Prefix or substring matching here is the
 * classic issuer-confusion bug: `https://good.com.evil.com` starts with nothing
 * useful but ends the way a naive `endsWith` would like, and
 * `https://evil.com/?x=https://good.com` contains a trusted origin outright.
 * A trailing slash is the one normalisation worth allowing.
 */
export function matchesIssuer(iss: string, trusted: string[]): boolean {
  const issuer = stripTrailingSlashes(iss);
  return trusted.some((candidate) => stripTrailingSlashes(candidate) === issuer);
}

async function loadJwks(
  issuer: string,
  options: VerifyOptions,
  revalidate = false,
  pinned = false
): Promise<PublicJwk[] | null> {
  if (!revalidate) {
    const cached = options.jwksCache?.get(issuer);
    if (cached) return cached;
  }

  const fetchImpl = options.fetch ?? fetch;
  try {
    const url = new URL(JWKS_PATH, issuer).toString();
    let body: { keys?: PublicJwk[] } | null;
    if (pinned) {
      body = await fetchPinnedJson(url, fetchImpl, revalidate) as typeof body;
      if (!Array.isArray(body?.keys)) return null;
    } else {
      const res = await fetchImpl(url, revalidate ? { cache: "no-cache" } : undefined);
      if (!res.ok) return null;
      body = await readJwks(res);
    }
    const keys = Array.isArray(body?.keys) ? body.keys : [];
    options.jwksCache?.set(issuer, keys);
    return keys;
  } catch {
    return null;
  }
}

const selectCandidates = (keys: PublicJwk[], kid?: string): PublicJwk[] =>
  keys.filter(
    (key) =>
      key?.kty === "OKP" &&
      key?.crv === "Ed25519" &&
      typeof key.x === "string" &&
      (key.alg === undefined || key.alg === "EdDSA") &&
      (key.use === undefined || key.use === "sig") &&
      (!kid || !key.kid || key.kid === kid)
  );

/** Monotonic where available; wall clock is an acceptable fallback for a UI timer. */
const nowMs = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

/**
 * Emits one VerifyStep per gate, timing each from the end of the previous one.
 * Returns a no-op when no consumer asked for a trace, so the untraced path pays
 * nothing — not even a clock read.
 */
function tracer(onStep: VerifyOptions["onStep"]) {
  if (!onStep) return () => {};
  let previous = nowMs();
  return (step: VerifyStepName, ok: boolean, reason?: VerifyFailure) => {
    const at = nowMs();
    const ms = at - previous;
    previous = at;
    try {
      onStep(reason === undefined ? { step, ok, ms } : { step, ok, reason, ms });
    } catch {
      // Deliberately swallowed. See onStep's contract.
    }
  };
}

interface StrictIssuer {
  origins: (string | null)[];
}
async function verifySigned<T extends { iss?: unknown }>(
  token: string,
  typ: string,
  options: VerifyOptions,
  version: ArtifactVersion = RECEIPT_VERSION,
  strict?: StrictIssuer,
  validClaims?: (claims: T) => boolean,
): Promise<VerifyResult<T>> {
  const trace = tracer(options.onStep);

  // Each gate below reports through `fail`, so the emitted reason and the
  // returned reason cannot drift apart.
  const fail = (step: VerifyStepName, reason: VerifyFailure): { ok: false; reason: VerifyFailure } => {
    trace(step, false, reason);
    return { ok: false, reason };
  };

  if (typeof token !== "string") return fail("parse", "malformed");
  const parts = token.split(".");
  if (parts.length !== 3 || (strict && !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part)))) return fail("parse", "malformed");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  if (!headerPart || !payloadPart || !signaturePart || (strict && !decodeCanonical(signaturePart)))
    return fail("parse", "malformed");

  let header: { alg?: string; typ?: string; kid?: string; crit?: unknown; b64?: unknown };
  let claims: T;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(headerPart)));
    claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(payloadPart)));
  } catch {
    return fail("parse", "malformed");
  }
  if (header === null || typeof header !== "object" || Array.isArray(header) ||
      claims === null || typeof claims !== "object" || Array.isArray(claims)) {
    return fail("parse", "malformed");
  }
  const record = claims as Record<string, unknown>;
  const rule = acceptCompactSignature(header, record, version, { ...options, strictCutover: true });
  if (rule === "lattice_signatures_refused") return fail("algorithm", rule);
  const needsArchive = rule === "archive_proof_required" && version.legacyLifetime === undefined;
  const pq = !rule && header.alg !== "EdDSA";
  if (pq && !decodePqArtifact(parts)) return fail("parse", "malformed");
  const edSignature = strict && !rule && !pq ? decodeEd25519Signature(signaturePart) : undefined;
  if (edSignature === null) return fail("parse", "malformed");
  trace("parse", true);
  // Preserve the trace's ordering while deriving both gates from the same rule.
  if (rule === "bad_signature" ||
      (rule === "malformed" && malformedSignatureStep(header, record, version) === "algorithm"))
    return fail("algorithm", rule);
  trace("algorithm", true);

  if (header.typ !== typ) return fail("type", "wrong_type");
  trace("type", true);

  const rawIssuer = typeof claims.iss === "string" ? claims.iss : "";
  const strictOrigin = pq ? instanceArtifactOrigin : doorOrigin;
  const rootOriginRequired = pq || needsArchive;
  const iss = strict ? strictOrigin(rawIssuer) : rootOriginRequired ? instanceRootOrigin(rawIssuer) : rawIssuer;
  if (!iss) return fail("issuer", "untrusted_issuer");
  const trusted = strict ? strict.origins.includes(iss)
    : rootOriginRequired && iss.startsWith("http://")
      ? options.trustedIssuers.some(value => loopbackInstanceOrigin(value) === iss)
      : matchesIssuer(rawIssuer, options.trustedIssuers);
  if (!trusted) return fail("issuer", "untrusted_issuer");
  const pinnedRoot = pq ? findPinnedRoot(options.pinnedRoots, iss) : undefined;
  if (pinnedRoot && (pinnedRoot.pin === null || (pinnedRoot.pin === undefined && options.trustOnFirstUse !== true)))
    return fail("issuer", "root_not_pinned");
  trace("issuer", true);
  if (rule && (!needsArchive || !findPinnedRoot(options.pinnedRoots, iss).pin)) return fail("version", rule);
  trace("version", true);

  if (strict && (typeof header.kid !== "string" || !header.kid)) return fail("key", "unknown_key");
  const trustOptions = options;
  if (strict) options = { ...options, fetch: pinnedJwksFetch(iss, options.fetch ?? fetch) };

  const pinnedJwks = needsArchive || (!strict && pq && iss.startsWith("http://"));
  let keys = await loadJwks(iss, options, false, pinnedJwks);
  if (!keys) return fail("jwks", "jwks_unreachable");
  trace("jwks", true);

  const select = async (keys: PublicJwk[]) => {
    if (!pq) return { candidates: selectCandidates(keys, header.kid) };
    const root = await resolveInstanceRoot(iss, keys, trustOptions, pinnedRoot);
    if (!root.ok) return { candidates: [], reason: root.reason };
    return { candidates: instanceCandidates(keys, header, { ...root, issuer: iss, at: record.iat as number }) };
  };
  let selection = await select(keys);
  if (selection.candidates.length === 0 && (!selection.reason || selection.reason === "unknown_key")) {
    const fresh = await loadJwks(iss, options, true, pinnedJwks);
    if (fresh) {
      keys = fresh;
      selection = await select(fresh);
    }
  }
  const { candidates, reason } = selection;
  if (candidates.length === 0) return fail("key", reason ?? "unknown_key");
  trace("key", true);

  const finish = async (): Promise<VerifyResult<T>> => {
    if ((validClaims && !validClaims(claims)) ||
        (typ === AGENT_TOKEN_TYP && pq && !validPqAgentTokenIdentity(record, header.alg))) {
      return fail("signature", "claims");
    }
    if (header.alg === "EdDSA" && !needsArchive) {
      const archive = await authenticatedCutover(iss, keys, trustOptions);
      if (!archive.ok) return fail("signature", archive.reason);
      const { cutover } = archive;
      if (cutover !== undefined && acceptCompactSignature(header, record, version, { cutover }) === "legacy_after_cutover") {
        return fail("signature", "legacy_after_cutover");
      }
    }
    if (needsArchive && !await verifyArchivedReceipt(token, record, header.kid, keys, trustOptions))
      return fail("signature", "archive_proof_required");
    trace("signature", true);
    return { ok: true, claims };
  };
  if (pq) {
    const failure = matchPqSignature(parts, header.alg!, candidates);
    return failure ? fail("signature", failure) : finish();
  }
  const signature = edSignature ?? decodeEd25519Signature(signaturePart);
  if (!signature) return fail("signature", "malformed");
  const signed = utf8(`${headerPart}.${payloadPart}`);
  for (const key of candidates) {
    if (verifyEd25519WithCanonicalPublicKey(signature, signed, key.x!)) return finish();
  }
  return fail("signature", "bad_signature");
}

/**
 * Verify a signed receipt. Version 4 attests to a gateway ending on the owner's stop;
 * it carries no agent authentication evidence.
 *
 * For an agent call, this issuer attests that the named passport or
 * Direct Agent Key authenticated this call, with this verdict and this cost.
 * `auth.kind === "passport_proof_per_request"` additionally attests that the
 * gateway verified the passport proof for this exact request. A direct receipt
 * proves bearer possession, not a passport signature. It does
 * NOT prove:
 * anything about the response, and nothing at all by its absence — see
 * lib/receipt.ts for the limits, which are deliberate and documented.
 */
export async function verifyReceipt(
  jws: string,
  options: VerifyOptions
): Promise<ReceiptVerifyResult> {
  const trust = options.checkpoint === false ? options : { ...options, jwksCache: options.jwksCache ?? new Map() };
  const result = await verifySigned<ReceiptClaims>(jws, RECEIPT_TYP, trust, RECEIPT_VERSION, undefined, validReceiptClaims);
  if (!result.ok) return result;
  if (result.claims.ver !== 6) return options.requirePostQuantum ? { ...result, finality: "pq_final" } : result;
  if (options.checkpoint === false) return result;
  if (!isCheckpointReceiptId(result.claims.jti)) return { ...result, finality: "unverified" };
  return { ...result, finality: await receiptCheckpointFinality(jws, result.claims, trust) };
}

// ── Signed spend statements ────────────────────────────────────────────────

export const STATEMENT_TYP = "passcontrol-statement+jws";

/** The newest statement version this verifier understands. */
export const STATEMENT_SUPPORTED_VER = STATEMENT_VERSION.max;

/** One agent's slice of a statement. `agid` is null for a deleted agent. */
export interface StatementAgentSubtotal {
  agid: string | null;
  n: number;
  cost: number;
}

export interface StatementClaims {
  iss: string;
  sub: string;
  jti: string;
  iat: number;
  fmt: string;
  v: number;
  /** Position in this workspace's chain. */
  seq: number;
  /** Half-open window `[from, to)`, epoch seconds. */
  per: { from: number; to: number };
  /** Calls the root covers. */
  n: number;
  /** Total rows in the window — may EXCEED `n`; the difference is disclosed, not hidden. */
  nr: number;
  cost: number;
  /** Calls known to be unpriceable. Their cost is unknowable, not zero. */
  unp: number;
  /** Calls whose cost was never recorded, reason unrecorded. Also not zero. */
  unk: number;
  /** base64url SHA-256 Merkle root, or null when the window covered nothing. */
  root: string | null;
  /** Digest of the previous statement's JWS; null at the head of a chain. */
  pst: string | null;
  by: StatementAgentSubtotal[];
}

/** One step of an inclusion path. `hash` is raw bytes or base64url. */
export interface InclusionProofStep {
  right: boolean;
  hash: Uint8Array | string;
}

/**
 * Verify a signed spend statement.
 *
 * WHAT A VALID STATEMENT PROVES: this issuer committed to a fixed set of
 * receipts for the named window at the time it signed, and — via `pst` — that
 * this statement follows a specific earlier one. Nothing was removed from or
 * reordered in the chain without breaking that link.
 *
 * WHAT IT DOES NOT PROVE, and the distinction matters: it is NOT an independent
 * audit of `cost` or `n`. Recomputing `root` requires every receipt in the
 * window, which the holder of a statement does not have. A valid statement means
 * the issuer cannot now change what it committed to — not that the totals were
 * right when they were computed.
 */
export function verifyStatement(
  jws: string,
  options: VerifyOptions
): Promise<VerifyResult<StatementClaims>> {
  return verifySigned<StatementClaims>(jws, STATEMENT_TYP, options, STATEMENT_VERSION);
}

/**
 * Check that a receipt is one of the leaves a statement's root commits to.
 *
 * READ WHAT `false` MEANS BEFORE ACTING ON IT. It means "not in THIS root" — not
 * "not attested". Pairing a receipt with the wrong day's statement returns a
 * perfectly truthful `false` that reads like an accusation, and nothing in this
 * signature stops a caller doing that: `root` and `proof` come from a statement
 * the caller chose. Confirm the receipt's own timestamp falls inside that
 * statement's `per` window before treating a `false` as a finding.
 *
 * Verification is pure and offline — no fetch, no clock, no key. Give it the
 * receipt's compact JWS exactly as issued, the proof steps from the control API,
 * and the statement's `root`.
 */
export function verifyInclusion(
  receiptJws: string,
  proof: readonly InclusionProofStep[],
  root: Uint8Array | string
): boolean {
  const asBytes = (v: Uint8Array | string) => (typeof v === "string" ? b64urlToBytes(v) : v);
  // Same domain separation as lib/merkle.ts, restated rather than imported: this
  // file is vendored by people who take `sdk/` alone, so it must stand up with
  // nothing but @noble/curves and the platform.
  const hash = (prefix: number, ...parts: Uint8Array[]) => {
    const total = parts.reduce((sum, p) => sum + p.length, 1);
    const buf = new Uint8Array(total);
    buf[0] = prefix;
    let at = 1;
    for (const p of parts) {
      buf.set(p, at);
      at += p.length;
    }
    return sha256(buf);
  };

  try {
    let node = hash(0x00, utf8(receiptJws));
    for (const step of proof) {
      const sibling = asBytes(step.hash);
      node = step.right ? hash(0x01, node, sibling) : hash(0x01, sibling, node);
    }
    const target = asBytes(root);
    if (node.length !== target.length) return false;
    for (let i = 0; i < node.length; i++) if (node[i] !== target[i]) return false;
    return true;
  } catch {
    // A malformed proof step or root is "not proven", never a throw into a
    // caller's verification path.
    return false;
  }
}

// ── Session seals ────────────────────────────────────────────────────────────

export const SESSION_TYP = "passcontrol-session+jws";

/** The newest session-seal version this verifier understands. */
export const SESSION_SUPPORTED_VER = SESSION_VERSION.max;

/** One node of a session's agent tree. `agt: null` is the main agent; `par: null` is "spawned by the main agent". */
export interface SessionTreeNode {
  agt: string | null;
  par: string | null;
  n: number;
  cost: number;
  /** Calls the gateway refused (`res.status` starting `blocked_`). */
  refused: number;
}

export interface SessionClaims {
  iss: string;
  /** The agent id. */
  sub: string;
  jti: string;
  iat: number;
  fmt: string;
  v: number;
  /** The session id and who declared it (`claude-code`, `codex`, `sidecar`). Declared by the client, never authenticated. */
  ses: { id: string; src: string };
  /** Half-open window `[from, to)`, epoch seconds. */
  per: { from: number; to: number };
  n: number;
  nr: number;
  cost: number;
  unp: number;
  unk: number;
  root: string | null;
  tree: SessionTreeNode[];
  mdl: { mdl: string | null; n: number; cost: number }[];
}

/** Why one receipt in a bundle was not accepted as part of the session. */
export type SessionReceiptRejection = VerifyFailure | "duplicate" | "other_session" | "other_agent" | "outside_period";

export interface SessionVerifyResult {
  /** All of: signature, bundle and receipts pass, and the journal check did not fail. */
  ok: boolean;
  /** Set when the seal itself failed, or when the bundle or journal could not be read. */
  reason?: VerifyFailure | "malformed_bundle" | "malformed_journal";
  claims?: SessionClaims;
  /** null = not run. `journal` is null when no journal was given: the seal is then no stronger than a statement. */
  checks: { signature: boolean; bundle: boolean | null; receipts: boolean | null; journal: boolean | null };
  /** Seal claims that do not match what the bundle adds up to: root, n, cost, unp, tree, mdl. */
  mismatched: string[];
  rejected: { index: number; id: string | null; reason: SessionReceiptRejection }[];
  /** Journaled receipt ids the bundle does not contain. MISSING, not proof of tampering: see verifySession. */
  missing: string[];
  /** Bundle receipts the journal never saw. Reported, never a failure. */
  unjournaled: { id: string; why: "failover_predecessor" | "not_in_journal" }[];
  /**
   * Journal lines that name ANOTHER session (`ses`), left out of check 4: one sidecar
   * run serves many sessions. A line that names none is checked as before.
   */
  otherSessions: number;
}

export interface SessionBundle {
  seal: string;
  /** Every receipt the seal covers, as compact JWS, in seal order. */
  bundle: string[];
  /** The user's sidecar journal: receipt ids, or `{ id, ... }` entries. */
  journal?: unknown;
}

// The same hashing as verifyInclusion, restated for the same reason: this file
// is vendored alone. Leaves in bundle order; an odd node is promoted unchanged.
function sessionHash(prefix: number, ...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 1);
  const buf = new Uint8Array(total);
  buf[0] = prefix;
  let at = 1;
  for (const p of parts) {
    buf.set(p, at);
    at += p.length;
  }
  return sha256(buf);
}

/** Platform-neutral (no Buffer): this file also runs in the browser. */
function bytesToB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sessionRoot(bundle: string[]): string | null {
  if (bundle.length === 0) return null;
  let level = bundle.map((jws) => sessionHash(0x00, utf8(jws)));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const right = level[i + 1];
      next.push(right ? sessionHash(0x01, level[i]!, right) : level[i]!);
    }
    level = next;
  }
  return bytesToB64url(level[0]!);
}

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function decodePayload(jws: string): Loose | null {
  try {
    const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(jws.split(".")[1] ?? "")));
    return claims && typeof claims === "object" && !Array.isArray(claims) ? claims : null;
  } catch {
    return null;
  }
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const orNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

type CanonKey = { name: string; text?: boolean };
const TREE_KEYS: CanonKey[] = [{ name: "agt", text: true }, { name: "par", text: true }, { name: "n" }, { name: "cost" }, { name: "refused" }];
const MODEL_KEYS: CanonKey[] = [{ name: "mdl", text: true }, { name: "n" }, { name: "cost" }];

/** Tree and model lists, compared as sets: one canonical string each. */
function canonical(entries: unknown, keys: CanonKey[]): string | null {
  if (!Array.isArray(entries)) return null;
  const rows = entries.map((e: Loose) => keys.map((k) => (k.text ? orNull(e?.[k.name]) : num(e?.[k.name]))));
  const cmp = (a: unknown, b: unknown) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
  return JSON.stringify(rows.sort(cmp));
}

function bundleTotals(decoded: (Loose | null)[]) {
  const tree = new Map<string, SessionTreeNode>();
  const models = new Map<string, { mdl: string | null; n: number; cost: number }>();
  let cost = 0;
  let unp = 0;
  for (const c of decoded) {
    if (!c) continue;
    const ctx: Loose = c.ctx && typeof c.ctx === "object" ? c.ctx : {};
    const agt = orNull(ctx.agt);
    const par = orNull(ctx.par);
    const refused = typeof c.res?.status === "string" && c.res.status.startsWith("blocked_") ? 1 : 0;
    const key = JSON.stringify([agt, par]);
    const node = tree.get(key) ?? { agt, par, n: 0, cost: 0, refused: 0 };
    node.n += 1;
    node.cost += num(c.cost);
    node.refused += refused;
    tree.set(key, node);
    const mdl = orNull(c.mdl);
    const m = models.get(JSON.stringify(mdl)) ?? { mdl, n: 0, cost: 0 };
    m.n += 1;
    m.cost += num(c.cost);
    models.set(JSON.stringify(mdl), m);
    cost += num(c.cost);
    if (c.unp === true) unp += 1;
  }
  return { cost, unp, tree: [...tree.values()], mdl: [...models.values()] };
}

/** This session's journaled ids (and lines naming no session), and how many named another. */
function journalIds(journal: unknown, session: unknown): { ids: string[]; other: number } | null {
  if (!Array.isArray(journal)) return null;
  const ids: string[] = [];
  let other = 0;
  for (const entry of journal) {
    const id = typeof entry === "string" ? entry : entry && typeof entry === "object" ? (entry as Loose).id : undefined;
    if (typeof id !== "string" || id.length === 0) return null;
    const ses = entry && typeof entry === "object" ? (entry as Loose).ses : undefined;
    if (typeof ses === "string" && ses !== session) {
      other += 1;
      continue;
    }
    ids.push(id);
  }
  return { ids, other };
}

/**
 * Verify a session seal against its bundle and, when given, the user's journal.
 *
 * Four checks: (1) the seal's signature; (2) its root and totals recompute from
 * the bundle; (3) every receipt in the bundle verifies and belongs to this
 * session, agent and window; (4) every receipt id the user's sidecar journaled is
 * in the bundle, directly or through a receipt's `prev` link.
 *
 * WHAT CHECK 4 ADDS. A statement can only show the issuer committed to a set. The
 * journal is the user's own independent list of their calls, so a call left out
 * of the seal is caught. Without a journal a seal is no stronger than a statement,
 * and `checks.journal` is null to say so.
 *
 * WHAT `missing` MEANS. A journaled id that is absent is MISSING, never proof of
 * tampering: the gateway's log write is best-effort, so a lost row and an
 * omission look the same from here. Receipts in the bundle but not the journal
 * (failover predecessors, direct calls, another machine) are reported in
 * `unjournaled` and never fail the session.
 *
 * The session id inside each receipt is DECLARED by the client. Check 3 shows the
 * issuer grouped what the client declared; it does not show who made the call.
 */
export async function verifySession(input: SessionBundle, options: VerifyOptions): Promise<SessionVerifyResult> {
  const jwksCache = options.jwksCache ?? new Map<string, PublicJwk[]>();
  const result: SessionVerifyResult = {
    ok: false,
    checks: { signature: false, bundle: null, receipts: null, journal: null },
    mismatched: [],
    rejected: [],
    missing: [],
    unjournaled: [],
    otherSessions: 0,
  };

  const seal = String(input?.seal ?? "");
  const sealed = await verifySigned<SessionClaims>(seal, SESSION_TYP, { ...options, jwksCache }, SESSION_VERSION);
  if (!sealed.ok) return { ...result, reason: sealed.reason };
  const claims = sealed.claims;
  result.claims = claims;
  result.checks.signature = true;

  const bundle = Array.isArray(input?.bundle) && input.bundle.every((j) => typeof j === "string") ? input.bundle : null;
  const pqHeader = claims.v === SESSION_VERSION.max ? decodePqArtifact(seal.split("."))?.header : undefined;
  if (!bundle || (pqHeader && bundle.length > pqSessionReceiptLimit(pqHeader.alg)))
    return { ...result, reason: "malformed_bundle", checks: { ...result.checks, bundle: false } };

  // 2. The root and every total, recomputed from the bundle.
  const decoded = bundle.map(decodePayload);
  const totals = bundleTotals(decoded);
  if (sessionRoot(bundle) !== (claims.root ?? null)) result.mismatched.push("root");
  if (claims.n !== bundle.length) result.mismatched.push("n");
  if (claims.cost !== totals.cost) result.mismatched.push("cost");
  if (claims.unp !== totals.unp) result.mismatched.push("unp");
  if (canonical(claims.tree, TREE_KEYS) !== canonical(totals.tree, TREE_KEYS)) result.mismatched.push("tree");
  if (canonical(claims.mdl, MODEL_KEYS) !== canonical(totals.mdl, MODEL_KEYS)) result.mismatched.push("mdl");
  result.checks.bundle = result.mismatched.length === 0;

  // 3. Every receipt verifies, and belongs to this session, agent and window.
  // Traced steps describe the seal only; the receipts are checked untraced.
  const receiptOptions: VerifyOptions = { ...options, jwksCache, onStep: undefined, checkpoint: false };
  const seen = new Set<string>();
  for (let index = 0; index < bundle.length; index++) {
    const id = orNull(decoded[index]?.jti);
    const verified = await verifyReceipt(bundle[index]!, receiptOptions);
    let reason: SessionReceiptRejection | null = verified.ok ? null : verified.reason;
    if (verified.ok) {
      const c = verified.claims as unknown as Loose;
      const t = Math.floor(num(c.t0) / 1000);
      if (seen.has(c.jti)) reason = "duplicate";
      else if (c.ctx?.ses !== claims.ses?.id) reason = "other_session";
      else if (c.agid !== claims.sub) reason = "other_agent";
      else if (!(t >= num(claims.per?.from) && t < num(claims.per?.to))) reason = "outside_period";
      seen.add(c.jti);
    }
    if (reason) result.rejected.push({ index, id, reason });
  }
  result.checks.receipts = result.rejected.length === 0;

  // 4. The user's own record.
  if (input.journal !== undefined) {
    const journaled = journalIds(input.journal, claims.ses?.id);
    if (!journaled) {
      result.reason = "malformed_journal";
      result.checks.journal = false;
    } else {
      const inBundle = new Set(decoded.map((c) => orNull(c?.jti)).filter((v): v is string => v !== null));
      const predecessors = new Set(decoded.map((c) => orNull(c?.prev)).filter((v): v is string => v !== null));
      result.otherSessions = journaled.other;
      const ids = new Set(journaled.ids);
      result.missing = [...ids].filter((id) => !inBundle.has(id) && !predecessors.has(id));
      for (const id of inBundle) {
        if (!ids.has(id)) {
          result.unjournaled.push({ id, why: predecessors.has(id) ? "failover_predecessor" : "not_in_journal" });
        }
      }
      result.checks.journal = result.missing.length === 0;
    }
  }

  const { signature, bundle: b, receipts, journal } = result.checks;
  result.ok = signature && b === true && receipts === true && journal !== false;
  return result;
}

export interface VerifyAgentTokenOptions extends VerifyOptions {
  /** The audience YOU are. Required: a token minted for someone else is not for you. */
  audience: string;
  /**
   * Additionally ask the issuer whether the passport is still active. Off by
   * default — the whole point of this design is that verification needs no
   * callback — but a long-lived decision may want live revocation state.
   */
  requireOnline?: boolean;
  now?: () => number;
}

/**
 * Verify an agent-to-agent token.
 *
 * ── Replay is YOUR problem, deliberately ────────────────────────────────────
 *
 * There is no server-side jti denylist, because there is no server in this
 * path: verification is offline by design. A token is a bearer credential for
 * its (short) lifetime, so if replay matters to you, dedupe on `claims.jti` —
 * which is why it is returned. The short TTL bounds the window; it does not
 * close it.
 */
export async function verifyAgentToken(
  token: string,
  options: VerifyAgentTokenOptions
): Promise<VerifyResult<AgentTokenClaims>> {
  if (!options.audience) return { ok: false, reason: "wrong_audience" };

  const result = await verifySigned<AgentTokenClaims>(token, AGENT_TOKEN_TYP, options, AGENT_TOKEN_VERSION);
  if (!result.ok) return result;

  const claims = result.claims;

  // Exact match. A token minted for `aud: "billing"` must not satisfy a
  // verifier that is `payments`, however similar the names look.
  if (claims.aud !== options.audience) return { ok: false, reason: "wrong_audience" };

  const now = Math.floor((options.now?.() ?? Date.now()) / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= now) return { ok: false, reason: "expired" };

  if (options.requireOnline) {
    const live = await passportStatus(claims.iss, claims.sub, options);
    // An unreachable issuer is NOT a revocation. Report it distinctly so the
    // caller decides whether their situation tolerates an unknown, rather than
    // having an outage silently read as "this agent was revoked".
    if (live === null) return { ok: false, reason: "status_unavailable" };
    if (live !== "active") return { ok: false, reason: "revoked" };
  }

  return { ok: true, claims };
}

async function passportStatus(
  issuer: string,
  passportId: string,
  options: VerifyOptions
): Promise<string | null> {
  const fetchImpl = options.fetch ?? fetch;
  try {
    const url = new URL(`/api/verify/${encodeURIComponent(passportId)}`, issuer).toString();
    const res = await fetchImpl(url);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { status?: string } };
    return typeof body?.data?.status === "string" ? body.data.status : null;
  } catch {
    return null;
  }
}

export { DEFAULT_AGENT_ISSUER } from "./door.js";
const REVOCATION_BYTES = 1_048_576;
const PASS_REVOCATIONS_VERSION = { claim: "v", max: 1 } as const;

function freshRevocationTime(iat: number, maxAgeSeconds: number): boolean {
  const now = Math.floor(Date.now() / 1000);
  return iat <= now && now - iat <= maxAgeSeconds;
}

function revocationInstant(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

async function checkPassRevocation(input: {
  issuer: string; passport: string; pid: string; created: number; freshness: number;
  transport: typeof fetch; verifyOptions: VerifyOptions; revalidate?: true;
}): Promise<"revocation_unavailable" | "stale_revocations" | "revoked" | null> {
  const { issuer, passport, pid, created, freshness, transport, verifyOptions } = input;
  let wire: string;
  try {
    wire = await doorDocument(`${issuer}/agents/${passport}/revocations`, transport, REVOCATION_BYTES,
      input.revalidate ? { revalidate: true } : undefined);
  } catch {
    return "revocation_unavailable";
  }
  const result = await verifySigned<{ iss: string; sub: string; fmt: string; iat: number;
    passes: { pid: string; revokedAt: string; notValidAfter: string }[] }>(
    wire, "passcontrol-pass-revocations+jws", verifyOptions, PASS_REVOCATIONS_VERSION, { origins: [issuer] },
  );
  if (!result.ok) return "revocation_unavailable";
  const list = result.claims;
  if (list.fmt !== "passcontrol.pass-revocations" || list.sub !== passport ||
    !Number.isSafeInteger(list.iat) || !Array.isArray(list.passes) ||
    !list.passes.every(e => e && parsePassId(e.pid) && revocationInstant(e.revokedAt) && revocationInstant(e.notValidAfter))) {
    return "revocation_unavailable";
  }
  if (!freshRevocationTime(list.iat, freshness)) return "stale_revocations";
  return list.passes.some(e => e.pid === pid && created * 1000 >= Date.parse(e.revokedAt)) ? "revoked" : null;
}

/** Check the passport CRL and, for pass-signed artifacts, the signed pass list. */
export async function checkArtifactPassRevocations(input: {
  issuer: string; passport: string; pid?: string; created: number; freshness: number;
  transport: typeof fetch; policy: ArtifactPolicy;
}): Promise<"revocation_unavailable" | "stale_revocations" | "revoked" | null> {
  const { issuer, passport, created, freshness, transport, policy } = input;
  const verifyOptions: VerifyOptions = { ...policy, trustedIssuers: [], fetch: transport, jwksCache: new Map() };
  let wire: string;
  try {
    wire = await doorDocument(`${issuer}/.well-known/passport-revocations`, transport, REVOCATION_BYTES, { revalidate: true });
  } catch {
    return "revocation_unavailable";
  }
  const result = await verifySigned<{ iss: string; fmt: string; v: number; iat: number;
    passRevocations: string; entries: { id: string; notValidAfter: string }[] }>(
    wire, "passcontrol-crl+jws", verifyOptions, CRL_VERSION, { origins: [issuer] },
  );
  if (!result.ok) return "revocation_unavailable";
  const list = result.claims;
  if (list.fmt !== "passcontrol.revocations" || list.v !== CRL_VERSION.max ||
      list.passRevocations !== `${issuer}/agents/{passport}/revocations` ||
      !Number.isSafeInteger(list.iat) || !Array.isArray(list.entries) ||
      !list.entries.every(entry => entry && typeof entry.id === "string" && revocationInstant(entry.notValidAfter))) {
    return "revocation_unavailable";
  }
  if (!freshRevocationTime(list.iat, freshness)) return "stale_revocations";
  if (list.entries.some(entry => entry.id === passport && created * 1000 >= Date.parse(entry.notValidAfter))) return "revoked";
  return input.pid ? checkPassRevocation({ ...input, pid: input.pid, verifyOptions, revalidate: true }) : null;
}

/**
 * Verify a PQ chain with certificates and signed revocation evidence from its
 * configured issuer. Set nowSeconds to null when checking a historical chain.
 */
export async function verifyDelegationChainFromDirectory(
  input: { chain: unknown; rootPassportId: string; issuer: string; nowSeconds?: number | null },
  options: ArtifactPolicy & { fetch?: typeof fetch; revocation?: { maxAgeSeconds: number } } = {},
): Promise<DelegationCheck | { ok: false; reason: "directory_unavailable" | "revocation_unavailable" | "stale_revocations" | "revoked" }> {
  const issuer = doorOrigin(input.issuer);
  const freshness = options.revocation?.maxAgeSeconds ?? 300;
  if (!issuer || !publicDirectoryHost(new URL(issuer).hostname) || !Number.isFinite(freshness) || freshness <= 0) {
    return { ok: false, reason: "malformed" };
  }
  if (parsePassportId(input.rootPassportId)?.alg !== ROOT_ALG) return { ok: false, reason: "malformed" };
  const rootMode = acceptSignature({ artifact: "delegation_link", alg: ROOT_ALG }) === null;
  const hints = rootMode ? [] : delegationPassHints(input.chain);
  if (!hints || (!rootMode && hints[0]?.iss !== input.rootPassportId)) return { ok: false, reason: "malformed" };
  const transport = options.fetch ?? fetch;
  let passes;
  try {
    passes = new Map(await Promise.all(hints.map(async ({ iss, pid }) =>
      [pid, await readDirectoryPass(issuer, iss, pid, transport)] as const)));
  } catch {
    return { ok: false, reason: "directory_unavailable" };
  }
  const checked = checkDelegationChain({ ...input, audience: issuer, passes, policy: options });
  if (!checked.ok) return checked;
  for (const link of checked.links) {
    const reason = await checkArtifactPassRevocations({
      issuer, passport: link.iss, pid: link.pid, created: link.iat, freshness, transport, policy: options,
    });
    if (reason) return { ok: false, reason };
  }
  return checked;
}

/**
 * The SDK signature verifier's transport for a door decision: bounded, pinned to
 * this issuer's JWKS URL, and keeping only keys with an exact, published kid.
 * The older receipt verifier's keyless fallback must never apply to a door's
 * identity or mandate decision. Shared by verifyAgent and evaluateMandateCredential.
 */
function pinnedJwksFetch(issuer: string, transport: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    if (url !== issuer + JWKS_PATH) throw new Error("untrusted key URL");
    const revalidate = init?.cache === "no-cache" ? { revalidate: true as const } : undefined;
    const document = JSON.parse(await doorDocument(url, transport, JWKS_BYTES, revalidate));
    if (!Array.isArray(document?.keys)) throw new Error("invalid JWKS");
    const keys = document.keys.filter((key: PublicJwk) => key && typeof key.kid === "string" && key.kid);
    return new Response(JSON.stringify({ keys }));
  };
}

type DoorOwner = NonNullable<AgentTokenClaims["own"]>;
export interface VerifyAgentOptions extends ArtifactPolicy {
  audience: string;
  /** Replaces the default trust set. PQ issuers may also use a bare HTTP loopback origin. */
  trustedIssuers?: string[];
  /** Maximum time since issuance, in seconds. Default: 300. */
  maxAgeSeconds?: number;
  fetch?: typeof fetch;
  /** Fail closed unless the issuer's signed list is this fresh. Off by default. */
  revocation?: { maxAgeSeconds: number };
}
export type VerifyAgentResult =
  | { ok: true; sandbox?: { approval: string }; passport: string; mnd?: MandateReference; owner: DoorOwner | null; tier: string; issuer: string; notPermission: string }
  | { ok: false; reason: VerifyFailure | "not_yet_valid" | "too_old" | "invalid_options" | "stale_revocations" | "revocation_unavailable" };

/**
 * Check a short-lived identity assertion addressed to this door. This is not
 * permission: the receiving service must apply its own access rules afterwards.
 * No live passport lookup is performed. Revocation checking is opt-in.
 */
export async function verifyAgent(token: string, options: VerifyAgentOptions): Promise<VerifyAgentResult> {
  const maxAge = options.maxAgeSeconds ?? 300;
  const freshness = options.revocation?.maxAgeSeconds;
  if (!options.audience || !Number.isFinite(maxAge) || maxAge <= 0 ||
    (options.revocation && (!Number.isFinite(freshness) || freshness! <= 0))) return { ok: false, reason: "invalid_options" };
  if (typeof token !== "string" || token.length > DOOR_TOKEN_MAX_CHARS) return { ok: false, reason: "malformed" };
  const transport = options.fetch ?? fetch;
  const origins = (options.trustedIssuers ?? [DEFAULT_AGENT_ISSUER]).map(instanceArtifactOrigin);
  const verifyOptions: VerifyOptions = { ...options, trustedIssuers: [], jwksCache: new Map() };
  const verified = await verifySigned<AgentTokenClaims>(token, AGENT_TOKEN_TYP, verifyOptions, AGENT_TOKEN_VERSION, { origins });
  if (!verified.ok) return verified;
  const c = verified.claims;
  const issuer = instanceArtifactOrigin(c.iss)!;
  const now = Math.floor(Date.now() / 1000);
  if (c.aud !== options.audience) return { ok: false, reason: "wrong_audience" };
  if (!Number.isSafeInteger(c.iat) || !Number.isSafeInteger(c.exp) || c.exp <= c.iat ||
    typeof c.sub !== "string" || !c.sub || typeof c.agid !== "string" || !c.agid || typeof c.jti !== "string" || !c.jti ||
    (c.nbf !== undefined && !Number.isSafeInteger(c.nbf)) ||
    (c.ver !== AGENT_TOKEN_VERSION.max && c.pid != null))
    return { ok: false, reason: "claims" };
  if (c.exp <= now) return { ok: false, reason: "expired" };
  if (c.iat > now || (typeof c.nbf === "number" && c.nbf > now)) return { ok: false, reason: "not_yet_valid" };
  if (now - c.iat > maxAge) return { ok: false, reason: "too_old" };
  let owner: DoorOwner | null = null;
  if (c.own !== null && c.own !== undefined) {
    const own = c.own;
    if (!own || typeof own !== "object" || Array.isArray(own) ||
      !["self_attested", "domain", "github", "idv"].includes(own.kind) || typeof own.sub !== "string" || !own.sub ||
      !["unverified", "domain", "github", "idv"].includes(own.tier) || (own.vat !== null && typeof own.vat !== "string")) return { ok: false, reason: "claims" };
    owner = { kind: own.kind, sub: own.sub, tier: own.tier, vat: own.vat };
  }
  if (c.mnd !== undefined && (!c.mnd || typeof c.mnd !== "object" || Array.isArray(c.mnd) ||
    Object.keys(c.mnd).sort().join(",") !== "hash,id" || !/^[a-f0-9-]{36}$/.test(c.mnd.id) || !/^[a-f0-9]{64}$/.test(c.mnd.hash))) return { ok: false, reason: "claims" };
  if (options.revocation) {
    let list: string;
    try { list = await doorDocument(`${issuer}/.well-known/passport-revocations`, transport, REVOCATION_BYTES); }
    catch { return { ok: false, reason: "revocation_unavailable" }; }
    let invalidVersionPair = false;
    const result = await verifySigned<{ iss: string; iat: number; fmt: string; v: number;
      entries: { id: string; notValidAfter: string }[]; passRevocations?: string }>(
      list, "passcontrol-crl+jws", {
        ...verifyOptions,
        onStep: ({ ok, step }) => { invalidVersionPair ||= !ok && (step === "algorithm" || step === "version"); },
      }, CRL_VERSION, { origins: [issuer] });
    if (!result.ok) {
      return (invalidVersionPair && result.reason !== "bad_signature") || result.reason === "root_not_pinned"
        ? result : { ok: false, reason: "revocation_unavailable" };
    }
    const crl = result.claims;
    const validEntry = (e: { id: string; notValidAfter: string }) =>
      !!e && typeof e.id === "string" && revocationInstant(e.notValidAfter);
    if (crl.fmt !== "passcontrol.revocations" || !Number.isSafeInteger(crl.iat) ||
      !Array.isArray(crl.entries) || !crl.entries.every(validEntry) ||
      (crl.v === CRL_VERSION.max && crl.passRevocations !== `${issuer}/agents/{passport}/revocations`)) {
      return { ok: false, reason: "revocation_unavailable" };
    }
    if (!freshRevocationTime(crl.iat, freshness!)) return { ok: false, reason: "stale_revocations" };
    if (crl.entries.some((e) => e.id === c.sub && Date.parse(e.notValidAfter) < Date.now())) return { ok: false, reason: "revoked" };
    if (c.ver === AGENT_TOKEN_VERSION.max && c.pid != null) {
      if (crl.v !== CRL_VERSION.max) return { ok: false, reason: "revocation_unavailable" };
      const reason = await checkPassRevocation({
        issuer, passport: c.sub, pid: c.pid, created: c.iat, freshness: freshness!, transport, verifyOptions,
      });
      if (reason) return { ok: false, reason };
    }
  }
  return { ok: true, ...(c.sandbox ? { sandbox: c.sandbox } : {}), passport: c.sub, ...(c.mnd ? { mnd: c.mnd } : {}), owner, tier: owner?.tier ?? "unverified", issuer, notPermission: AGENT_NOT_PERMISSION };
}

export { verifyAgentRequest, MemorySeenNonce, mandateIntentValue, MANDATE_INTENT_HEADER } from "./agent-request.js";
export type { VerifyAgentRequestOptions, VerifyAgentRequestResult, SeenNonce, MandateIntent } from "./agent-request.js";
export { checkMandate } from './check-mandate.mjs';
export type { CheckMandateOptions, CheckMandateResult, MandateAnswer } from './check-mandate.mjs';

// ─── Stamp v1: offline evaluation of a presented mandate credential ───────────
//
// A PRECHECK, never the final word. A credential is a signed snapshot: it cannot
// see the running total, the count, revocation or the owner's stop. A passing
// answer therefore always lists what it did not check, and the live check
// (sdk/check-mandate.mjs) stays authoritative for "inside". The rules below copy
// lib/mandate/check.ts branch for branch on what a credential can see; the tie
// test compares the two on generated cases so they cannot drift apart.

export { MANDATE_CREDENTIAL_TYP, MANDATE_CREDENTIAL_VCT, MANDATE_SPECIAL_CONSTRAINT } from "../cli/mandate-credential.mjs";
export type MandateCredentialAct = (typeof MANDATE_ACTS)[number];

export interface EvaluateMandateOptions extends ArtifactPolicy {
  /** This door's own origin; a clause applies only where `where` equals it. */
  audience: string;
  /** The passport from a successful verifyAgent; the credential must be bound to it. */
  passport: string;
  /** The `mnd` reference from the same verifyAgent result. */
  mnd: MandateReference;
  act: MandateCredentialAct;
  /** Integer minor units, no conversion. Required exactly when the clause names a currency. */
  amount?: { value: number; currency: string };
  /** Replaces the default trust set. PQ issuers may also use a bare HTTP loopback origin. */
  trustedIssuers?: string[];
  fetch?: typeof fetch;
  /** Milliseconds since the epoch. Default: Date.now(). */
  now?: number;
}
/** What a credential cannot show. Always includes revocation and stop. */
export type MandateUnchecked = "total" | "count" | "revocation" | "stop";
export type EvaluateMandateResult =
  | { ok: true; sandbox?: { approval: string }; clause: number; unchecked: MandateUnchecked[]; liveCheckRequired: true; notPermission: string }
  | { ok: false; reason: VerifyFailure | "invalid_options" | "claims" | "wrong_passport" | "unknown_constraint" |
      "mandate_changed" | "expired" | "not_started" | "clause" | "currency" | "per_act" | "total" | "count" };

/**
 * Check a presented mandate credential against one act at this door, offline.
 * This is not permission and not the final decision: on success it names the
 * live state it could not see, and the door must run the live check (or accept
 * that risk explicitly) before acting. Unknown constraint types fail (AP2 rule).
 */
export async function evaluateMandateCredential(credential: string, options: EvaluateMandateOptions): Promise<EvaluateMandateResult> {
  const context = prepareMandateEvaluation(options);
  if (!context) return { ok: false, reason: "invalid_options" };

  // Wire form: `<compact JWS>~`, zero disclosures, no key-binding JWT.
  if (typeof credential !== "string" || credential.length > DOOR_TOKEN_MAX_CHARS || !credential.endsWith("~") ||
    credential.indexOf("~") !== credential.length - 1) return { ok: false, reason: "malformed" };
  const token = credential.slice(0, -1);
  const origins = (options.trustedIssuers ?? [DEFAULT_AGENT_ISSUER]).map(instanceArtifactOrigin);
  const verified = await verifySigned<Record<string, any>>(token, MANDATE_CREDENTIAL_TYP,
    { ...options, trustedIssuers: [] }, MANDATE_VERSION, { origins });
  if (!verified.ok) return verified;
  return evaluateMandateClaims(verified.claims, options, context);
}
