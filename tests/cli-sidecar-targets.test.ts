import { fakeGateway, memoryPassStore, pqPassport } from "./support/pq-fake-gateway.mjs";
import { createHmac } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error plain ESM CLI module
import { createSidecar } from "../cli/sidecar.mjs";

const { passportId, passportSecret: SEED } = pqPassport();
const KEY = createHmac("sha256", Buffer.from(SEED, "utf8"))
  .update("passcontrol-sidecar-local-v1").digest("base64url");
const gatewayOrigin = "https://gateway.test";
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(fakeGateway({
    passportId, upstream: () => Response.json({ ok: true }),
  }).transport);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function sidecar(listener: "server" | "ollamaServer") {
  const created = createSidecar({
    gateway: gatewayOrigin, passportId, passportSecret: SEED,
    passStore: memoryPassStore(),
    port: 0, journal: null, reportCalls: false, onRefusal: () => {},
  });
  const server = created[listener];
  await created.getVisa();
  fetchMock.mockClear();
  vi.spyOn(server, "address").mockReturnValue({
    address: "127.0.0.1", family: "IPv4", port: 8788,
  });
  return server.listeners("request")[0];
}

// Invoke the actual async request listener with an unnormalized target and real
// streams. Awaiting it catches the original rejection directly, without opening
// a socket (also works in sandboxes that prohibit loopback listeners).
async function call(handle: (...args: unknown[]) => unknown, path: string, method = "GET") {
  const req = Object.assign(Readable.from([]), {
    url: path, method,
    headers: { host: "127.0.0.1:8788", authorization: `Bearer pcs_${KEY}` },
  });
  const chunks: Buffer[] = [];
  const res = Object.assign(new Writable({
    write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
  }), {
    statusCode: 200,
    headersSent: false,
    writeHead(status: number) { this.statusCode = status; this.headersSent = true; return this; },
  });
  await expect(handle(req, res)).resolves.toBeUndefined();
  await finished(res);
  return { status: res.statusCode, body: Buffer.concat(chunks).toString() };
}

describe("Ollama listener request targets", () => {
  it.each([
    "//[::1", "//:80", "/\\:80", "//evil.example/api/chat", "/\\evil.example/api/chat",
  ])("answers 400 without rejecting or forwarding for %s", async (target) => {
    const result = await call(await sidecar("ollamaServer"), target);
    expect(result.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 400 on a URL-parse failure without rejecting or forwarding", async () => {
    const handle = await sidecar("ollamaServer");
    const NativeURL = URL;
    vi.stubGlobal("URL", class extends NativeURL {
      constructor(input: string | URL, base?: string | URL) {
        if (base === "http://ollama.invalid") throw new TypeError("Invalid URL");
        super(input, base);
      }
    });
    const result = await call(handle, "/api/chat");
    expect(result.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["GET", "/api/tags?q=one", "/api/v1/local/api/tags?q=one"],
    ["GET", "/v1/models", "/api/v1/local/v1/models"],
    ["HEAD", "/", "/api/v1/local/api/version"],
  ])("still maps %s %s to %s", async (method, target, mapped) => {
    const result = await call(await sidecar("ollamaServer"), target, method);
    expect(result.status).toBe(200);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${gatewayOrigin}${mapped}`,
    ]);
    if (method === "HEAD") expect(result.body).toBe("");
  });
});

describe("main sidecar listener request targets", () => {
  it.each([
    "/\\evil.example/api/v1/self", "/\\:80", "/api\\v1/self",
    "/api/v1/self?value=\\evil.example", "//evil.example/api/v1/self",
  ])("answers 400 without forwarding for %s", async (target) => {
    const result = await call(await sidecar("server"), target);
    expect(result.status).toBe(400);
    expect(JSON.parse(result.body).error).toBe("bad_request_target");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
