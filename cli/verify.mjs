import { authenticatedCutover, verifyArchivedReceipt } from "./archive-verification.mjs";
import { stripTrailingSlashes } from "./text-suffix.mjs";
import { isCheckpointReceiptId, receiptCheckpointFinality, verifyCheckpoint as verifyCheckpointJws,
  verifyCheckpointChain as verifyCheckpointHistory } from "./checkpoint-verification.mjs";
export { CHECKPOINT_TYP } from "./checkpoint-verification.mjs";
export { verifyIndexedMerkleProof } from "./indexed-merkle.mjs";

export function verifyCheckpoint(jws, options) {
  return verifyCheckpointJws(jws, { ...options, trustedIssuers: [options.issuer] });
}

export function verifyCheckpointChain(chain, options) {
  return verifyCheckpointHistory(chain, { ...options, trustedIssuers: [options.issuer] });
}

// Offline verification of what a PassControl deployment signs.
//
// The plain-ESM twin of sdk/verify.ts, for `passcontrol verify`. Duplicated
// rather than imported because the shipped CLI is transpilation-free; the tests
// pin the two implementations to agree on the cases that matter.
//
// Nothing here needs a PassControl account, an API key, or a passport. You need
// the artifact and the issuer's origin. That is the whole point.
import { sha256 } from "@noble/hashes/sha256";
import { MANDATE_CREDENTIAL_TYP, evaluateMandateClaims, prepareMandateEvaluation } from "./mandate-credential.mjs";
import { validReceiptClaims } from "./receipt-claims.mjs";
import { acceptCompactSignature, malformedSignatureStep, AGENT_TOKEN_VERSION, CRL_VERSION, MANDATE_VERSION, RECEIPT_VERSION, SESSION_VERSION,
  STATEMENT_VERSION, UPGRADE_DOCS } from "./artifact-policy.mjs";
import { DOOR_TOKEN_MAX_CHARS, JWKS_PATH, doorOrigin, fetchPinnedJson, instanceArtifactOrigin, instanceRootOrigin, loopbackInstanceOrigin, readJwks } from "./artifact-jwks.mjs";
import { decodePqArtifact, findPinnedRoot, validPqAgentTokenIdentity, instanceCandidates, matchPqSignature, pqSessionReceiptLimit, resolveInstanceRoot } from "./pq-artifact-verification.mjs";
import { decodeCanonical } from "./pq-core.mjs";
import { decodeEd25519Signature, verifyEd25519WithCanonicalPublicKey } from "./ed25519-verification.mjs";

export const RECEIPT_TYP = "passcontrol-receipt+jwt";
export const AGENT_TOKEN_TYP = "passcontrol-agent+jwt";
export const STATEMENT_TYP = "passcontrol-statement+jws";
export const SESSION_TYP = "passcontrol-session+jws";
// Its own version line, separate from the receipt's — see protocols.mjs.
export const STATEMENT_SUPPORTED_VER = STATEMENT_VERSION.max;
// Session seals: their own line too.
export const SESSION_SUPPORTED_VER = SESSION_VERSION.max;
// Receipts v2 add Direct Agent identity claims. This is a maximum, not an
// equality check: v1 receipts remain independently verifiable forever.
export const SUPPORTED_VER = RECEIPT_VERSION.max;

const fromB64url = (value) =>
  new Uint8Array(Buffer.from(String(value).replace(/-/g, "+").replace(/_/g, "/"), "base64"));

const decodeJson = (segment) => JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));

/**
 * Exact match after stripping a trailing slash. Prefix or suffix matching is
 * the classic issuer-confusion bug — `https://good.com.evil.com` and
 * `https://evil.com/?x=https://good.com` must both fail.
 */
export function matchesIssuer(iss, trusted) {
  const issuer = stripTrailingSlashes(String(iss));
  return trusted.some((candidate) => stripTrailingSlashes(String(candidate)) === issuer);
}

async function loadJwks(issuer, fetchImpl, cache, revalidate = false, strict = false) {
  if (!revalidate && cache?.has(issuer)) return cache.get(issuer);
  try {
    const url = new URL(JWKS_PATH, issuer).toString();
    let body;
    if (strict) {
      body = await fetchPinnedJson(url, fetchImpl, revalidate);
      if (!Array.isArray(body?.keys)) return null;
    } else {
      const res = await (revalidate ? fetchImpl(url, { cache: "no-cache" }) : fetchImpl(url));
      if (!res.ok) return null;
      body = await readJwks(res);
    }
    const keys = Array.isArray(body?.keys) ? body.keys : [];
    cache?.set(issuer, keys);
    return keys;
  } catch {
    return null;
  }
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const selectCandidates = (keys, kid) => keys.filter(
  (key) =>
    key?.kty === "OKP" &&
    key.crv === "Ed25519" &&
    typeof key.x === "string" &&
    (key.alg === undefined || key.alg === "EdDSA") &&
    (key.use === undefined || key.use === "sig") &&
    (!kid || !key.kid || key.kid === kid)
);

// Each artifact version line has its own claim and ceiling. Receipts default to `ver`.
async function verifySigned(
  token,
  typ,
  options,
  version = RECEIPT_VERSION,
  strict = false
) {
  const { issuer, fetch: fetchImpl = fetch, jwksCache } = options;
  if (typeof token !== "string") return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every(Boolean) ||
      (strict && (!parts.every(part => /^[A-Za-z0-9_-]+$/.test(part)) || !decodeCanonical(parts[2])))) {
    return { ok: false, reason: "malformed" };
  }

  let header;
  let claims;
  try {
    header = decodeJson(parts[0]);
    claims = decodeJson(parts[1]);
  } catch {
    return { ok: false, reason: "malformed" };
  }

  if (!isRecord(header) || !isRecord(claims)) {
    return { ok: false, reason: "malformed" };
  }

  const reason = acceptCompactSignature(header, claims, version, { ...options, strictCutover: true });
  const needsArchive = reason === "archive_proof_required" && version.legacyLifetime === undefined;
  const pq = !reason && header.alg !== "EdDSA";
  if (pq && !decodePqArtifact(parts)) return { ok: false, reason: "malformed" };
  const edSignature = strict && !reason && !pq ? decodeEd25519Signature(parts[2]) : undefined;
  if (edSignature === null) return { ok: false, reason: "malformed" };
  if (reason === "bad_signature" ||
      (reason === "malformed" && malformedSignatureStep(header, claims, version) === "algorithm"))
    return { ok: false, reason };
  if (header.typ !== typ) return { ok: false, reason: "wrong_type" };
  const rawIssuer = typeof claims.iss === "string" ? claims.iss : "";
  const strictOrigin = pq ? instanceArtifactOrigin : doorOrigin;
  const rootOriginRequired = pq || needsArchive;
  const iss = strict ? strictOrigin(rawIssuer) : rootOriginRequired ? instanceRootOrigin(rawIssuer) : rawIssuer;
  if (!iss) return { ok: false, reason: "untrusted_issuer" };
  const trusted = strict ? strictOrigin(issuer) === iss
    : rootOriginRequired && iss.startsWith("http://") ? loopbackInstanceOrigin(issuer) === iss
    : matchesIssuer(rawIssuer, [issuer]);
  if (!trusted) {
    return { ok: false, reason: "untrusted_issuer" };
  }
  const pinnedRoot = pq ? findPinnedRoot(options.pinnedRoots, iss) : undefined;
  if (pinnedRoot && (pinnedRoot.pin === null || (pinnedRoot.pin === undefined && options.trustOnFirstUse !== true)))
    return { ok: false, reason: "root_not_pinned" };
  if (reason && (!needsArchive || !findPinnedRoot(options.pinnedRoots, iss).pin)) return { ok: false, reason };
  if (strict && (typeof header.kid !== "string" || !header.kid)) return { ok: false, reason: "unknown_key" };
  const pinnedJwks = strict || needsArchive || (pq && iss.startsWith("http://"));
  let keys = await loadJwks(iss, fetchImpl, jwksCache, false, pinnedJwks);
  if (!keys) return { ok: false, reason: "jwks_unreachable" };

  const select = async keys => {
    if (!pq) return { candidates: selectCandidates(strict ? keys.filter(key => typeof key?.kid === "string" && key.kid) : keys, header.kid) };
    const root = await resolveInstanceRoot(iss, keys, options, pinnedRoot);
    if (!root.ok) return { candidates: [], reason: root.reason };
    return { candidates: instanceCandidates(keys, header, { ...root, issuer: iss, at: claims.iat }) };
  };
  let selection = await select(keys);
  if (selection.candidates.length === 0 && (!selection.reason || selection.reason === "unknown_key")) {
    // A cached key set may predate a rotation. Revalidate once before calling the key unknown.
    const fresh = await loadJwks(iss, fetchImpl, jwksCache, true, pinnedJwks);
    if (fresh) {
      keys = fresh;
      selection = await select(fresh);
    }
  }
  const { candidates } = selection;
  if (candidates.length === 0) return { ok: false, reason: selection.reason ?? "unknown_key" };

  if (pq) {
    const failure = matchPqSignature(parts, header.alg, candidates);
    if (failure) return { ok: false, reason: failure };
    if (typ === AGENT_TOKEN_TYP && !validPqAgentTokenIdentity(claims, header.alg)) {
      return { ok: false, reason: "claims" };
    }
    return { ok: true, claims };
  }

  const signature = edSignature ?? decodeEd25519Signature(parts[2]);
  if (!signature) return { ok: false, reason: "malformed" };
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  for (const key of candidates) {
    if (!verifyEd25519WithCanonicalPublicKey(signature, signed, key.x)) continue;
    if (!needsArchive) {
      const archive = await authenticatedCutover(iss, keys, options);
      if (!archive.ok) return archive;
      const { cutover } = archive;
      if (cutover !== undefined && acceptCompactSignature(header, claims, version, { cutover }) === "legacy_after_cutover") {
        return { ok: false, reason: "legacy_after_cutover" };
      }
    }
    if (needsArchive) {
      if (typ === RECEIPT_TYP && !validReceiptClaims(claims)) return { ok: false, reason: "claims" };
      if (!await verifyArchivedReceipt(token, claims, header.kid, keys, options)) return { ok: false, reason };
    }
    return { ok: true, claims };
  }
  return { ok: false, reason: "bad_signature" };
}

export async function verifyReceipt(jws, options) {
  const trust = options.checkpoint === false ? options : { ...options, jwksCache: options.jwksCache ?? new Map() };
  const result = await verifySigned(jws, RECEIPT_TYP, trust);
  if (!result.ok) return result;
  if (!validReceiptClaims(result.claims)) return { ok: false, reason: "claims" };
  if (result.claims.ver !== 6) return options.requirePostQuantum ? { ...result, finality: "pq_final" } : result;
  if (options.checkpoint === false) return result;
  if (!isCheckpointReceiptId(result.claims.jti)) return { ...result, finality: "unverified" };
  return { ...result, finality: await receiptCheckpointFinality(jws, result.claims, trust) };
}

/** Verify the signature and issuer of a CRL. The door applies freshness and revocation policy. */
export function verifyRevocationList(jws, options) {
  return verifySigned(jws, "passcontrol-crl+jws", options, CRL_VERSION, true);
}

/** Verify the issuer signature of a mandate credential. A door must still evaluate the act. */
export function verifyMandateCredential(credential, options) {
  if (typeof credential !== "string" || credential.length > DOOR_TOKEN_MAX_CHARS ||
      !credential.endsWith("~") || credential.indexOf("~") !== credential.length - 1) {
    return Promise.resolve({ ok: false, reason: "malformed" });
  }
  return verifySigned(credential.slice(0, -1), MANDATE_CREDENTIAL_TYP, options, MANDATE_VERSION, true);
}

export async function evaluateMandateCredential(credential, options) {
  const context = prepareMandateEvaluation(options);
  if (!context) return { ok: false, reason: "invalid_options" };
  const verified = await verifyMandateCredential(credential, options);
  return verified.ok ? evaluateMandateClaims(verified.claims, options, context) : verified;
}

/** Plain identity wording for the owner-stop receipt, not an agent credential. */
export function describeGatewayEnding(ending) {
  const trigger = { kill_switch: "kill switch", session: "session stop", service: "service stop", mission_end: "mission end", budget_pause: "budget pause line" }[ending.trg];
  return `Ended by PassControl on the owner's stop (${trigger}), not a call by the agent. No passport or agent key signed it.`;
}

/**
 * Verify a signed spend statement.
 *
 * A valid statement proves the issuer committed to a fixed set of receipts for
 * that window at signing time, and that it follows a specific earlier statement.
 * It is NOT an independent audit of the totals: recomputing `root` needs every
 * receipt in the window, which the holder of a statement does not have.
 */
export function verifyStatement(jws, options) {
  return verifySigned(jws, STATEMENT_TYP, options, STATEMENT_VERSION);
}

/**
 * Fold a receipt and an inclusion path back to a root.
 *
 * `false` means "not in THIS root" — not "not attested". Pairing a receipt with
 * the wrong day's statement returns a truthful `false` that reads like an
 * accusation, and nothing here can tell the difference.
 */
export function verifyInclusion(receiptJws, proof, root) {
  const bytes = (v) => (typeof v === "string" ? fromB64url(v) : v);
  // Same domain separation as lib/merkle.ts: 0x00 for a leaf, 0x01 for a node,
  // so a leaf can never be passed off as an internal node.
  const hash = (prefix, ...parts) => {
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
    let node = hash(0x00, new TextEncoder().encode(String(receiptJws)));
    for (const step of proof ?? []) {
      const sibling = bytes(step.hash);
      node = step.right ? hash(0x01, node, sibling) : hash(0x01, sibling, node);
    }
    const target = bytes(root);
    if (node.length !== target.length) return false;
    for (let i = 0; i < node.length; i++) if (node[i] !== target[i]) return false;
    return true;
  } catch {
    return false;
  }
}

export async function verifyAgentToken(token, options) {
  const { audience, now = () => Date.now() } = options;
  if (!audience) return { ok: false, reason: "wrong_audience" };

  const result = await verifySigned(token, AGENT_TOKEN_TYP, options, AGENT_TOKEN_VERSION);
  if (!result.ok) return result;

  if (result.claims.aud !== audience) return { ok: false, reason: "wrong_audience" };
  const seconds = Math.floor(now() / 1000);
  if (typeof result.claims.exp !== "number" || result.claims.exp <= seconds) {
    return { ok: false, reason: "expired" };
  }
  return result;
}

// ── Session seals ────────────────────────────────────────────────────────────

/** Leaf and node hashing, the same domain separation as verifyInclusion above. */
function sessionHash(prefix, ...parts) {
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

/** lib/merkle.ts's root: leaves in bundle order, an odd node promoted unchanged. */
function sessionRoot(bundle) {
  if (bundle.length === 0) return null;
  let level = bundle.map((jws) => sessionHash(0x00, new TextEncoder().encode(jws)));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(level[i + 1] ? sessionHash(0x01, level[i], level[i + 1]) : level[i]);
    }
    level = next;
  }
  return Buffer.from(level[0]).toString("base64url");
}

function decodePayload(jws) {
  try {
    const claims = decodeJson(String(jws).split(".")[1] ?? "");
    return claims && typeof claims === "object" && !Array.isArray(claims) ? claims : null;
  } catch {
    return null;
  }
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const orNull = (v) => (typeof v === "string" ? v : null);

/** Tree and model lists, compared as sets: one canonical string each. */
function canonical(entries, keys) {
  if (!Array.isArray(entries)) return null;
  return JSON.stringify(
    entries
      .map((e) => keys.map((k) => (k.text ? orNull(e?.[k.name]) : num(e?.[k.name]))))
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0))
  );
}
const TREE_KEYS = [{ name: "agt", text: true }, { name: "par", text: true }, { name: "n" }, { name: "cost" }, { name: "refused" }];
const MODEL_KEYS = [{ name: "mdl", text: true }, { name: "n" }, { name: "cost" }];

/** What the bundle itself adds up to, from the receipts' own claims. */
function bundleTotals(decoded) {
  const tree = new Map();
  const models = new Map();
  let cost = 0;
  let unp = 0;
  for (const c of decoded) {
    if (!c) continue;
    const ctx = c.ctx && typeof c.ctx === "object" ? c.ctx : {};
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

/**
 * A journal entry is a receipt id, or `{ id, ... }` as the sidecar writes it. This
 * session's ids (and lines naming no session), and how many named another (`ses`):
 * one sidecar run serves many sessions.
 */
function journalIds(journal, session) {
  if (!Array.isArray(journal)) return null;
  const ids = [];
  let other = 0;
  for (const entry of journal) {
    const id = typeof entry === "string" ? entry : entry && typeof entry === "object" ? entry.id : undefined;
    if (typeof id !== "string" || id.length === 0) return null;
    const ses = entry && typeof entry === "object" ? entry.ses : undefined;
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
 * Without a journal a seal is no stronger than a statement: `checks.journal` is
 * null and says so. A journaled id that is absent is MISSING, not tampering: the
 * gateway's log write is best-effort, so a lost row and an omission look alike.
 * Receipts in the bundle but not the journal are reported in `unjournaled` and
 * never fail the session.
 */
export async function verifySession(input, options) {
  const jwksCache = options.jwksCache ?? new Map();
  const opts = { ...options, jwksCache };
  const result = {
    ok: false,
    checks: { signature: false, bundle: null, receipts: null, journal: null },
    mismatched: [],
    rejected: [],
    missing: [],
    unjournaled: [],
    otherSessions: 0,
  };

  const sealed = await verifySigned(input?.seal, SESSION_TYP, opts, SESSION_VERSION);
  if (!sealed.ok) return { ...result, reason: sealed.reason };
  const claims = sealed.claims;
  result.claims = claims;
  result.checks.signature = true;

  const bundle = Array.isArray(input?.bundle) && input.bundle.every((j) => typeof j === "string") ? input.bundle : null;
  const pqHeader = claims.v === SESSION_VERSION.max ? decodePqArtifact(input.seal.split("."))?.header : undefined;
  if (!bundle || (pqHeader && bundle.length > pqSessionReceiptLimit(pqHeader.alg))) {
    return { ...result, reason: "malformed_bundle", checks: { ...result.checks, bundle: false } };
  }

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
  const seen = new Set();
  for (let index = 0; index < bundle.length; index++) {
    const id = orNull(decoded[index]?.jti);
    const verified = await verifyReceipt(bundle[index], { ...opts, checkpoint: false });
    let reason = verified.ok ? null : verified.reason;
    if (verified.ok) {
      const c = verified.claims;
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
      const inBundle = new Set(decoded.map((c) => orNull(c?.jti)).filter(Boolean));
      const predecessors = new Set(decoded.map((c) => orNull(c?.prev)).filter(Boolean));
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

/** Human-readable one-liners. Kept here so the CLI and its tests agree on wording. */
export const FAILURE_REASONS = {
  claims: "the receipt carries missing or conflicting claims",
  root_not_pinned: "the issuer has no trusted post-quantum root pin",
  archive_proof_required: "the Ed25519 signature requires archive inclusion proof",
  archive_unavailable: "the archive cutover could not be authenticated",
  lattice_signatures_refused: "lattice signatures are refused during the lattice signature emergency",
  legacy_after_cutover: "the artifact uses Ed25519 after cutover",
  malformed: "malformed artifact or invalid version and signature algorithm pairing",
  bad_signature: "signature does not verify against the issuer's published key",
  wrong_type: "this artifact is a different type than the one you asked to verify",
  untrusted_issuer: "the issuer in the artifact is not the one you named",
  unknown_key: "the issuer does not publish the key this was signed with",
  jwks_unreachable: "could not fetch the issuer's key set",
  unsupported_version: `unsupported version, upgrade PassControl (${UPGRADE_DOCS})`,
  wrong_audience: "minted for a different audience",
  expired: "expired",
  malformed_bundle: "the bundle is not a list of receipts",
  malformed_journal: "the journal could not be read as a list of receipt ids",
  other_session: "this receipt is not from the sealed session",
  other_agent: "this receipt is from a different agent than the seal names",
  outside_period: "this receipt falls outside the seal's time window",
  duplicate: "the same receipt appears twice in the bundle",
};
