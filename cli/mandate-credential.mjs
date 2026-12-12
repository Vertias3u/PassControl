import { sha256 } from "@noble/hashes/sha256";
import { MANDATE_VCT_PREFIX } from "./artifact-policy.mjs";
import { AGENT_NOT_PERMISSION, doorOrigin } from "./artifact-jwks.mjs";
import { matchesRootPassportJwk } from "./pq-artifact-verification.mjs";

export const MANDATE_CREDENTIAL_TYP = "dc+sd-jwt";
export const MANDATE_CREDENTIAL_VCT = `${MANDATE_VCT_PREFIX}1`;
export const MANDATE_SPECIAL_CONSTRAINT = "eu.vertias.passcontrol.constraints.special.1";
export const MANDATE_ACTS = ["read", "create", "buy", "send_message", "sign_up"];

/** Same bytes as lib/mission/document.ts canonicalJson: UTF-16 key sort, safe integers only. */
function mandateCanonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("non-integer number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(mandateCanonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value;
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${mandateCanonicalJson(record[k])}`).join(",")}}`;
  }
  throw new Error("non-JSON value");
}
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const isNonNegativeSafe = (v) => Number.isSafeInteger(v) && v >= 0;

/** Structure only; the issuer already enforced the full mission grammar, and the hash pins the bytes. */
function credentialClause(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw;
  if (Object.keys(c).some((k) => !["kind", "where", "what", "until", "howMuch"].includes(k))) return null;
  if (typeof c.where !== "string" || !MANDATE_ACTS.includes(c.what) ||
    typeof c.until !== "string" || !Number.isFinite(Date.parse(c.until))) return null;
  if (c.howMuch !== undefined) {
    const h = c.howMuch;
    if (!h || typeof h !== "object" || Array.isArray(h) || Object.keys(h).length === 0 ||
      Object.keys(h).some((k) => !["perAct", "total", "count", "currency"].includes(k))) return null;
    for (const k of ["perAct", "total", "count"]) if (h[k] !== undefined && !isNonNegativeSafe(h[k])) return null;
    const money = h.perAct !== undefined || h.total !== undefined;
    if (money !== (h.currency !== undefined) || (h.currency !== undefined && (typeof h.currency !== "string" || !/^[A-Z]{3}$/.test(h.currency)))) return null;
  }
  return c;
}

export function prepareMandateEvaluation(options) {
  const now = options.now ?? Date.now();
  const audience = doorOrigin(options.audience);
  const amount = options.amount;
  if (!audience || !Number.isFinite(now) || typeof options.passport !== "string" || !options.passport ||
    !options.mnd || typeof options.mnd.id !== "string" || typeof options.mnd.hash !== "string" ||
    !MANDATE_ACTS.includes(options.act) ||
    (amount !== undefined && (!amount || !isNonNegativeSafe(amount.value) || typeof amount.currency !== "string" || !/^[A-Z]{3}$/.test(amount.currency))))
    return null;

  return { now, audience };
}

export function evaluateMandateClaims(c, options, { now, audience }) {
  const { amount } = options;
  // Envelope and bindings. Signed, so a mismatch is the issuer's or the presenter's, never ours to repair.
  if (typeof c.jti !== "string" || !Number.isSafeInteger(c.iat) ||
    !Number.isSafeInteger(c.nbf) || !Number.isSafeInteger(c.exp) || c.exp <= c.nbf ||
    typeof c.public_hash !== "string" || !/^[a-f0-9]{64}$/.test(c.public_hash) ||
    typeof c.private_hash !== "string" || !/^[a-f0-9]{64}$/.test(c.private_hash) || !Array.isArray(c.constraints))
    return { ok: false, reason: "claims" };
  const jwk = c.cnf?.jwk;
  if (!jwk || typeof jwk !== "object" || Object.keys(c.cnf).join(",") !== "jwk" ||
    (c.vct === MANDATE_CREDENTIAL_VCT
      ? jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || jwk.x !== options.passport
      : !matchesRootPassportJwk(jwk, options.passport))) return { ok: false, reason: "wrong_passport" };
  if (c.jti !== options.mnd.id) return { ok: false, reason: "claims" };
  // AP2: an evaluator MUST fail any constraint it does not implement. v1 issues exactly one.
  if (c.constraints.length !== 1 || c.constraints[0]?.type !== MANDATE_SPECIAL_CONSTRAINT ||
    !Array.isArray(c.constraints[0]?.clauses) || Object.keys(c.constraints[0]).sort().join(",") !== "clauses,type")
    return { ok: false, reason: "unknown_constraint" };
  const rawClauses = c.constraints[0].clauses;
  if (rawClauses.some((x) => !x || typeof x !== "object" || x.kind !== "special"))
    return { ok: false, reason: "unknown_constraint" };
  const clauses = rawClauses.map(credentialClause);
  if (clauses.length === 0 || clauses.some((x) => x === null)) return { ok: false, reason: "claims" };
  let publicHash;
  try { publicHash = hex(sha256(new TextEncoder().encode(mandateCanonicalJson(rawClauses)))); }
  catch { return { ok: false, reason: "claims" }; }
  if (publicHash !== c.public_hash) return { ok: false, reason: "claims" };

  // From here, the live check's order (lib/mandate/check.ts).
  if (now >= c.exp * 1000) return { ok: false, reason: "expired" };
  if (now < c.nbf * 1000) return { ok: false, reason: "not_started" };
  if (c.public_hash !== options.mnd.hash) return { ok: false, reason: "mandate_changed" };
  const index = clauses.findIndex((x) => x.where === audience && x.what === options.act);
  if (index < 0) return { ok: false, reason: "clause" };
  const clause = clauses[index], h = clause.howMuch;
  if (now >= Date.parse(clause.until)) return { ok: false, reason: "expired" };
  if ((h?.currency && (!amount || amount.currency !== h.currency)) || (!h?.currency && amount)) return { ok: false, reason: "currency" };
  if (h?.perAct !== undefined && amount.value > h.perAct) return { ok: false, reason: "per_act" };
  // A single act must fit on fresh counters; earlier acts are invisible here.
  if (h?.total !== undefined && (amount?.value ?? 0) > h.total) return { ok: false, reason: "total" };
  if (h?.count !== undefined && 1 > h.count) return { ok: false, reason: "count" };
  const unchecked = [
    ...(h?.total !== undefined ? ["total"] : []), ...(h?.count !== undefined ? ["count"] : []), "revocation", "stop"];
  return { ok: true, ...(c.sandbox ? { sandbox: c.sandbox } : {}), clause: index, unchecked, liveCheckRequired: true, notPermission: AGENT_NOT_PERMISSION };
}
