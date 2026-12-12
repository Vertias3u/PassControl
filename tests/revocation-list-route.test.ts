import { instancePqFixture } from "./support/pq-instance-fixture";
import { loadInstanceArtifactTrust } from "@/lib/crypto/instance-artifact-trust";
import { verifyInstanceArtifact } from "@/lib/crypto/registry/instance-artifacts";
// GET /.well-known/passport-revocations
//
// The contract a stranger relies on: a signed document, or an error. Never an
// empty list that reads as "nothing has been revoked" when the truth is "this
// instance cannot say right now".
import { beforeEach, describe, expect, it, vi } from "vitest";

import { bytesToBase64url } from "@/lib/encoding";

const { fromMock, rateLimitMock } = vi.hoisted(() => ({
  fromMock: vi.fn(),
  rateLimitMock: vi.fn(),
}));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ from: fromMock }) }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: (...a: unknown[]) => rateLimitMock(...a) }));

import { GET } from "@/app/.well-known/passport-revocations/route";
import { loadInstanceSigner } from "@/lib/crypto/instanceKey";
import { signCompactJws, verifyCompactJws } from "@/lib/crypto/jws";
import { buildRevocationListClaims, REVOCATION_LIST_TYP } from "@/lib/revocation-list";

const SEED = bytesToBase64url(new Uint8Array(32).fill(7));
const ISSUER = "https://gw.example.com";

/**
 * Records every server-side filter, because narrowing these queries is the
 * point: this endpoint is unauthenticated and uncached on a self-hosted
 * instance, so an unbounded scan of admin_audit is a free amplification
 * primitive against the tenant database.
 */
const filters: { table: string; eq: [string, unknown][]; in: [string, string[]][]; not: unknown[] }[] = [];

function db(audit: { data: unknown; error: unknown }, agents: { data: unknown; error: unknown }, tombstones: unknown[] = []) {
  fromMock.mockImplementation((table: string) => {
    const record = { table, eq: [] as [string, unknown][], in: [] as [string, string[]][], not: [] as unknown[] };
    filters.push(record);
    const source = table === "agents" ? agents : table === "admin_audit" ? audit : { data: table === "passport_tombstones" ? tombstones : [], error: null };
    // The loader pages on the primary key, so every row carries one.
    const result = Array.isArray(source.data)
      ? { ...source, data: source.data.map((row, i) => ({ id: `row-${i}`, ...(row as object) })) }
      : source;
    let page: { data: unknown; error: unknown } = result;
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        record.eq.push([column, value]);
        return chain;
      },
      in: (column: string, values: string[]) => {
        record.in.push([column, values]);
        return chain;
      },
      not: (...args: unknown[]) => {
        record.not.push(args);
        return chain;
      },
      // One full read, then the empty page that ends it. `filters` keeps one
      // record per read, so the following page is not counted as a second read.
      gt: () => {
        filters.splice(filters.indexOf(record), 1);
        page = { data: [], error: null };
        return chain;
      },
      order: () => chain,
      limit: () => Promise.resolve(page),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve),
    };
    return chain;
  });
}

const REVOKED = [
  { action: "agent.revoke", target_id: "a1", created_at: "2026-03-01T00:00:00.000Z", metadata: {} },
];
const AGENTS = [{ id: "a1", passport_pubkey: "key-one", passport_owned_at: "2026-01-01T00:00:00Z" }];

async function payloadOf(res: Response) {
  const signer = loadInstanceSigner();
  const verified = verifyCompactJws(await res.text(), signer!.publicKey, { typ: REVOCATION_LIST_TYP });
  return verified?.claims as Record<string, unknown> | undefined;
}

const request = () => new Request("https://gw.example.com/.well-known/passport-revocations");

beforeEach(() => {
  vi.clearAllMocks();
  filters.length = 0;
  rateLimitMock.mockResolvedValue({ success: true, remaining: 10 });
  process.env.INSTANCE_SIGNING_KEY = SEED;
  process.env.PASSCONTROL_ISSUER = ISSUER;
  delete process.env.REVOCATION_LIST_MAX_AGE_SECONDS;
  db({ data: REVOKED, error: null }, { data: AGENTS, error: null });
});

describe("the published document", () => {
  it("serves a JWS this instance's own key verifies, under its own typ", async () => {
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/jose");
    const claims = await payloadOf(res);
    expect(claims?.iss).toBe(ISSUER);
    expect(claims?.entries).toEqual([{ id: "key-one", notValidAfter: "2026-03-01T00:00:00.000Z" }]);
  });

  // A revocation list is only useful to somebody on another origin.
  it("is fetchable cross-origin and cached briefly", async () => {
    const res = await GET(request());
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(res.headers.get("cache-control")).toMatch(/max-age=300/);
  });

  // A verifier must not be able to check a revocation list as though it were a
  // receipt, or the reverse. Pinned because both are signed by the same key.
  it("cannot be verified as a receipt", async () => {
    const signer = loadInstanceSigner();
    const body = await (await GET(request())).text();
    expect(verifyCompactJws(body, signer!.publicKey, { typ: "passcontrol-receipt+jws" })).toBeNull();
  });
});

// P2.4: a worker's delegation, revoked by jti or by the agent's watermark.
describe("delegations in the published document", () => {
  const RAISE = {
    action: "agent.delegation_revoke",
    target_id: "a1",
    created_at: "2026-10-10T00:00:00.000Z",
    metadata: { all: true, valid_after: "2026-10-10T00:00:00.000Z", passports: ["key-one"] },
  };

  const SINGLE = {
    action: "agent.delegation_revoke",
    target_id: "a1",
    created_at: "2026-10-10T12:00:00.000Z",
    metadata: { all: false, jti: "jti-0000000000000001", passports: ["key-one"] },
  };

  it("signs revoked jtis and watermark raises beside the passport entries, each under its passport", async () => {
    db({ data: [...REVOKED, RAISE, SINGLE], error: null }, { data: AGENTS, error: null });
    const claims = await payloadOf(await GET(request()));
    expect(claims?.entries).toEqual([{ id: "key-one", notValidAfter: "2026-03-01T00:00:00.000Z" }]);
    expect(claims?.delegations).toEqual([{ id: "key-one", jti: "jti-0000000000000001", notValidAfter: "2026-10-10T12:00:00.000Z" }]);
    expect(claims?.delegationWatermarks).toEqual([
      { id: "key-one", issuedAtOrBefore: "2026-10-10T00:00:00.000Z", notValidAfter: "2026-10-10T00:00:00.000Z" },
    ]);
  });

  it("reads delegation revocations from the audit trail only, by action, never from the revocations table", async () => {
    await GET(request());
    const rows = filters.filter((f) => f.eq.some(([c, v]) => c === "action" && v === "agent.delegation_revoke"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.table).toBe("admin_audit");
    expect(rows[0]?.eq).toContainEqual(["target_type", "agent"]);
    expect(filters.some((f) => f.table === "delegation_revocations")).toBe(false);
  });
});

describe("what it does when it cannot answer", () => {
  // The whole point of the document is that it is signed. An unsigned one, or
  // one from an instance with no key, could be served by anyone with the entry
  // that matters left out.
  it("refuses to publish a list it cannot sign", async () => {
    delete process.env.INSTANCE_SIGNING_KEY;
    const res = await GET(request());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "signing_not_configured" } });
  });

  it("refuses when it has no verifiable issuer to name", async () => {
    delete process.env.PASSCONTROL_ISSUER;
    expect((await GET(request())).status).toBe(503);
  });

  // THE ONE THAT MATTERS. An empty list is not "we cannot say" — it is the
  // positive claim "nothing has been revoked". Serving it during an outage
  // tells a verifier that a passport we know to be dead is fine.
  it("errors rather than serving an empty list when the read fails", async () => {
    db({ data: null, error: { code: "57014" } }, { data: AGENTS, error: null });
    const res = await GET(request());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "revocation_list_unavailable" } });

    db({ data: REVOKED, error: null }, { data: null, error: { code: "57014" } });
    expect((await GET(request())).status).toBe(503);
  });

  // A genuinely empty list is a different thing from a failed one, and it is a
  // statement this instance is entitled to make.
  it("publishes an empty list when nothing has actually been revoked", async () => {
    db({ data: [], error: null }, { data: AGENTS, error: null });
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect((await payloadOf(res))?.entries).toEqual([]);
  });

  it("refuses to publish an oversized Ed25519 CRL", async () => {
    const entries = Array.from({ length: 12_000 }, (_, i) => ({
      passport_pubkey: Buffer.from(i.toString(16).padStart(32, "0")).toString("base64url"),
      not_valid_after: "2026-03-01T00:00:00Z",
    }));
    db({ data: [], error: null }, { data: [], error: null }, entries);
    const result = await GET(request());
    expect(result.status).toBe(503);
    expect(await result.json()).toMatchObject({ error: { code: "revocation_list_unavailable" } });
  });

  it("never caches an error", async () => {
    delete process.env.INSTANCE_SIGNING_KEY;
    expect((await GET(request())).headers.get("cache-control")).toBe("no-store");
  });
});

// Every other unauthenticated public read in this codebase is throttled, and
// lookupPublicPassport puts the limiter INSIDE the lookup so a caller cannot
// forget it. Same pattern here, for a stronger reason: each request runs
// queries against admin_audit and agents, and on a self-hosted instance there
// is no CDN in front to absorb repeats.
describe("cost of being asked", () => {
  it("throttles per caller, and says so distinctly from an outage", async () => {
    rateLimitMock.mockResolvedValue({ success: false, remaining: 0 });
    const res = await GET(request());
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toMatchObject({ error: { code: "rate_limited" } });
  });

  it("never reaches the database when throttled", async () => {
    rateLimitMock.mockResolvedValue({ success: false, remaining: 0 });
    await GET(request());
    expect(fromMock).not.toHaveBeenCalled();
  });

  // The queries are narrowed SERVER-side. Pulling every agent.update row to
  // keep the handful that are rotations would scan a table that grows with
  // every budget, scope and expiry change a tenant makes.
  it("asks the database only for the rows it can publish", async () => {
    await GET(request());
    const audit = filters.filter((f) => f.table === "admin_audit");
    expect(audit).toHaveLength(3);
    expect(audit[0]?.eq).toContainEqual(["action", "agent.revoke"]);
    expect(audit[0]?.eq).toContainEqual(["target_type", "agent"]);
    expect(audit[1]?.eq).toContainEqual(["action", "agent.update"]);
    expect(audit[1]?.eq).toContainEqual(["metadata->>rotated", "true"]);
    // P2.4: the delegation revocations, both kinds, and only those.
    expect(audit[2]?.eq).toContainEqual(["action", "agent.delegation_revoke"]);
    expect(audit[2]?.eq).toContainEqual(["target_type", "agent"]);

    // Ownership for revocations, rotations and active delegation roots is
    // bounded to the ids named by the audit rows.
    const agents = filters.find((f) => f.table === "agents");
    expect(agents?.eq).toEqual([]);
    expect(agents?.in).toEqual([["id", ["a1"]]]);
    expect(agents?.not).toHaveLength(0);
  });
});

it("refuses to publish an Ed25519 CRL when PQ is configured but unavailable", async () => {
  vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", SEED);
  try {
    expect((await GET(new Request(ISSUER))).status).toBe(503);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("preserves the v1 CRL compact JWS bytes", async () => {
  const at = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  try {
    const res = await GET(request());
    const { kid, seed } = loadInstanceSigner()!;
    const claims = buildRevocationListClaims({ issuer: ISSUER, generatedAt: at,
      entries: [{ id: "key-one", notValidAfter: "2026-03-01T00:00:00.000Z" }],
    });
    expect(await res.text()).toBe(signCompactJws({ typ: REVOCATION_LIST_TYP, kid, seed, claims }));
  } finally {
    clock.mockRestore();
  }
});

it("publishes the v2 passport-scoped locator without reading pass rows", async () => {
  const { root, opSeed, rows } = instancePqFixture(ISSUER, Math.floor(Date.now() / 1000) - 60);
  const regularDb = fromMock.getMockImplementation()!;
  fromMock.mockImplementation(table => table === "instance_keys"
    ? { select: () => ({ order: () => ({ abortSignal: async () => ({ data: rows, error: null }) }) }) }
    : regularDb(table));
  vi.stubEnv("INSTANCE_PQ_SIGNING_KEY", opSeed);
  vi.stubEnv("INSTANCE_ROOT_THUMBPRINT", root.thumbprint);
  try {
    const res = await GET(request());
    expect(res.status).toBe(200);
    const verified = verifyInstanceArtifact(await res.text(), await loadInstanceArtifactTrust(), {
      typ: REVOCATION_LIST_TYP, version: "v", legacy: [1], pq: 2,
    });
    expect(verified?.claims).toMatchObject({
      v: 2, passRevocations: ISSUER + "/agents/{passport}/revocations",
      covers: { excludes: expect.arrayContaining(["pass_revoked"]) },
    });
    expect(verified?.claims).not.toHaveProperty("passes");
    expect((verified?.claims.covers as { includes: string[] }).includes).not.toContain("pass_revoked");
    expect(filters.map(({ table }) => table)).not.toContain("pass_revocations");
    expect(filters.map(({ table }) => table)).not.toContain("pass_tombstones");
  } finally {
    vi.unstubAllEnvs();
  }
});
