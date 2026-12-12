import type { GatewayPrincipal } from "@/lib/gateway/authenticate";
import type { Redis } from "@upstash/redis";
import type { SupabaseClient } from "@supabase/supabase-js";
import { serviceClient } from "@/lib/supabase";
import { killGenerationKey } from "./kill-keys";
import { redis } from "./redis";
import { logFailOpen } from "@/lib/observability";

export interface PassReference {
  passportId: string;
  pid: string;
}

/** Bind the acting pass and each signing pass to its own root for the kill MGET. */
export function passKillOptions(principal: GatewayPrincipal) {
  if (principal.kind !== "passport" || !principal.pid) return {};
  const [delegatorPass, ...otherDelegatorPasses] = principal.delegation?.links
    .flatMap(link => link.pid ? [{ passportId: link.sub, pid: link.pid }] : []) ?? [];
  return {
    pass: { passportId: principal.delegation?.actor ?? principal.passportId, pid: principal.pid },
    ...(delegatorPass ? { delegatorPass, delegationRoot: principal.passportId } : {}),
    ...(otherDelegatorPasses.length ? { otherDelegatorPasses } : {}),
  };
}

interface PassRevocation {
  passport_pubkey: string;
  pid: string;
  pass_exp: string;
}

// Separate from the marker introduced for legacy stops, which may predate PQ.
export const passRevocationsLoadedKey = (userId: string) => `killswitch:passes-loaded:${userId}`;
export const passRevocationKey = ({ passportId, pid }: PassReference) => `passrev:${passportId}:${pid}`;
/** The PID is globally unique and identifies only a public verification key. */
export const passPublicKeyCacheKey = (pid: string) => `pass:${pid}`;
export const passReference = (row: PassRevocation): PassReference => ({ passportId: row.passport_pubkey, pid: row.pid });

const REVOCATION_PADDING_S = 900;

export function passRevocationTtl(passExp: string, now = Date.now()): number {
  const expiry = Date.parse(passExp);
  if (!Number.isFinite(expiry)) throw new Error("invalid_pass_expiry");
  return Math.ceil((expiry - now) / 1000) + REVOCATION_PADDING_S;
}

export async function loadActivePassRevocations(
  userId: string,
  db: SupabaseClient = serviceClient(),
  agentId?: string,
): Promise<PassRevocation[]> {
  const rows: PassRevocation[] = [];
  const cutoff = new Date(Date.now() - REVOCATION_PADDING_S * 1000).toISOString();
  let after: string | undefined;
  for (;;) {
    let query = db.from("pass_revocations").select("passport_pubkey,pid,pass_exp")
      .eq("user_id", userId).gt("pass_exp", cutoff);
    if (agentId !== undefined) query = query.eq("agent_id", agentId);
    if (after !== undefined) query = query.gt("pid", after);
    const { data, error } = await query.order("pid", { ascending: true }).limit(200);
    if (error || !Array.isArray(data)) throw new Error("pass_revocation_read_failed");
    if (data.length === 0) return rows;
    const last = data[data.length - 1]?.pid;
    if (typeof last !== "string" || last === after) throw new Error("pass_revocation_cursor_stalled");
    rows.push(...data);
    after = last;
  }
}

/**
 * A delegating tenant's Redis rebuild cannot establish what happened to a pass
 * owned by another tenant. The directory RPC looks up this exact public pair
 * and includes revoked passes from deleted accounts.
 */
export async function readDelegatedPassRevocation({ passportId, pid }: PassReference): Promise<boolean> {
  const { data, error } = await serviceClient().rpc("public_pass_certificate", { p_passport: passportId, p_pid: pid });
  if (error) throw new Error("pass_revocation_read_failed");
  if (data === null) return true;
  if (data?.revoked_at === null) return false;
  if (typeof data?.revoked_at !== "string" || !Number.isFinite(Date.parse(data.revoked_at))) {
    throw new Error("pass_revocation_read_failed");
  }
  return true;
}

async function mirrorPassRevocation(row: PassRevocation, r?: Redis): Promise<boolean> {
  const ttl = passRevocationTtl(row.pass_exp);
  if (ttl <= 0) return true;
  return await (r ?? redis()).set(passRevocationKey(passReference(row)), "1", { ex: ttl }) === "OK";
}

async function requestMirrorRebuild(userId: string, r?: Redis): Promise<void> {
  try {
    const client = r ?? redis();
    // Reject write-back from any reload that took its snapshot before invalidation.
    await client.incr(killGenerationKey(userId));
    await client.del(passRevocationsLoadedKey(userId));
  } catch {
    // A total Redis outage also prevents invalidation. An owner retry can
    // repair the mirror once Redis is reachable.
  }
}

/** Mirror the durable outcomes of an agent transition, scoped to its owner. */
export async function mirrorAgentPassRevocations(db: SupabaseClient, userId: string, agentId: string, r?: Redis): Promise<void> {
  try {
    const rows = await loadActivePassRevocations(userId, db, agentId);
    for (const row of rows) {
      if (!await mirrorPassRevocation(row, r)) throw new Error("pass_revocation_mirror_failed");
    }
  } catch {
    // The trigger already committed. Keep that outcome and make the failed
    // projection visible to operators.
    logFailOpen("pass_revocation_mirror");
    await requestMirrorRebuild(userId, r);
  }
}

export type RevokePassResult =
  | { ok: false; status: 404 | 503; code: string }
  | { ok: true; created: boolean; revokedAt: string; immediate: boolean };

/** Only the supplied tenant's pass can be revoked. A retry repairs its mirror. */
export async function revokePass(db: SupabaseClient, userId: string, agentId: string, pid: string): Promise<RevokePassResult> {
  const unavailable = { ok: false, status: 503, code: "pass_revocation_unavailable" } as const;
  const pass = await db.from("agent_passes").select("pid,passport_pubkey,exp")
    .eq("user_id", userId).eq("agent_id", agentId).eq("pid", pid).maybeSingle();
  if (pass.error) return unavailable;
  if (!pass.data) return { ok: false, status: 404, code: "not_found" };

  const row = {
    user_id: userId, agent_id: agentId, pid, passport_pubkey: pass.data.passport_pubkey,
    pass_exp: pass.data.exp, reason: "owner",
  };
  const write = await db.from("pass_revocations").insert(row).select("revoked_at").single();
  const created = !write.error;
  let revokedAt = write.data?.revoked_at;
  if (write.error?.code === "23505") {
    const existing = await db.from("pass_revocations").select("revoked_at")
      .eq("user_id", userId).eq("agent_id", agentId).eq("pid", pid).maybeSingle();
    if (existing.error) return unavailable;
    revokedAt = existing.data?.revoked_at;
  }
  if (typeof revokedAt !== "string" || !Number.isFinite(Date.parse(revokedAt))) return unavailable;

  const immediate = await mirrorPassRevocation(row).catch(() => false);
  if (!immediate) {
    logFailOpen("pass_revocation_mirror");
    await requestMirrorRebuild(userId);
  }
  return { ok: true, created, revokedAt: new Date(revokedAt).toISOString(), immediate };
}
