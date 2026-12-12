import { afterEach, expect, it, vi } from "vitest";
import { fakeGateway, pqPassport } from "./support/pq-fake-gateway.mjs";
import { open, sealContext } from "@/lib/crypto/aesgcm";
import { passCacheKey } from "@/cli/pass-manager.mjs";

vi.mock("server-only", () => ({}));
const redisMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/state/redis", () => ({ redis: redisMock }));

const origin = "https://demo.example";
const identity = pqPassport();
const values = new Map<string, string>();
const cacheKey = `demo-pass:v1:${passCacheKey(origin, identity.passportId)}`;
const redis = {
  async get(key: string) { return values.get(key) ?? null; },
  async set(key: string, value: string, options: { nx?: boolean }) {
    if (options.nx && values.has(key)) return null;
    values.set(key, value);
    return "OK";
  },
  async eval(_script: string, [key, dest]: string[], [ticket, envelope]: string[]) {
    if (key && ticket && values.get(key) === ticket) {
      if (dest && envelope) values.set(dest, envelope);
      else values.delete(key);
      return 1;
    }
    return 0;
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
  values.clear();
});

it("serializes cold and renewal registrations and encrypts the seed shared by ten instances", async () => {
  const { createDemoPassPool } = await import("@/lib/demo/shared-pass");
  vi.stubEnv("CACHE_ENC_KEY", Buffer.alloc(32, 52).toString("base64"));
  redisMock.mockReturnValue(redis);
  const gateway = fakeGateway({ passportId: identity.passportId, liveClock: false });
  const simulate = () => Promise.all(Array.from({ length: 10 }, () =>
    createDemoPassPool(() => gateway.now)({ origin, ...identity, fetch: gateway.transport }, (pass) => pass.pid)));
  const cold = await simulate();
  expect(new Set(cold).size).toBe(1);
  expect(gateway.registrations).toHaveLength(1);
  const stored = values.get(cacheKey);
  expect(stored).toMatch(/^[\w-]+\.[\w-]+$/);
  const plain = JSON.parse((await open(stored!, sealContext.demoPass(cacheKey, passCacheKey(origin, identity.passportSecret))))!);
  expect(stored).not.toContain(plain.seed);
  expect(stored).not.toContain(plain.certificate);
  expect(plain.seed).toHaveLength(43);

  gateway.now += 19 * 3600 * 1000;
  const renewed = await simulate();
  expect(new Set(renewed).size).toBe(1);
  expect(renewed[0]).not.toBe(cold[0]);
  expect(gateway.registrations).toHaveLength(2);
  const options = { origin, ...identity, fetch: gateway.transport };
  const labelled = { ...options, passportSecret: `pc_slh1_${options.passportSecret}` };
  await expect(createDemoPassPool(() => gateway.now)(labelled, (pass) => pass.pid)).resolves.toBe(renewed[0]);
  const wrong = { ...options, passportSecret: "A".repeat(64) };
  await expect(createDemoPassPool(() => gateway.now)(wrong, (pass) => pass.pid)).rejects.toThrow("does not match");
  expect(gateway.registrations).toHaveLength(2);

}, 30_000);

it("uses the process cache for repeated actions when Redis is unavailable", async () => {
  const { createDemoPassPool } = await import("@/lib/demo/shared-pass");
  redisMock.mockImplementation(() => { throw new Error("Redis unavailable"); });
  const gateway = fakeGateway({ passportId: identity.passportId });
  const pool = createDemoPassPool();
  const options = { origin, ...identity, fetch: gateway.transport };
  const first = await pool(options, (pass) => pass.pid);
  expect(await pool(options, (pass) => pass.pid)).toBe(first);
  expect(gateway.registrations).toHaveLength(1);
});
