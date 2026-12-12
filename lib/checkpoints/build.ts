import { createHash, randomUUID } from "node:crypto";
import { signCheckpoint } from "@/lib/crypto/checkpoint-signer";
import { instanceIssuer } from "@/lib/crypto/instanceKey";
import { bytesToBase64url, utf8ToBytes } from "@/lib/encoding";
import { merkleRoot } from "@/lib/merkle";
import { rateLimit } from "@/lib/ratelimit";
import { redis } from "@/lib/state/redis";
import { serviceClient } from "@/lib/supabase";

const HOUR_MS = 3600_000;
const MARKER_TTL = 7200;
const CLAIM_KEY = "checkpoint:build";
const BACKOFF_KEY = "checkpoint:backoff";
const BACKOFF_SECONDS = 120;

// Cache hits and in-flight retries use one Redis read. Feed admissions share
// that call. The build trigger admits only callers that might claim work.
const CLAIM_LUA = `
local function admit(limit, ttl)
  local count = redis.call('INCR', KEYS[5])
  if count == 1 then redis.call('EXPIRE', KEYS[5], ttl) end
  return count <= limit
end
-- Every feed request consumes an admission, including an idle or busy read.
if ARGV[2] and not admit(tonumber(ARGV[2]), tonumber(ARGV[3])) then return 'limited' end
local state = redis.call('MGET', KEYS[1], KEYS[2], KEYS[3], KEYS[4])
if state[1] or state[2] then return 'done' end
if state[3] then return 'busy' end
if state[4] then return 'backoff' end
if #KEYS == 5 and not ARGV[2] and not admit(5, 60) then return 'limited' end
if redis.call('SET', KEYS[3], ARGV[1], 'NX', 'EX', 120) then return 'claimed' end
return 'busy'
`;

// A failed build records the cooldown before making its lease available.
const RELEASE_LUA = `
if ARGV[2] then
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])
end
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

type Prepared = {
  seq: number;
  prev_jws: string | null;
  rows: { source: string; row_id: string; leaf_hash: string }[];
};

export type CheckpointBuildResult = {
  sealed: number | null;
  status: 200 | 429 | 503;
};

export type CheckpointReadAdmission = { key: string; limit: number; windowSeconds: number };
type ReadAdmissionResult = { success: boolean; unreadable?: boolean };

/** Seal the latest completed UTC hour. Pass an IP for the public trigger. */
export async function buildCheckpoint(ip?: string): Promise<CheckpointBuildResult> {
  const { sealed, status } = await runCheckpointBuild(ip);
  return { sealed, status };
}

async function runCheckpointBuild(ip?: string, read?: CheckpointReadAdmission):
  Promise<CheckpointBuildResult & { admitted?: true }> {
  if (!process.env.CHECKPOINT_SIGNING_KEY) return { sealed: null, status: 503 };

  const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const until = new Date(hour).toISOString();
  const emptyKey = `checkpoint:empty:${until}`;
  const doneKey = `checkpoint:sealed:${until}`;
  const token = randomUUID();
  const idle = { sealed: null, status: 200, admitted: true } as const;
  const unavailable = { sealed: null, status: 503 } as const;
  const buildUnavailable = { ...unavailable, admitted: true } as const;
  const keys = [emptyKey, doneKey, CLAIM_KEY, BACKOFF_KEY];
  const args: string[] = [token];
  if (read) {
    keys.push(`ratelimit:${read.key}`);
    args.push(String(read.limit), String(read.windowSeconds));
  } else if (ip !== undefined) {
    keys.push(`ratelimit:checkpoint-build:${ip}`);
  }

  let client: ReturnType<typeof redis>;
  try {
    client = redis({ once: true });
    const admission = await client.eval(CLAIM_LUA, keys, args);
    if (admission === "done" || admission === "busy") return idle;
    if (admission === "backoff") return buildUnavailable;
    if (admission === "limited") return { sealed: null, status: 429 };
    if (admission !== "claimed") return unavailable;
  } catch {
    return unavailable;
  }

  let failed = false;
  try {
    const db = serviceClient();
    const prepared = await db.rpc("checkpoint_prepare", { p_hour: until });
    if (prepared.error) throw prepared.error;
    const batch = prepared.data as Prepared | null;
    if (batch === null || batch.rows.length === 0) {
      await client.set(batch === null ? doneKey : emptyKey, 1, { ex: MARKER_TTL }).catch(() => undefined);
      return idle;
    }

    const { seq, prev_jws, rows } = batch;
    const root = merkleRoot(rows.map(({ leaf_hash }) => {
      if (!/^[0-9a-f]{64}$/.test(leaf_hash)) throw new Error("Invalid checkpoint leaf hash");
      return Buffer.from(leaf_hash, "hex");
    }))!;
    const iss = instanceIssuer();
    if (!iss || !Number.isSafeInteger(seq)) throw new Error("Invalid checkpoint issuer or sequence");
    const builtAt = Math.max(Math.floor(Date.now() / 1000), hour / 1000);
    const jws = await signCheckpoint({
      v: 1, iss, seq,
      prev: prev_jws === null ? null : createHash("sha256").update(utf8ToBytes(prev_jws)).digest("base64url"),
      tree_size: rows.length, root: bytesToBase64url(root),
      covered_until: hour / 1000, built_at: builtAt,
    });
    const committed = await db.rpc("checkpoint_commit", {
      p_seq: seq, p_covered_until: until, p_jws: jws,
      p_root: Buffer.from(root).toString("hex"),
      p_built_at: new Date(builtAt * 1000).toISOString(), p_rows: rows,
    });
    if (committed.error) throw committed.error;
    if (committed.data === false) return idle; // A competing snapshot moved the chain head.
    if (committed.data !== true) throw new Error("Invalid checkpoint commit result");
    await client.set(doneKey, 1, { ex: MARKER_TTL }).catch(() => undefined);
    return { sealed: seq, status: 200, admitted: true };
  } catch {
    failed = true;
    return buildUnavailable;
  } finally {
    // An expired builder must never delete a newer worker's lease.
    const releaseArgs = failed ? [token, String(BACKOFF_SECONDS)] : [token];
    await client.eval(RELEASE_LUA, [CLAIM_KEY, BACKOFF_KEY], releaseArgs).catch(() => undefined);
  }
}

/** Self-host feed hook. The hour marker and per-IP admission share one Redis call. */
export function sealPendingHourIfDue(): Promise<number | null>;
export function sealPendingHourIfDue(read: CheckpointReadAdmission): Promise<ReadAdmissionResult>;
export async function sealPendingHourIfDue(read?: CheckpointReadAdmission): Promise<number | null | ReadAdmissionResult> {
  if (read && !process.env.CHECKPOINT_SIGNING_KEY) {
    // An instance with no signer can still publish existing sealed checkpoints.
    return rateLimit(read.key, read.limit, read.windowSeconds, { failClosed: true });
  }
  const result = await runCheckpointBuild(undefined, read);
  if (!read) return result.sealed;
  // A failed build can still serve existing checkpoints after admission succeeds.
  if (result.admitted) return { success: true };
  return { success: false, unreadable: result.status === 503 };
}
