import { acceptSignature, latticeSignaturesRefused } from "./artifact-policy.mjs";
// Signed delegation, client side (Bet D; plans/delegation-design.md §3, §8, §10).
//
// Plain ESM, shared by the SDK (sdk/passcontrol.ts, sdk/verify.ts) and the CLI, as
// cli/protocols.mjs is, so the two verifiers cannot disagree.
//
// - createDelegationLink: sign a link granting a narrower slice to a worker's
//   passport ID. The worker keeps its own secret and signs with its own pass.
// - checkDelegationChain: the offline half of the gateway's rules, for anyone holding
//   a chain. Signatures by position, issuers, depth, parent hashes, caps and expiries
//   that only narrow. It checks scope narrowing between links. The gateway checks
//   the first link against the agent's current scope when the worker exchanges it.
// - verifyReceiptDelegation: tie a worker's receipt (ver 3, auth.kind "delegated") to
//   the chain that authorised it.
import { deriveEd25519PublicKey, randomEd25519Seed, signEd25519 } from "./ed25519-signing.mjs";
import { sha256 } from "@noble/hashes/sha256";
import { decodeEd25519PublicKey, decodeEd25519Signature, verifyEd25519Zip215False } from "./ed25519-verification.mjs";

import {
  ALGS, INSTANCE_ALG, ROOT_ALG, budgetFor, decodeCanonical, decodeJson, jwkToPublicKey,
  formatPassportId, parsePassId, parsePassportId, sign, verifyArtifactPass, verifySignature,
} from "./pq-core.mjs";

export const DELEGATION_TYP = "passcontrol-delegation+jws";
export const DELEGATION_MAX_DEPTH = 2;
export const DELEGATION_MAX_LIFETIME_S = 24 * 3600;
const IAT_SKEW_S = 30;
export const MAX_LINK_CHARS = budgetFor("delegationLink", ROOT_ALG);
const MAX_SCOPE_ENTRIES = 16;
const MAX_MODELS_PER_ENTRY = 32;
const MAX_PROVIDER_CHARS = 32;
const PROVIDER_RE = /^[a-z0-9_-]+$/;
const RESERVED_JTI = /^(?:ses|msn)_/;
const JTI_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MEMBERS = ["iss", "sub", "aud", "jti", "iat", "exp", "dep", "max", "scope", "cap"];

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = typeof btoa !== "undefined" ? btoa(bin) : Buffer.from(bin, "binary").toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = typeof atob !== "undefined" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const json = (part) => JSON.parse(dec.decode(fromB64url(part)));
const isInt = (v) => typeof v === "number" && Number.isSafeInteger(v);
/** SHA-256 of the links joined by commas, base64url: what a receipt's `auth.ch` commits to. */
export function delegationChainHash(chain) {
  return b64url(sha256(enc.encode(chain.join(","))));
}

/** A fresh Ed25519 key for a worker. Keep `privateKey` in the worker; send only `publicKey`. */
export function generateWorkerKey() {
  const priv = randomEd25519Seed();
  return { publicKey: b64url(deriveEd25519PublicKey(priv)), privateKey: b64url(priv) };
}

function decodeLink(compact) {
  if (typeof compact !== "string" || compact.length > MAX_LINK_CHARS) return null;
  const [h, p, s, ...rest] = compact.split(".");
  if (rest.length || !h || !p || !s) return null;
  try {
    const header = json(h);
    if (!header || Object.keys(header).length !== 2 || !["EdDSA", INSTANCE_ALG, ROOT_ALG].includes(header.alg) || header.typ !== DELEGATION_TYP) return null;
    const alg = header.alg;
    const pq = alg !== "EdDSA";
    if (pq && !decodeCanonical(h)) return null;
    const payload = pq ? decodeJson(p) : json(p);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    if (compact.length > budgetFor("delegationLink", alg === ROOT_ALG ? ROOT_ALG : INSTANCE_ALG)) return null;
    const signature = pq ? decodeCanonical(s, ALGS[alg].signatureBytes) : decodeEd25519Signature(s);
    if (!signature) return null;
    return { alg, payload, signingInput: `${h}.${p}`, signature };
  } catch {
    return null;
  }
}

/**
 * Sign one link. `parentChain` is the signer's own chain when a WORKER delegates on
 * (depth 2); omit it when the delegator signs the root link. The local checks mirror the
 * gateway's, so a bad link fails here with a reason rather than at the exchange.
 * `unchecked` skips them (tests only): the gateway still refuses.
 */
export function createDelegationLink(opts) {
  const pass = opts.pass;
  const root = opts.root;
  if (root && (pass || root.alg !== ROOT_ALG || !latticeSignaturesRefused())) {
    throw new Error("delegation: root signing requires LATTICE_SIGNATURES=refuse");
  }
  const alg = root ? ROOT_ALG : pass ? INSTANCE_ALG : "EdDSA";
  const priv = root || pass ? null : fromB64url(opts.signerPrivateKey);
  if (priv && priv.length !== 32) throw new Error("delegation: signerPrivateKey must encode 32 bytes");
  const derived = root ? formatPassportId(ROOT_ALG, root.publicKey) : priv ? b64url(deriveEd25519PublicKey(priv)) : null;
  const iss = opts.signerKeyId ?? derived;
  const parentChain = opts.parentChain ?? [];
  const now = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const dep = parentChain.length + 1;
  let exp = now + Math.floor(opts.ttlSeconds);
  let max = opts.allowFurtherDelegation === false ? dep : DELEGATION_MAX_DEPTH;
  let ph;
  if (!opts.unchecked && dep > DELEGATION_MAX_DEPTH) {
    throw new Error(`delegation: depth ${dep} is past the maximum of ${DELEGATION_MAX_DEPTH}`);
  }
  if (parentChain.length > 0) {
    const parent = decodeLink(parentChain[parentChain.length - 1]);
    if (!parent) throw new Error("delegation: the parent chain does not decode");
    const p = parent.payload;
    exp = Math.min(exp, p.exp);
    max = Math.min(max, p.max);
    ph = b64url(sha256(enc.encode(parentChain[0])));
    if (!opts.unchecked) {
      if (parent.alg !== alg) throw new Error("delegation: mixed algorithms");
      if (p.sub !== iss) throw new Error("delegation: only the worker the parent link names may delegate on");
      if (opts.capMicrocents > p.cap) throw new Error("delegation: a link's cap cannot exceed its parent's cap");
      if (dep > p.max) throw new Error("delegation: the parent link does not allow further delegation");
    }
  }
  if (!opts.unchecked) {
    if (pass) {
      if (parsePassportId(iss)?.alg !== ROOT_ALG || parsePassportId(opts.workerPublicKey)?.alg !== ROOT_ALG ||
          !parsePassId(pass.pid) || now < pass.nbf || now >= pass.exp) throw new Error("delegation: invalid boarding pass or passport");
      exp = Math.min(exp, pass.exp);
    }
    if (!pass && iss !== derived) throw new Error("delegation: signerKeyId is not the signer's key");
    if (root && parsePassportId(opts.workerPublicKey)?.alg !== ROOT_ALG) throw new Error("delegation: worker must use a root passport");
    if (!pass && !root && !decodeEd25519PublicKey(opts.workerPublicKey)) throw new Error("delegation: workerPublicKey must be a 32-byte key, base64url");
    if (!isInt(opts.capMicrocents) || opts.capMicrocents < 0) throw new Error("delegation: capMicrocents must be a non-negative integer");
    if (!(exp > now) || exp - now > DELEGATION_MAX_LIFETIME_S) throw new Error("delegation: the lifetime must be between 1 second and 24 hours");
  }
  // `ses_` and `msn_` are ledger ids the gateway mints itself and refuses in a link.
  if (opts.jti !== undefined && RESERVED_JTI.test(opts.jti)) throw new Error("delegation: a jti may not start with ses_ or msn_");
  let jti = opts.jti;
  while (jti === undefined || RESERVED_JTI.test(jti)) jti = b64url(crypto.getRandomValues(new Uint8Array(18)));
  const payload = {
    iss,
    sub: opts.workerPublicKey,
    aud: opts.audience,
    jti,
    ...(pass ? { pid: pass.pid } : {}),
    iat: now,
    exp,
    dep,
    max,
    ...(ph ? { ph } : {}),
    scope: opts.scope,
    cap: opts.capMicrocents,
  };
  const input = `${b64url(enc.encode(JSON.stringify({ alg, typ: DELEGATION_TYP })))}.${b64url(enc.encode(JSON.stringify(payload)))}`;
  const key = root ?? pass?.key;
  const signature = key ? sign(alg, key, enc.encode(input)) : signEd25519(enc.encode(input), priv);
  const compact = `${input}.${b64url(signature)}`;
  if (!opts.unchecked && compact.length > budgetFor("delegationLink", root ? ROOT_ALG : INSTANCE_ALG)) throw new Error("delegation: link is too large");
  return compact;
}

// Mirrors lib/delegation/chain.ts and lib/scope.ts. Server parity is tested on signed chains.
const MAX_MODEL_LEN = 200;
const MAX_WILDCARDS = 4;
const LINE_TERMINATORS = new Set(["\n", "\r", "\u2028", "\u2029"]);

function globMatches(pattern, model) {
  let p = 0;
  let m = 0;
  let starP = -1;
  let starM = 0;
  while (m < model.length) {
    const pc = pattern[p];
    if (pc === "*") {
      starP = p++;
      starM = m;
    } else if (pc === model[m]) {
      p++;
      m++;
    } else if (starP >= 0 && !LINE_TERMINATORS.has(model[starM])) {
      p = starP + 1;
      m = ++starM;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

function modelPatternIsUsable(pattern) {
  if (pattern.length === 0 || pattern.length > MAX_MODEL_LEN) return false;
  let wildcards = 0;
  for (const char of pattern) {
    if (char === "*") wildcards++;
  }
  return wildcards <= MAX_WILDCARDS;
}

function modelMatches(pattern, model) {
  // Both arguments came through readScope. Preserve the server's match-all rule.
  return pattern === "*" || globMatches(pattern, model);
}

function readScope(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SCOPE_ENTRIES) return null;
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const { provider, models } = entry;
    if (Object.keys(entry).length !== 2) return null;
    if (typeof provider !== "string" || provider.length > MAX_PROVIDER_CHARS || !PROVIDER_RE.test(provider)) return null;
    if (!Array.isArray(models) || models.length < 1 || models.length > MAX_MODELS_PER_ENTRY) return null;
    if (!models.every((m) => typeof m === "string" && modelPatternIsUsable(m))) return null;
    out.push({ provider, models: [...models] });
  }
  return out;
}

/**
 * Rule 6: the child may name only what the parent allows, and may not widen a pattern.
 * A child model is allowed when it is IDENTICAL to one of the parent's patterns for that
 * provider, or a literal (no `*`, no leading `~`) that a parent pattern matches. A
 * narrower wildcard (`claude-h*` under `claude-*`) is refused: proving glob ⊆ glob is not
 * worth the risk.
 */
function scopeNarrows(child, parent) {
  return child.every((entry) => {
    const parentEntries = parent.filter((p) => p?.provider === entry.provider && Array.isArray(p.models));
    if (parentEntries.length === 0) return false;
    return entry.models.every((model) => {
      if (parentEntries.some((p) => p.models.includes(model))) return true;
      if (model.includes("*") || model.startsWith("~")) return false;
      return parentEntries.some((p) => p.models.some((pattern) => typeof pattern === "string" && modelPatternIsUsable(pattern) && modelMatches(pattern, model)));
    });
  });
}

/** Unverified lookup hints. The chain verifier checks position and every signature. */
export function delegationPassHints(chain) {
  if (!Array.isArray(chain) || chain.length < 1 || chain.length > DELEGATION_MAX_DEPTH) return null;
  const links = chain.map(decodeLink);
  if (!links.every(link => link?.alg === INSTANCE_ALG && parsePassportId(link.payload.iss)?.alg === ROOT_ALG &&
    parsePassId(link.payload.pid))) return null;
  return links.map(({ payload: { iss, pid } }) => ({ iss, pid }));
}

/**
 * Check the offline chain rules. `nowSeconds` defaults to the current Unix time
 * in seconds. Pass `null` to skip wall-clock checks for historical verification.
 */
export function checkDelegationChain({ chain, rootPassportId, audience, nowSeconds = Math.floor(Date.now() / 1000), passes, rootScope = null, rootExpiry = Infinity, policy }) {
  const fail = (reason) => ({ ok: false, reason });
  if (!Array.isArray(chain) || chain.length < 1 || chain.length > DELEGATION_MAX_DEPTH) return fail("malformed");
  const pq = parsePassportId(rootPassportId)?.alg === ROOT_ALG;
  let parent = { key: rootPassportId, cap: Infinity, exp: rootExpiry, max: DELEGATION_MAX_DEPTH, scope: rootScope };
  const links = [];
  let chainAudience = audience;
  let chainAlgorithm;
  for (let i = 0; i < chain.length; i++) {
    const position = i + 1;
    const link = decodeLink(chain[i]);
    if (!link) return fail("malformed");
    const p = link.payload;
    if ((link.alg !== "EdDSA") !== pq || acceptSignature({
      artifact: "delegation_link", alg: link.alg, iat: p.iat, policy: { ...policy, chainAlgorithm },
    })) return fail("signature");
    chainAlgorithm = link.alg;
    const passSigned = link.alg === INSTANCE_ALG;
    const expected = [...MEMBERS, ...(position === 2 ? ["ph"] : []), ...(passSigned ? ["pid"] : [])];
    if (Object.keys(p).length !== expected.length || !expected.every((k) => k in p)) return fail("malformed");
    if ((pq ? parsePassportId(p.sub)?.alg !== ROOT_ALG || (passSigned && !parsePassId(p.pid)) : !decodeEd25519PublicKey(p.sub)) || typeof p.aud !== "string" ||
        typeof p.jti !== "string" || !JTI_RE.test(p.jti) || RESERVED_JTI.test(p.jti) ||
        ![p.iat, p.exp, p.dep, p.max, p.cap].every(isInt) || p.cap < 0) return fail("malformed");
    const scope = readScope(p.scope);
    if (!scope || links.some((previous) => previous.jti === p.jti)) return fail("malformed");
    if (p.iss !== parent.key) return fail("issuer");
    let valid = false;
    try {
      if (passSigned) {
        const pass = verifyArtifactPass(passes?.get(p.pid), {
          issuer: audience ?? p.aud, passport: parent.key, pid: p.pid, created: p.iat,
        });
        if (!pass) return fail("signature");
        if (p.exp > pass.exp) return fail("expiry");
        valid = verifySignature(INSTANCE_ALG, jwkToPublicKey(pass.key), enc.encode(link.signingInput), link.signature);
      } else if (link.alg === ROOT_ALG) {
        valid = verifySignature(ROOT_ALG, parsePassportId(parent.key), enc.encode(link.signingInput), link.signature);
      } else {
        const key = decodeEd25519PublicKey(parent.key);
        valid = Boolean(key) && verifyEd25519Zip215False(link.signature, enc.encode(link.signingInput), key);
      }
    } catch {
      valid = false;
    }
    if (!valid) return fail("signature");
    if (chainAudience === undefined) chainAudience = p.aud;
    if (p.aud !== chainAudience) return fail("audience");
    if (p.dep !== position || p.max > parent.max || p.dep > p.max) return fail("depth");
    if (parent.scope && !scopeNarrows(scope, parent.scope)) return fail("scope");
    if (p.cap > parent.cap) return fail("cap");
    if (p.exp <= p.iat || p.exp > parent.exp || p.exp - p.iat > DELEGATION_MAX_LIFETIME_S) return fail("expiry");
    if (nowSeconds !== null && (p.iat > nowSeconds + IAT_SKEW_S || nowSeconds >= p.exp)) return fail("expiry");
    if (position === 2 && p.ph !== b64url(sha256(enc.encode(chain[0])))) return fail("parent_hash");
    links.push({ jti: p.jti, iss: p.iss, sub: p.sub, iat: p.iat, exp: p.exp, dep: p.dep, max: p.max, cap: p.cap, scope, ...(passSigned ? { pid: p.pid } : {}) });
    parent = { key: p.sub, cap: p.cap, exp: p.exp, max: p.max, scope };
  }
  return { ok: true, leaf: links[links.length - 1], links, chainHash: delegationChainHash(chain) };
}

/**
 * A worker's receipt and the chain behind it: the chain is rooted in the receipt's
 * passport (`sub`), its hash is the receipt's `auth.ch`, its leaf is the worker in
 * `auth.act` under `auth.dlg`. Verify the receipt's signature first (verifyReceipt).
 */
export function verifyReceiptDelegation(claims, chain, options = {}) {
  void options.nowSeconds;
  const auth = claims && claims.auth;
  if (!auth || auth.kind !== "delegated") return { ok: false, reason: "not_delegated" };
  // No clock: a receipt outlives the delegation it was made under, and what it attests
  // (this chain authorised this worker when the gateway checked it) does not expire.
  const checked = checkDelegationChain({ chain, rootPassportId: claims.sub, audience: options.audience ?? claims.iss, nowSeconds: null, passes: options.passes, policy: options });
  if (!checked.ok) return checked;
  if (checked.chainHash !== auth.ch) return { ok: false, reason: "chain_hash" };
  if (checked.leaf.sub !== auth.act || checked.leaf.jti !== auth.dlg || checked.leaf.dep !== auth.dep) {
    return { ok: false, reason: "leaf" };
  }
  return { ok: true, chain: checked };
}
