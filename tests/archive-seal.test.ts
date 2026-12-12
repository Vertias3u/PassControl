import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as sdk from "@/sdk/verify";
// @ts-expect-error The standalone CLI module is plain JavaScript.
import * as cli from "@/cli/verify.mjs";

const vector = JSON.parse(readFileSync("tests/fixtures/archive-seal.json", "utf8"));
const { issuer, pin, jwks, token, other, seals, inclusion } = vector;
const cases: { name: string; ok?: boolean; token?: string; seal?: string; proof?: string[]; leaf_index?: number }[] = vector.cases;
const options = { issuer, trustedIssuers: [issuer], pinnedRoots: { [issuer]: pin }, requirePostQuantum: true };
const verifiers = [sdk.verifyReceipt, cli.verifyReceipt];

describe("shared archive seal vectors", () => {
  it.each(cases)("$name", async ({ ok = false, token: different, seal, proof, leaf_index }) => {
    const archive = {
      seal: seals[seal ?? "valid"],
      inclusion: { ...inclusion, proof: proof ?? inclusion.proof, leaf_index: leaf_index ?? inclusion.leaf_index },
    };
    for (const verify of verifiers) {
      expect((await verify(different ? vector[different] : token, { ...options, archive, fetch: async () => Response.json(jwks) })).ok).toBe(ok);
    }
  });

  it("uses only the trusted issuer, and requests evidence by the exact JWS hash", async () => {
    const hash = createHash("sha256").update(token).digest("hex");
    const transport = vi.fn(async (url: string) => {
      if (url === issuer + "/.well-known/jwks.json") return Response.json(jwks);
      if (url === issuer + "/.well-known/passcontrol-archive-seal.json") return Response.json({ jws: seals.valid });
      if (url === issuer + "/api/public/v1/archive/inclusion?jws_sha256=" + hash) return Response.json(inclusion);
      return Response.json({}, { status: 404 });
    });
    for (const verify of verifiers) {
      expect(await verify(token, { ...options, fetch: transport })).toMatchObject({ ok: true, finality: "pq_final" });
      expect(await verify(other, { ...options, fetch: transport })).toMatchObject({ ok: false, reason: "archive_proof_required" });
      expect(await verify(token, { ...options, pinnedRoots: {}, trustOnFirstUse: true, fetch: transport })).toMatchObject({ ok: false });
    }
  });
});

describe("legacy verification with a pinned archive root", () => {
  const trust = { ...options, requirePostQuantum: false, checkpoint: false as const };
  const path = issuer + "/.well-known/passcontrol-archive-seal.json";
  const evidence = { seal: "invalid", inclusion };
  const cases = [
    { name: "malformed supplied seal", archive: evidence, response: () => new Response(null, { status: 404 }) },
    { name: "malformed seal document", response: () => new Response("not JSON") },
    { name: "invalid signed seal", response: () => Response.json({ jws: "invalid" }) },
    { name: "non-404 response", response: () => new Response(null, { status: 503 }) },
    { name: "non-200 success status", response: () => Response.json({ jws: seals.valid }, { status: 201 }) },
    { name: "transport timeout", response: () => { throw new DOMException("Timed out", "TimeoutError"); } },
    { name: "pinned root absent from JWKS even when the seal endpoint returns 404",
      response: () => new Response(null, { status: 404 }), missingRoot: true },
  ];
  it.each(cases)("refuses $name", async ({ archive, response, missingRoot }) => {
    const fetch = async (input: RequestInfo | URL) => String(input) === path ? response!()
      : Response.json(missingRoot ? { keys: jwks.keys.filter((key: { pc_use?: string }) => key.pc_use !== "root") } : jwks);
    for (const verify of verifiers) {
      expect.soft(await verify(token, { ...trust, archive, fetch }))
        .toMatchObject({ ok: false, reason: "archive_unavailable" });
    }
  });

  it("allows an exact 404 with no supplied seal, and skips lookup without a pin", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => String(input) === path
      ? new Response(null, { status: 404 }) : Response.json(jwks));
    for (const verify of verifiers) {
      expect(await verify(token, { ...trust, fetch })).toMatchObject({ ok: true });
      expect(fetch).toHaveBeenCalledWith(path, expect.anything());
      fetch.mockClear();
      expect(await verify(token, { ...trust, pinnedRoots: {}, archive: evidence, fetch })).toMatchObject({ ok: true });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([issuer + "/.well-known/jwks.json"]);
      fetch.mockClear();
    }
  });
});
