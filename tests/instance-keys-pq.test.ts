import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/.well-known/jwks.json/route";
import { loadInstancePqKeys } from "@/lib/crypto/instanceKeysPq";
import { certifyInstanceKey, instanceKeyFromSeed, rootFromSeed } from "@/cli/pq-root.mjs";
import { publicDocumentEtag } from "@/lib/public-api";
import { getSystemHealthSnapshot } from "@/lib/system-health";

const { select, log, webhook } = vi.hoisted(() => ({ select: vi.fn(), log: vi.fn(), webhook: vi.fn(async () => undefined) }));
vi.mock("@/lib/supabase", () => ({
  serviceClient: () => ({ from: (table: string) => {
    expect(table).toBe("instance_keys");
    return { select: () => ({ order: () => ({ abortSignal: select }) }) };
  }, rpc: async () => ({ data: null, error: null }) }),
}));
vi.mock("@/lib/system-health/build-identity", () => ({
  getBuildIdentity: () => ({ version: "0.0.0", commit: null, channel: "development", migrations: { entries: [] } }),
}));
vi.mock("@/lib/seclog", () => ({ logSecurityEvent: log }));
vi.mock("@/lib/alert", () => ({ dispatchSecurityAlert: webhook }));

const issuer = "https://instance.example";
const now = 1_800_000_000;
const lifetime = 400 * 86_400;
const seed = (length: number, byte: number) => Buffer.alloc(length, byte).toString("base64url");
const rootSeed = seed(48, 1);
const root = rootFromSeed(rootSeed);
const opSeed = seed(32, 2);
const checkpointSeed = seed(48, 3);

function certified(use: "instance" | "checkpoint", raw: string, nbf = now - 60, iss = issuer, signer = rootSeed) {
  const { key, thumbprint } = instanceKeyFromSeed(use, raw);
  return {
    kid: thumbprint, alg: key.alg, pub: key.pub, use, nbf, exp: nbf + lifetime,
    certificate: certifyInstanceKey({ issuer: iss, rootSeed: signer, key, use, nbf }),
    retired_at: null as string | null,
  };
}

const rootRow = { kid: root.thumbprint, alg: root.root.alg, pub: root.root.pub, use: "root",
  certificate: null, nbf: 0, exp: 0, retired_at: null };
let op: ReturnType<typeof certified>;
let checkpoint: ReturnType<typeof certified>;
const cases = ["wrong root", "wrong issuer", "kid mismatch", "use mismatch", "key mismatch",
  "expired", "not yet valid", "validity metadata mismatch", "missing certificate"] as const;
let bad: Record<(typeof cases)[number], Partial<Omit<ReturnType<typeof certified>, "certificate">> & { certificate?: string | null }>;
let retired: ReturnType<typeof certified>[];
const rogueRoot = rootFromSeed(seed(48, 5));

beforeAll(() => {
  op = certified("instance", opSeed);
  checkpoint = certified("checkpoint", checkpointSeed);
  const usesCheckpoint = certified("checkpoint", seed(48, 4));
  bad = {
    "wrong root": certified("instance", opSeed, now - 60, issuer, seed(48, 5)),
    "wrong issuer": certified("instance", opSeed, now - 60, "https://other.example"),
    "kid mismatch": { kid: checkpoint.kid + "x" },
    "use mismatch": { ...usesCheckpoint, use: "instance" },
    "key mismatch": { pub: instanceKeyFromSeed("instance", seed(32, 4)).key.pub },
    expired: certified("instance", opSeed, now - lifetime),
    "not yet valid": certified("instance", opSeed, now + 3600),
    "validity metadata mismatch": { exp: now + lifetime },
    "missing certificate": { certificate: null },
  };
  retired = Array.from({ length: 5 }, (_, i) =>
    (["instance", "checkpoint"] as const).map((use) => ({
      ...certified(use, seed(use === "instance" ? 32 : 48, 10 + i), now - lifetime - 60 - i),
      retired_at: new Date((now - 60) * 1000).toISOString(),
    })),
  ).flat();
}, 120_000);

let testTime = now;
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue((testTime += 61) * 1000);
  vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", opSeed);
  vi.stubEnv("CHECKPOINT_SIGNING_KEY", checkpointSeed);
  vi.stubEnv("INSTANCE_ROOT_THUMBPRINT", root.thumbprint);
  vi.stubEnv("PASSCONTROL_ISSUER", issuer);
  vi.stubEnv("INSTANCE_SIGNING_KEY", undefined);
  vi.stubEnv("INSTANCE_SIGNING_KEY_PREV", undefined);
  vi.stubEnv("INSTANCE_SIGNING_KEY_HISTORY", undefined);
  select.mockReset().mockResolvedValue({ data: [rootRow, op, checkpoint], error: null });
  log.mockClear();
  webhook.mockClear();
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function entry(row: ReturnType<typeof certified>) {
  return { kty: "AKP", alg: row.alg, pub: row.pub, kid: row.kid, use: "sig",
    ...(row.use === "checkpoint" ? { pc_use: "checkpoint" } : {}), pc_cert: row.certificate };
}

describe("certified instance keys", () => {
  it("accepts the pinned root and certified keys matching both seeds", async () => {
    const keys = await loadInstancePqKeys();
    expect(keys.entries).toEqual([entry(op), entry(checkpoint), { ...root.root, kid: root.thumbprint, pc_use: "root" }]);
    expect(keys.operational?.kid).toBe(op.kid);
    expect(keys.checkpoint?.kid).toBe(checkpoint.kid);
    expect(keys.health.state).toBe("ready");
  });

  it("loads both certified signing keys for the localhost gateway", async () => {
    const local = "http://localhost:3000";
    vi.stubEnv("PASSCONTROL_ISSUER", local);
    select.mockResolvedValue({ data: [rootRow, certified("instance", opSeed, now - 60, local),
      certified("checkpoint", checkpointSeed, now - 60, local)], error: null });
    const keys = await loadInstancePqKeys();
    expect(keys.health.state).toBe("ready");
    expect(Boolean(keys.operational && keys.checkpoint)).toBe(true);
  });

  it.each(cases)("isolates a rejected row with %s", async (defect) => {
    const invalid = { ...op, ...bad[defect] };
    select.mockResolvedValue({ data: [rootRow, invalid, checkpoint], error: null });
    const keys = await loadInstancePqKeys();
    expect(keys.entries.map((key) => key.kid)).toEqual([checkpoint.kid, root.thumbprint]);
    expect(keys.operational).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(webhook).toHaveBeenCalledTimes(1);
  });

  it("alerts once per rejected row, not on every 60-second registry refresh", async () => {
    // Its own row: the it.each cases above already reported theirs in this process.
    const invalid = certified("instance", opSeed, now - 120, "https://elsewhere.example");
    select.mockResolvedValue({ data: [rootRow, invalid, checkpoint], error: null });
    await loadInstancePqKeys();
    vi.spyOn(Date, "now").mockReturnValue((testTime += 61) * 1000);
    await loadInstancePqKeys();
    vi.spyOn(Date, "now").mockReturnValue((testTime += 61) * 1000);
    await loadInstancePqKeys();
    expect(select).toHaveBeenCalledTimes(3);
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("drops a wrong root without discarding the pinned root or its certified rows", async () => {
    vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", opSeed);
    vi.stubEnv("CHECKPOINT_SIGNING_KEY", checkpointSeed);
    const wrongRow = { ...rootRow, kid: rogueRoot.thumbprint, pub: rogueRoot.root.pub };
    select.mockResolvedValue({ data: [wrongRow, rootRow, checkpoint, op], error: null });
    const keys = await loadInstancePqKeys();
    expect(keys.entries.map((key) => key.kid)).toEqual([op.kid, checkpoint.kid, root.thumbprint]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("requires the root public key itself to match the pin", async () => {
    select.mockResolvedValue({ data: [{ ...rootRow, pub: rogueRoot.root.pub }, op, checkpoint], error: null });
    const result = await loadInstancePqKeys();
    expect(result.entries).toEqual([]);
    expect(result.health.summary).toContain("No root row matches");
    expect(log).toHaveBeenCalledTimes(3);
  });

  it("shows a reason in System Health when the seed has no matching certified row", async () => {
    vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", seed(32, 6));
    const { operational } = await loadInstancePqKeys();
    expect(operational).toBeNull();
    const snapshot = await getSystemHealthSnapshot({ expectedMigrations: [], redisPing: async () => true });
    expect(snapshot.checks.find((row) => row.id === "pq_instance_keys")).toMatchObject({
      state: "degraded", summary: expect.stringMatching(/INSTANCE_PQ_SIGNING_KEY.*no matching/i),
    });
  });

  it("shares the database read, then rechecks seed selection with the cached rows", async () => {
    const first = await Promise.all([loadInstancePqKeys(), loadInstancePqKeys()]);
    expect(first.map((value) => value.operational?.kid)).toEqual([op.kid, op.kid]);
    vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", seed(32, 6));
    expect((await loadInstancePqKeys()).operational).toBeNull();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("keeps serving legacy JWKS if the PQ table is unavailable", async () => {
    vi.stubEnv("INSTANCE_SIGNING_KEY", seed(32, 7));
    select.mockRejectedValue(new Error("DB unreachable"));
    const response = await GET();
    expect(response.status).toBe(200);
    expect((await response.json()).keys.map((key: { kty: string }) => key.kty)).toEqual(["OKP"]);
    expect((await loadInstancePqKeys()).health.summary).toContain("could not be read");
  });
});

const edCurrent = { kty: "OKP", crv: "Ed25519", x: "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw",
  alg: "EdDSA", use: "sig", kid: "--6IM5l0OosLj9yWskISYhUA3n_3CURQkmrYMSha_ck" };
const edPast = { kty: "OKP", crv: "Ed25519", x: "_RckOFqgx1tk-3jNYC-h2ZH96_drE8WO1wLqyDXp9hg",
  alg: "EdDSA", use: "sig", kid: "atZR63tNG3W2GhPpVleKnfrw1N7N6LAqOe5grE2SBR4" };

describe("PQ JWKS", () => {
  it("preserves the literal Ed25519-only body and ETag, including history, without querying the DB", async () => {
    for (const name of ["INSTANCE_PQ_SIGNING_KEY", "CHECKPOINT_SIGNING_KEY", "INSTANCE_ROOT_THUMBPRINT"]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("INSTANCE_SIGNING_KEY", seed(32, 7));
    vi.stubEnv("INSTANCE_SIGNING_KEY_HISTORY", edPast.kid + ":" + edPast.x);
    const legacy = JSON.stringify({ keys: [edCurrent, edPast], apiVersion: "v1",
      notPermission: "A valid passport is not permission; the receiving service decides." });
    const response = await GET();
    expect(await response.text()).toBe(legacy);
    expect(response.headers.get("etag")).toBe(publicDocumentEtag(legacy));
    expect(select).not.toHaveBeenCalled();
  });

  it("serves exact shapes and stays under 256 KiB with five rotations of both roles", async () => {
    vi.stubEnv("INSTANCE_SIGNING_KEY", seed(32, 7));
    vi.stubEnv("INSTANCE_SIGNING_KEY_HISTORY", edPast.kid + ":" + edPast.x);
    select.mockResolvedValue({ data: [rootRow, ...retired, op, checkpoint], error: null });
    const body = await (await GET()).text();
    const { keys } = JSON.parse(body);
    expect(keys).toEqual([edCurrent, edPast, entry(op), entry(checkpoint),
      { ...root.root, kid: root.thumbprint, pc_use: "root" }, ...retired.map(entry)]);
    expect(Buffer.byteLength(body)).toBeLessThan(256 * 1024);
  });
});

it("stops publishing a current key at its signed expiry even during a cache hit", async () => {
  vi.spyOn(Date, "now").mockReturnValue((op.exp - 1) * 1000);
  expect((await loadInstancePqKeys()).operational?.kid).toBe(op.kid);
  vi.spyOn(Date, "now").mockReturnValue(op.exp * 1000);
  expect((await loadInstancePqKeys()).operational).toBeNull();
  expect(select).toHaveBeenCalledTimes(1);
});
