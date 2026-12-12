import { readdirSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rate: vi.fn(), rpc: vi.fn() }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: mocks.rate }));
vi.mock("@/lib/supabase", () => ({ serviceClient: () => ({ rpc: mocks.rpc }) }));

it("fails closed, validates hashes, and returns proof-only data with a uniform miss", async () => {
  const { GET } = await import("@/app/api/public/v1/archive/inclusion/route");
  const url = "https://archive.example/api/public/v1/archive/inclusion?";
  const hash = "a".repeat(64);
  const request = (query = "jws_sha256=" + hash) => new Request(url + query);
  mocks.rate.mockResolvedValueOnce({ success: false, unreadable: true }).mockResolvedValueOnce({ success: false })
    .mockResolvedValue({ success: true });
  expect((await GET(request())).status).toBe(503);
  expect((await GET(request())).status).toBe(429);
  expect(mocks.rate.mock.calls[0]).toEqual([expect.stringMatching(/^archive-read:/), 60, 60, { failClosed: true }]);
  for (const query of ["", "jws_sha256=" + hash.toUpperCase(), "jws_sha256=" + hash + "%0A",
    "jws_sha256=" + hash.slice(1), "jws_sha256=" + hash + "&jws_sha256=" + hash]) {
    expect((await GET(request(query))).status).toBe(400);
  }
  expect(mocks.rpc).not.toHaveBeenCalled();
  mocks.rpc.mockResolvedValue({ data: null, error: null });
  const a = await GET(request());
  const b = await GET(request("jws_sha256=" + "b".repeat(64)));
  expect([a.status, b.status]).toEqual([404, 404]);
  expect(await a.text()).toBe(await b.text());
  const proof = { leaf_index: 0, leaf_count: 1, proof: [] };
  mocks.rpc.mockResolvedValue({ data: { ...proof, jws: "private data" }, error: null });
  expect(await (await GET(request())).json()).toEqual(proof);
  expect(mocks.rpc).toHaveBeenLastCalledWith("archive_public_inclusion", { p_jws_sha256: hash });
});

it("keeps the root seed and its signer out of the server import boundary", () => {
  const files = ["app", "lib", "sdk", "scripts", "cli"].flatMap(dir =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) &&
        !entry.parentPath.includes("__tests__") && !/\.d\.mts$/.test(entry.name))
      .map(entry => `${entry.parentPath}/${entry.name}`));
  for (const file of [...files, "middleware.ts", "db/migrations/0127_archive_seal.sql"]) {
    if (file === "cli/pq-root.mjs") continue;
    const source = readFileSync(file, "utf8");
    expect(source, file).not.toMatch(/PASSCONTROL_PQ_ROOT_SEED|\bsignArchiveSeal\s*\(/);
    if (file !== "cli/pq-core.mjs") expect(source, file).not.toMatch(/\bderiveRoot\s*\(/);
    expect(source, file).not.toMatch(/(?:from\s+|import\s*\(\s*)["'][^"']*\/(?:pq-root|passcontrol)\.mjs/);
  }
});
