import "server-only";
import { createPassManager, passCacheKey, type ActiveBoardingPass } from "@/cli/pass-manager.mjs";
import type { PassStore } from "@/cli/pq-visa-client.mjs";
import { open, seal, sealContext } from "@/lib/crypto/aesgcm";
import { redis } from "@/lib/state/redis";

const PASS_CACHE_TTL = 24 * 3600;
const LOCK_SECONDS = 15;
const LOCK_WAIT_MS = 6000;
const MAX_IN_MEMORY = 128;
const RELEASE = "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0";
const SAVE = "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('SET',KEYS[2],ARGV[2],'EX',ARGV[3]) end return 0";
const storedKey = (key: string) => `demo-pass:v1:${key}`;
const lockKey = (key: string) => `demo-pass-lock:v1:${key}`;

function encryptedStore(rootBinding: string, now: () => number, cacheUntil?: number): PassStore {
  // One store per in-process manager. The manager coalesces concurrent renewal.
  let ticket: string | null = null;
  let offline = false;
  return {
    async load(key) {
      if (offline) return null;
      const name = storedKey(key);
      const envelope = await redis().get<string>(name);
      if (!envelope) return null;
      const value = await open(envelope, sealContext.demoPass(name, rootBinding));
      return value ? JSON.parse(value) : null;
    },
    async save(key, entry) {
      if (!ticket) return;
      const name = storedKey(key);
      const envelope = await seal(JSON.stringify(entry), sealContext.demoPass(name, rootBinding));
      const ttl = cacheUntil === undefined ? PASS_CACHE_TTL : Math.min(PASS_CACHE_TTL, Math.ceil((cacheUntil - now()) / 1000));
      if (ttl > 0) await redis().eval(SAVE, [lockKey(key), name], [ticket, envelope, ttl]);
    },
    async withRenewalLock(key, renew, reuse) {
      const owner = crypto.randomUUID();
      const lock = lockKey(key);
      const until = performance.now() + LOCK_WAIT_MS;
      do {
        let acquired: string | null;
        try {
          acquired = await redis({ once: true }).set(lock, owner, { nx: true, ex: LOCK_SECONDS });
        } catch {
          // Keep this instance running during an outage without writing a pass
          // to Redis after an uncertain lease acquisition.
          offline = true;
          try { return await renew(); }
          finally { offline = false; }
        }
        if (acquired === "OK") {
          ticket = owner;
          try {
            // Validate cache encryption before spending a registration on a miss.
            await seal("", sealContext.demoPass(storedKey(key), rootBinding));
            return await renew();
          } finally {
            ticket = null;
            await Promise.resolve().then(() => redis().eval(RELEASE, [lock], [owner])).catch(() => undefined);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 175));
        const shared = await reuse();
        if (shared) return shared;
      } while (performance.now() < until);
      throw new Error("Demo boarding pass renewal is busy.");
    },
  };
}

type DemoPassOptions = { origin: string; passportId: string; passportSecret: string; fetch: typeof fetch; cacheUntil?: number };

export function createDemoPassPool(now = Date.now) {
  const managers = new Map<string, { secret: string; manager: ReturnType<typeof createPassManager> }>();
  return function withDemoPass<T>(options: DemoPassOptions, use: (pass: ActiveBoardingPass) => T | Promise<T>): Promise<T> {
    const { origin, passportId, fetch } = options;
    const passportSecret = options.passportSecret.replace(/^pc_slh1_/, "");
    const id = `${origin}\0${passportId}`;
    let entry = managers.get(id);
    managers.delete(id);
    if (!entry || entry.secret !== passportSecret) {
      // Bind the envelope to the configured root without deriving its SLH
      // public key on cold reads. The binding is authenticated data only.
      const rootBinding = passCacheKey(origin, passportSecret);
      entry = {
        secret: passportSecret,
        manager: createPassManager({
          origin, passportId, passportSecret, now, store: encryptedStore(rootBinding, now, options.cacheUntil),
          deferRootValidation: true,
          fetch: async () => { throw new Error("Demo boarding pass registration requires an in-process transport."); },
        }),
      };
    }
    managers.set(id, entry);
    if (managers.size > MAX_IN_MEMORY) managers.delete(managers.keys().next().value!);
    return entry.manager.withPass(use, true, fetch);
  };
}

export const withDemoPass = createDemoPassPool();
