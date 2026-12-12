import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { verifyIndexedMerkleProof as verifyLib } from "@/lib/merkle";
import * as sdk from "@/sdk/verify";
// @ts-expect-error The standalone CLI module is plain JavaScript.
import * as cli from "@/cli/verify.mjs";

const vector = JSON.parse(readFileSync("tests/fixtures/checkpoints.json", "utf8"));
const { issuer, pin, jti, jwks, receipt, previous, checkpoints } = vector;
const cases: { name: string; ok: boolean; wrong_leaf?: boolean; leaf_index?: number; proof?: string[];
  checkpoint?: string; merkle_ok?: boolean }[] = vector.cases;
const options = { issuer, trustedIssuers: [issuer], pinnedRoots: { [issuer]: pin } };

describe("shared checkpoint conformance", () => {
  it.each(cases)("$name", async (row) => {
    const leaf = Buffer.from(row.wrong_leaf ? vector.wrong_leaf : vector.leaf, "hex");
    const root = Buffer.from(vector.root, "hex");
    const { seq, tree_size, leaf_index, proof } = { ...vector.inclusion, ...row };
    const steps = proof.map((hash: string) => ({ hash: Buffer.from(hash, "hex") }));
    for (const verify of [verifyLib, sdk.verifyIndexedMerkleProof, cli.verifyIndexedMerkleProof]) {
      expect(verify(leaf, leaf_index, tree_size, steps, root)).toBe(row.merkle_ok ?? row.ok);
    }
    const token = row.wrong_leaf ? receipt.replace(/.$/, receipt.endsWith("A") ? "Q" : "A") : receipt;
    const fetch = vi.fn(async () => Response.json(jwks));
    const verifyOptions = { ...options, fetch, checkpoint: {
      inclusion: { seq, tree_size, leaf_index, proof }, previous,
      checkpoint: checkpoints[row.checkpoint ?? "sealed"],
    } };
    for (const verify of [sdk.verifyReceipt, cli.verifyReceipt]) {
      const result = await verify(token, verifyOptions);
      expect(result.ok && result.finality === "pq_final").toBe(row.ok);
    }
  });

  it("can verify the chain from genesis and refuses a missing or broken link", async () => {
    const fetch = vi.fn(async () => Response.json(jwks));
    expect(await sdk.verifyCheckpointChain([previous, checkpoints.sealed], { ...options, fetch })).toBe(true);
    expect(await sdk.verifyCheckpointChain([checkpoints.sealed], { ...options, fetch })).toBe(false);
    expect(await sdk.verifyCheckpointChain([previous, checkpoints.broken], { ...options, fetch })).toBe(false);
  });

  it.each(["explicit", "shared JWKS"])("reuses verified checkpoints with the %s cache", async (mode) => {
    for (const verify of [sdk.verifyReceipt, cli.verifyReceipt]) {
      const fetch = vi.fn(async (input: string) => {
        if (input.endsWith("/jwks.json")) return Response.json(jwks);
        if (input.endsWith("/inclusion")) return Response.json(vector.inclusion);
        if (input.endsWith("/1")) return Response.json({ seq: 1, jws: checkpoints.sealed });
        if (input.endsWith("/0")) return Response.json({ seq: 0, jws: previous });
        throw new Error("unexpected lookup");
      });
      const cache = mode === "explicit" ? { checkpointCache: new Map() } : { jwksCache: new Map() };
      const trust = { ...options, ...cache, fetch };
      for (let i = 0; i < 2; i++) {
        expect(await verify(receipt, trust)).toMatchObject({ ok: true, finality: "pq_final" });
      }
      const paths = fetch.mock.calls.map(([url]) => new URL(url).pathname);
      expect(paths.filter(path => path.endsWith("/inclusion"))).toHaveLength(2);
      expect(paths.filter(path => path.startsWith("/api/public/v1/checkpoints/"))).toEqual([
        "/api/public/v1/checkpoints/1", "/api/public/v1/checkpoints/0",
      ]);
    }
  });

  it("retries an unverified checkpoint and continues to validate each receipt proof", async () => {
    for (const verify of [sdk.verifyReceipt, cli.verifyReceipt]) {
      let checkpoint = checkpoints.broken;
      let inclusion = vector.inclusion;
      const fetch = vi.fn(async (input: string) => {
        if (input.endsWith("/jwks.json")) return Response.json(jwks);
        if (input.endsWith("/inclusion")) return Response.json(inclusion);
        if (input.endsWith("/1")) return Response.json({ seq: 1, jws: checkpoint });
        if (input.endsWith("/0")) return Response.json({ seq: 0, jws: previous });
        throw new Error("unexpected lookup");
      });
      const trust = { ...options, fetch, checkpointCache: new Map() };
      expect(await verify(receipt, trust)).toMatchObject({ ok: true, finality: "unverified" });
      checkpoint = checkpoints.sealed;
      expect(await verify(receipt, trust)).toMatchObject({ ok: true, finality: "pq_final" });
      inclusion = { ...inclusion, proof: inclusion.proof.map(() => "00".repeat(32)) };
      expect(await verify(receipt, trust)).toMatchObject({ ok: true, finality: "unverified" });
      expect(fetch.mock.calls.filter(([url]) => url.endsWith("/checkpoints/1"))).toHaveLength(2);
    }
  });

  it.each(["failure", "timeout"])("keeps an older receipt pending when the wake-up ends in %s", async (mode) => {
    const decodeClaims = (jws: string) => JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString());
    expect(decodeClaims(receipt).iat).toBeLessThan(decodeClaims(checkpoints.sealed).covered_until);
    for (const verify of [sdk.verifyReceipt, cli.verifyReceipt]) {
      let inclusionStatus = 404;
      let wakeStarted!: () => void;
      const waking = new Promise<void>(resolve => { wakeStarted = resolve; });
      const fetch = vi.fn(async (input: string) => {
        if (input.endsWith("/jwks.json")) return Response.json(jwks);
        if (input.endsWith("/inclusion")) {
          return Response.json({ error: { code: "pending" } }, { status: inclusionStatus });
        }
        if (input.includes("?after=")) {
          wakeStarted();
          if (mode === "timeout") return new Promise<Response>(() => {});
          return Response.json({}, { status: 503 });
        }
        throw new Error("unexpected lookup");
      });
      vi.useFakeTimers();
      try {
        const run = verify(receipt, { ...options, fetch });
        await waking;
        await vi.advanceTimersByTimeAsync(3000);
        expect(await run).toMatchObject({ ok: true, finality: "pending" });
        inclusionStatus = 503;
        expect(await verify(receipt, { ...options, fetch })).toMatchObject({ ok: true, finality: "unverified" });
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("checks a receipt before querying its ID and reports pending or final from the issuer", async () => {
    let sealed = false;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/.well-known/jwks.json") return Response.json(jwks);
      if (url.pathname === `/api/public/v1/receipts/${jti}/inclusion`) {
        return sealed ? Response.json(vector.inclusion) : Response.json({ error: { code: "pending" } }, { status: 404 });
      }
      if (url.pathname === "/api/public/v1/checkpoints/1") return Response.json({ seq: 1, jws: checkpoints.sealed });
      if (url.pathname === "/api/public/v1/checkpoints/0") return Response.json({ seq: 0, jws: previous });
      if (url.pathname === "/api/public/v1/checkpoints") return Response.json({ checkpoints: [], next_after: null });
      throw new Error("unexpected lookup");
    });
    for (const verify of [sdk.verifyReceipt, cli.verifyReceipt]) {
      sealed = false;
      expect(await verify(receipt, { ...options, fetch })).toMatchObject({ ok: true, finality: "pending" });
      sealed = true;
      expect(await verify(receipt, { ...options, fetch })).toMatchObject({ ok: true, finality: "pq_final" });
    }
  });
});
