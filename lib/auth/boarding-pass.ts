import { decodeAgentWireBase64 } from "@/cli/ed25519-verification.mjs";
import { acceptSignature } from "@/lib/crypto/registry";
import { ALGS, ROOT_ALG, parsePassportId, INSTANCE_ALG as PASS_ALG, decodeCanonical, passIdFor, verifySignature } from "@/cli/pq-core.mjs";
import type { serviceClient } from "@/lib/supabase";

type PassRefusal = { ok: false; code: "pass_unknown" | "pass_expired" | "pass_revoked" | "bad_signature" | "authentication_unavailable" | "root_login_disabled" | "lattice_signatures_refused" };

/** Read a live, registered pass through the owner of the presented passport. */
export async function readActiveBoardingPass(
  db: ReturnType<typeof serviceClient>,
  agent: { id: string; user_id?: unknown },
  passportId: string,
  pid: string,
  includeCertificate = false,
): Promise<{ ok: true; pub: string; nbf: number; exp: number; certificate?: string } | PassRefusal> {
  const unavailable = { ok: false, code: "authentication_unavailable" } as const;
  if (typeof agent.user_id !== "string") return unavailable;
  try {
    const { data, error } = await db.from("agent_passes")
      .select(includeCertificate ? "pub,nbf,exp,certificate,pass_revocations(revoked_at)" : "pub,nbf,exp,pass_revocations(revoked_at)")
      .eq("user_id", agent.user_id).eq("agent_id", agent.id)
      .eq("passport_pubkey", passportId).eq("pid", pid).maybeSingle();
    if (error) return unavailable;
    if (!data) return { ok: false, code: "pass_unknown" };
    const pass = data as unknown as {
      pub: string; nbf: string; exp: string; certificate?: string; pass_revocations?: unknown;
    };
    const revocations = pass.pass_revocations;
    if (revocations === undefined) return unavailable;
    if (Array.isArray(revocations) ? revocations.length > 0 : revocations !== null) {
      return { ok: false, code: "pass_revoked" };
    }
    const now = Date.now();
    const exp = Date.parse(pass.exp);
    const nbf = Date.parse(pass.nbf);
    const publicKey = decodeCanonical(pass.pub, ALGS[PASS_ALG].publicKeyBytes);
    if (!publicKey || !Number.isFinite(exp) || !Number.isFinite(nbf) ||
        passIdFor({ kty: "AKP", alg: PASS_ALG, pub: pass.pub }) !== pid) return unavailable;
    if (nbf > now || exp <= now) return { ok: false, code: "pass_expired" };
    const certificate = "certificate" in pass ? pass.certificate : undefined;
    if (includeCertificate && typeof certificate !== "string") return unavailable;
    return { ok: true, pub: pass.pub, nbf: nbf / 1000, exp: Math.floor(exp / 1000), certificate };
  } catch {
    return unavailable;
  }
}

export async function authenticatePass(
  db: ReturnType<typeof serviceClient>,
  agent: { id: string; user_id?: unknown },
  passportId: string,
  pid: string | null,
  payloadBytes: Uint8Array,
  encodedSignature: string,
  artifact: "passport_login" | "delegated_login" = "passport_login",
): Promise<{ ok: true; pub: string | null; exp: number } | PassRefusal> {
  const alg = pid === null ? ROOT_ALG : PASS_ALG;
  const refusal = acceptSignature({ artifact, alg });
  if (refusal) return { ok: false, code: refusal === "root_login_disabled" || refusal === "lattice_signatures_refused" ? refusal : "bad_signature" };
  const pass = pid === null ? null : await readActiveBoardingPass(db, agent, passportId, pid);
  if (pass && !pass.ok) return pass;
  const key = pass
    ? { alg: PASS_ALG, publicKey: decodeCanonical(pass.pub, ALGS[PASS_ALG].publicKeyBytes)! }
    : parsePassportId(passportId);
  const signature = decodeAgentWireBase64(encodedSignature, ALGS[alg].signatureBytes);
  if (key?.alg !== alg || !signature || !verifySignature(alg, key, payloadBytes, signature)) {
    return { ok: false, code: "bad_signature" };
  }
  return pass ?? { ok: true, pub: null, exp: Number.MAX_SAFE_INTEGER };
}
