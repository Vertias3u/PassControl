import { beforeEach, describe, expect, it, vi } from "vitest";

const { fromEnv } = vi.hoisted(() => ({ fromEnv: vi.fn((opts: unknown) => ({ opts })) }));
vi.mock("@upstash/redis", () => ({ Redis: { fromEnv } }));

beforeEach(() => { vi.resetModules(); fromEnv.mockClear(); });

// Owner decision 2026-11-25: a write that is not idempotent (the quota admission) must
// never be replayed by the transport. The shared client keeps its one quick retry.
describe("redis({ once: true })", () => {
  it("is a separate client built with zero retries", async () => {
    const { redis, REDIS_RETRY } = await import("@/lib/state/redis");
    const shared = redis() as unknown as { opts: unknown };
    const once = redis({ once: true }) as unknown as { opts: unknown };
    expect(shared.opts).toEqual({ retry: REDIS_RETRY });
    expect(once.opts).toEqual({ retry: { retries: 0, backoff: expect.any(Function) } });
    expect(once).not.toBe(shared);
    expect(redis({ once: true })).toBe(once);
    expect(redis()).toBe(shared);
  });
});
