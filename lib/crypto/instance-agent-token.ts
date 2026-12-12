import { AGENT_TOKEN_VERSION } from "@/cli/artifact-policy.mjs";
import { validPqAgentTokenIdentity } from "@/cli/pq-artifact-verification.mjs";
import { AGENT_TOKEN_TYP, AGENT_TOKEN_VER, PQ_AGENT_TOKEN_VER } from "./jws";
import { verifyInstanceArtifact, type InstanceArtifactTrust } from "./registry/instance-artifacts";
import type { AgentTokenClaims } from "@/sdk/verify";

export const INSTANCE_AGENT_TOKEN_MAX_LENGTH = 65_536;

export function verifyInstanceAgentToken(
  token: string,
  trust: InstanceArtifactTrust,
  issuer: string,
  audience: string,
  maxAge: number,
): AgentTokenClaims | null {
  if (token.length > INSTANCE_AGENT_TOKEN_MAX_LENGTH) return null;
  const verified = verifyInstanceArtifact(token, trust, {
    typ: AGENT_TOKEN_TYP, version: "ver", legacy: [AGENT_TOKEN_VER], pq: PQ_AGENT_TOKEN_VER, expectedIssuer: issuer, wire: AGENT_TOKEN_VERSION,
  });
  if (!verified) return null;
  const c = verified.claims as unknown as AgentTokenClaims;
  const now = Math.floor(Date.now() / 1000);
  if (c.aud !== audience || !Number.isSafeInteger(c.iat) || c.iat > now ||
      !Number.isSafeInteger(c.exp) || c.exp <= now || now - c.iat > maxAge ||
      (c.nbf !== undefined && (typeof c.nbf !== "number" || !Number.isSafeInteger(c.nbf) || c.nbf > now)) ||
      typeof c.sub !== "string" || !c.sub || typeof c.agid !== "string" || !c.agid ||
      typeof c.jti !== "string" || !c.jti ||
      (c.ver === PQ_AGENT_TOKEN_VER ? !validPqAgentTokenIdentity(c, verified.header.alg) : c.pid != null)) return null;
  if (c.own != null && (typeof c.own !== "object" || Array.isArray(c.own) ||
      !["self_attested", "domain", "github", "idv"].includes(c.own.kind) ||
      typeof c.own.sub !== "string" || !c.own.sub ||
      !["unverified", "domain", "github", "idv"].includes(c.own.tier) ||
      (c.own.vat !== null && typeof c.own.vat !== "string"))) return null;
  if (c.mnd !== undefined && (!c.mnd || typeof c.mnd !== "object" ||
      Object.keys(c.mnd).sort().join(",") !== "hash,id" || typeof c.mnd.id !== "string" ||
      !/^[a-f0-9-]{36}$/.test(c.mnd.id) || typeof c.mnd.hash !== "string" || !/^[a-f0-9]{64}$/.test(c.mnd.hash))) return null;
  return c;
}
