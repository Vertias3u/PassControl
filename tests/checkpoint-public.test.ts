import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rate: vi.fn(), rpc: vi.fn(), seal: vi.fn() }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: mocks.rate }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ rpc: mocks.rpc }) }));
vi.mock("@/lib/checkpoints/build", () => ({ sealPendingHourIfDue: mocks.seal }));

const route = {
  feed: () => import("@/app/api/public/v1/checkpoints/route"),
  one: () => import("@/app/api/public/v1/checkpoints/[seq]/route"),
  proof: () => import("@/app/api/public/v1/receipts/[id]/inclusion/route"),
};
const request = (suffix = "") => new Request("https://checkpoints.example/api/public/v1/checkpoints" + suffix);
const immutable = "public, max-age=31536000, immutable";
const receiptId = "01234567-89ab-4cde-8fed-0123456789ab";

describe("checkpoint publication", () => {
  beforeEach(() => {
    vi.stubEnv("CHECKPOINT_SCHEDULER_ENABLED", "");
    vi.resetAllMocks();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("limits every route before reads, and fails closed on limiter failure", async () => {
    const [{ GET: feed }, { GET: one }, { GET: proof }] = await Promise.all([route.feed(), route.one(), route.proof()]);
    for (const [result, status] of [[{ success: false }, 429], [{ success: false, unreadable: true }, 503]] as const) {
      mocks.rate.mockResolvedValue(result);
      mocks.seal.mockResolvedValue(result);
      for (const response of await Promise.all([
        feed(request()), one(request(), { params: Promise.resolve({ seq: "0" }) }),
        proof(request(), { params: Promise.resolve({ id: receiptId }) }),
      ])) {
        expect(response.status).toBe(status);
        expect(response.headers.get("cache-control")).toBe("no-store");
        if (status === 429) expect(response.headers.get("retry-after")).toBe("60");
      }
    }
    expect(mocks.rate).toHaveBeenLastCalledWith(expect.any(String), 60, 60, { failClosed: true });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.seal).toHaveBeenCalledTimes(2);
  });

  it("combines a lazy feed read's limiter and idle seal check", async () => {
    const { GET } = await route.feed();
    mocks.rate.mockClear();
    mocks.rpc.mockClear();
    mocks.seal.mockResolvedValueOnce({ success: false });
    expect((await GET(request())).status).toBe(429);
    expect(mocks.rate).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.seal).toHaveBeenLastCalledWith({
      key: expect.stringMatching(/^checkpoint-read:/), limit: 60, windowSeconds: 60,
    });
  });

  it("uses the same rate bucket without sealing when a scheduler is configured", async () => {
    vi.stubEnv("CHECKPOINT_SCHEDULER_ENABLED", "true");
    mocks.rate.mockResolvedValue({ success: true });
    mocks.rpc.mockResolvedValue({ data: [] });
    const { GET } = await route.feed();
    const tail = await GET(request());
    expect(tail.headers.get("cache-control")).toBe("no-store");
    expect(await tail.json()).toEqual({ checkpoints: [], next_after: null });
    expect(mocks.seal).not.toHaveBeenCalled();
    expect(mocks.rate).toHaveBeenCalledWith(expect.stringMatching(/^checkpoint-read:/), 60, 60, { failClosed: true });
    expect(mocks.rpc).toHaveBeenCalledWith("checkpoint_public_page", { p_after: -1 });
  });

  it("rejects malformed, repeated and out-of-range inputs", async () => {
    mocks.rate.mockResolvedValue({ success: true });
    const [{ GET: feed }, { GET: one }, { GET: proof }] = await Promise.all([route.feed(), route.one(), route.proof()]);
    for (const value of ["", "-1", "1.2", "1e2", "01", " 1", "9007199254740992", "0\n"]) {
      expect((await feed(request("?after=" + encodeURIComponent(value)))).status).toBe(400);
      expect((await one(request(), { params: Promise.resolve({ seq: value }) })).status).toBe(400);
    }
    expect((await feed(request("?after=1&after=2"))).status).toBe(400);
    for (const id of ["receipt", receiptId.toUpperCase(), receiptId + "\n", receiptId.replace("-4", "-5")]) {
      expect((await proof(request(), { params: Promise.resolve({ id }) })).status).toBe(400);
    }
  });

  it("paginates and projects feed and detail results, and calls the lazy seal before reading", async () => {
    mocks.rate.mockResolvedValue({ success: true });
    mocks.seal.mockResolvedValue({ success: true });
    const [{ GET: feed }, { GET: one }] = await Promise.all([route.feed(), route.one()]);
    mocks.rpc.mockResolvedValueOnce({ data: Array.from({ length: 101 }, (_, i) => ({ seq: i + 1, jws: "sealed", private: "tenant" })) });
    const result = await feed(request("?after=0"));
    expect(mocks.seal.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.rpc.mock.invocationCallOrder.at(-1)!);
    expect(result.headers.get("cache-control")).toBe(immutable);
    expect(await result.json()).toEqual({ checkpoints: Array.from({ length: 100 }, (_, i) => ({ seq: i + 1, jws: "sealed" })), next_after: 100 });
    mocks.rpc.mockResolvedValueOnce({ data: { seq: 0, jws: "sealed", private: "tenant" } });
    const detail = await one(request(), { params: Promise.resolve({ seq: "0" }) });
    expect(detail.headers.get("cache-control")).toBe(immutable);
    expect(await detail.json()).toEqual({ seq: 0, jws: "sealed" });
  });

  it("returns only proof fields and makes a missing proof uniformly pending", async () => {
    mocks.rate.mockResolvedValue({ success: true });
    const { GET } = await route.proof();
    const params = Promise.resolve({ id: receiptId });
    const expected = { seq: 0, leaf_index: 1, tree_size: 2, proof: ["ab".repeat(32)] };
    mocks.rpc.mockResolvedValueOnce({ data: { ...expected, row_id: "private" } });
    const sealed = await GET(request(), { params });
    expect(sealed.headers.get("cache-control")).toBe(immutable);
    expect(await sealed.json()).toEqual(expected);
    mocks.rpc.mockResolvedValueOnce({ data: null });
    const pending = await GET(request(), { params });
    expect(pending.status).toBe(404);
    expect(pending.headers.get("cache-control")).toBe("no-store");
    expect(await pending.json()).toEqual({ error: { code: "pending" } });
  });
});
