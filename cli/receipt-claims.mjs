import { exactMembers, parsePassportId } from "./pq-core.mjs";
import { DOOR_ACT_RECEIPT_VERSION } from "./protocols.mjs";
import { validDoorActClaims } from "./door-act.mjs";
import { PQ_RECEIPT_VER } from "./artifact-policy.mjs";

export { PQ_RECEIPT_VER };
export const LEGACY_RECEIPT_VERSIONS = [1, 2, 3, 4, DOOR_ACT_RECEIPT_VERSION];

const record = (value) => value && typeof value === "object" && !Array.isArray(value)
  ? value : null;
const text = (value) => typeof value === "string" && value.length > 0;
const number = (value) => Number.isSafeInteger(value) && value >= 0;

export function receiptAuthKind(claims) {
  if (claims.ver !== PQ_RECEIPT_VER) {
    return LEGACY_RECEIPT_VERSIONS.includes(claims.ver)
      ? ["passport", "direct_key", "delegated", "gateway_ending", "door_act"][claims.ver - 1]
      : null;
  }
  switch (record(claims.auth)?.kind) {
    case "passport": return "passport";
    case "direct_key": return "direct_key";
    case "delegated": return "delegated";
    case "gateway_ending": return "gateway_ending";
    case "door_act": return "door_act";
    default: return null;
  }
}

export function validInstanceDoorActClaims(claims) {
  if (claims.ver === DOOR_ACT_RECEIPT_VERSION) return validDoorActClaims(claims);
  if (claims.ver !== PQ_RECEIPT_VER || receiptAuthKind(claims) !== "door_act" ||
      typeof claims.sub !== "string" || !parsePassportId(claims.sub)) return false;
  // Reuse the frozen structural checks. The passport grammar and kind/version
  // have already been checked above. The original signed claims are preserved.
  return validDoorActClaims({
    ...claims, ver: DOOR_ACT_RECEIPT_VERSION, sub: claims.sub.replace(/^slh1\./, ""),
  });
}

export function validPqReceiptClaims(c) {
  const auth = record(c.auth);
  const kind = receiptAuthKind(c);
  const usage = record(c.use);
  const result = record(c.res);
  if (c.ver !== PQ_RECEIPT_VER || !kind || !auth || !text(c.jti) || !text(c.agid) ||
      !text(c.prov) || !text(c.mth) || typeof c.path !== "string" || !number(c.iat) || !number(c.cost) ||
      !usage || !number(usage.in) || !number(usage.out) || !result || !text(result.status) || !number(result.http)) return false;
  const hasOnly = (...keys) => Object.keys(auth).every(key => keys.includes(key));
  const passport = () => typeof c.sub === "string" && !!parsePassportId(c.sub);
  if ((kind !== "door_act" && ("door" in c || c.cls === "door" || c.prov === "door")) ||
      (kind !== "gateway_ending" && "end" in c)) return false;
  switch (kind) {
    case "passport":
      return passport() && text(c.vjti) && hasOnly("kind", "prf") && (auth.prf === undefined || auth.prf === true);
    case "direct_key":
      return c.sub === c.agid && c.sub !== "gateway" && !("vjti" in c) && hasOnly("kind", "kid", "use") && text(auth.kid) && text(auth.use);
    case "delegated":
      return passport() && text(c.vjti) && hasOnly("kind", "act", "dlg", "dep", "ch", "prf") &&
        typeof auth.act === "string" && !!parsePassportId(auth.act) && text(auth.dlg) &&
        (auth.dep === 1 || auth.dep === 2) && text(auth.ch) && (auth.prf === undefined || auth.prf === true);
    case "gateway_ending": {
      const ending = record(c.end);
      return validGatewayEndingClaims(c) && c.mdl === null && hasOnly("kind") &&
        exactMembers(ending, ["thg", "knd", "trg", "sat"]) &&
        c.cost === 0 && usage.in === 0 && usage.out === 0 && c.cls === "svc";
    }
    case "door_act":
      return validInstanceDoorActClaims(c);
    default:
      return false;
  }
}
// v4 changes WHO acted. Reject contradictory identity evidence even when signed.
export function validGatewayEndingClaims(c) {
  const auth = c.auth;
  const end = c.end;
  return c.sub === "gateway" &&
    !["vjti", "act", "passportId", "visaJti", "agentAccessKeyId", "credentialUseId"].some((key) => key in c) &&
    !!auth && typeof auth === "object" && !Array.isArray(auth) && auth.kind === "gateway_ending" &&
    !["act", "kid", "use", "dlg", "dep", "ch", "prf"].some((key) => key in auth) &&
    !!end && !Array.isArray(end) &&
    typeof end.thg === "string" && end.thg.length > 0 &&
    typeof end.knd === "string" && end.knd.length > 0 &&
    ["kill_switch", "session", "service", "mission_end", "budget_pause"].includes(end.trg) &&
    Number.isSafeInteger(end.sat) && end.sat >= 0;
}

export function validReceiptClaims(c) {
  if (c.ver === PQ_RECEIPT_VER) return validPqReceiptClaims(c);
  if (c.ver === 4 ? !validGatewayEndingClaims(c) : c.auth?.kind === "gateway_ending") return false;
  return c.ver === DOOR_ACT_RECEIPT_VERSION ? validDoorActClaims(c) : c.auth?.kind !== "door_act";
}
