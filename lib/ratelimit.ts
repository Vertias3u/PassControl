// Fixed-window rate limiter on the existing Upstash REST client. Edge-native and
// dependency-free. One Lua script increments and ensures a TTL in the same Redis
// operation so a lost EXPIRE cannot wedge a key forever. Chosen over
// @upstash/ratelimit for simplicity + testability — upgrade to its sliding window
// later if burst-at-the-window-boundary becomes a measured concern.
import { redis } from "./state/redis";
import { logFailOpen } from "./observability";

export interface RateLimitResult {
  success: boolean;
  remaining: number;
  firstRejection?: boolean;
}

const RATE_LIMIT_LUA = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return count
`;

/**
 * Allow at most `limit` calls per `windowSeconds` for `key`. Fails OPEN on a
 * Redis error — availability over strictness for an auth endpoint that already
 * has signature verification + nonce replay protection behind it.
 */
export async function rateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
  opts?: { failClosed?: boolean }
): Promise<RateLimitResult & { unreadable?: boolean }> {
  // `failClosed`: public, unauthenticated lookups whose only throttle is this limiter
  // (owner decision 2026-11-25, Codex b5 #2). An unreadable Redis refuses them as
  // `unreadable` so the outage is not moved onto the database.
  if (opts?.failClosed) return rateLimitFailClosed(key, limit, windowSeconds);
  const k = `ratelimit:${key}`;
  try {
    const count = Number(await redis().eval(RATE_LIMIT_LUA, [k], [String(windowSeconds)]));
    return { success: count <= limit, remaining: Math.max(0, limit - count) };
  } catch {
    logFailOpen("ratelimit");
    return { success: true, remaining: limit };
  }
}

/**
 * The unauthenticated Direct Agent Key edge is different from the challenge
 * endpoint above: every admitted random key causes an indexed Supabase lookup.
 * If Redis is unreadable, admitting the request defeats the limiter's only job
 * and lets an attacker move the outage to the shared database. Fail closed.
 */
export async function rateLimitFailClosed(
  key: string,
  limit: number,
  windowSeconds: number
): Promise<RateLimitResult & { unreadable?: boolean }> {
  const k = `ratelimit:${key}`;
  try {
    const count = await redis().eval(RATE_LIMIT_LUA, [k], [String(windowSeconds)]);
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
      return { success: false, remaining: 0, unreadable: true };
    }
    if (count === limit + 1) return { success: false, remaining: 0, firstRejection: true };
    return { success: count <= limit, remaining: Math.max(0, limit - count) };
  } catch {
    return { success: false, remaining: 0, unreadable: true };
  }
}

/**
 * Project whether the next call would pass this fixed window without consuming
 * it. Decision traces use this for an agent's hourly policy counter; the trace
 * endpoint has its own independently mutating limiter.
 */
export async function peekRateLimit(
  key: string,
  limit: number
): Promise<RateLimitResult & { unreadable?: boolean }> {
  try {
    const count = Number((await redis().get<number>(`ratelimit:${key}`)) ?? 0);
    const next = Math.max(0, count) + 1;
    return {
      success: next <= limit,
      remaining: Math.max(0, limit - next),
    };
  } catch {
    logFailOpen("ratelimit");
    return { success: false, remaining: limit, unreadable: true };
  }
}
