import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { INSTANCE_ALG, b64url, decodeCanonical, sign } from "../pq-core.mjs";
import { formatChallengeError } from "../config.mjs";
import { createPassManager } from "../pass-manager.mjs";
import { createVisaClient } from "../visa-client.mjs";
import { createSidecar } from "../sidecar.mjs";
import { sidecarKey } from "../sidecar-token.mjs";
import { createGatewayClient } from "../mcp/gateway.mjs";
import { createDoorSigningPath } from "../mcp/door-signing.mjs";
import { PassControl } from "../../sdk/passcontrol.ts";
import { fakeGateway as createFakeGateway, memoryPassStore, pqPassport } from "../../tests/support/pq-fake-gateway.mjs";

const GATEWAY = "https://gateway.example";
const HOUR = 3600_000;
const rootSeed = new Uint8Array(48).fill(23);
const { passportId, passportSecret: bareSecret } = pqPassport(rootSeed);
const passportSecret = "pc_slh1_" + bareSecret;

const fakeGateway = () => createFakeGateway({ passportId, liveClock: false });

const options = (fake, gateway = GATEWAY) => ({
  gateway, passportId, passportSecret, now: () => fake.now, fetch: fake.transport,
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function isolatedCache(run) {
  const dir = await mkdtemp(join(tmpdir(), "pc-pq-client-"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  try {
    await run(join(dir, "passcontrol", "passes"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it("registers once, stores only the pass seed and certificate privately, and reuses the pass with six hours left", () =>
  isolatedCache(async (dir) => {
    const fake = fakeGateway();
    const opts = options(fake);
    await createVisaClient(opts).getVisa();
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/);
    const file = join(dir, files[0]);
    if (process.platform !== "win32") {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    const cached = await readFile(file, "utf8");
    expect(cached.includes(b64url(rootSeed))).toBe(false);
    expect(decodeCanonical(JSON.parse(cached).seed, 32)).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(cached).certificate.split(".")).toHaveLength(3);
    fake.now = fake.registrations[0].exp * 1000 - 6 * HOUR;
    await createVisaClient(opts).getVisa();
    expect(fake.registrations).toHaveLength(1);
    expect(fake.logins).toEqual(Array(2).fill(fake.registrations[0].pid));
    await createVisaClient(options(fake, "https://another.example")).getVisa();
    expect(fake.registrations).toHaveLength(2);
    expect(await readdir(dir)).toHaveLength(2);
  }));

it("renews silently at login and an agent keeps making requests across the original pass expiry", () =>
  isolatedCache(async () => {
    const fake = fakeGateway();
    const client = createVisaClient(options(fake));
    const request = (visa) => fake.transport(GATEWAY + "/api/v1/self", { headers: {
      authorization: "Bearer " + visa,
      "x-passcontrol-proof": client.createProof(visa, "GET", GATEWAY + "/api/v1/self"),
    } });
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    const first = await client.getVisa();
    await request(first);
    fake.now = fake.registrations[0].exp * 1000 - 6 * HOUR + 1000;
    await client.fetchWithVisa(request);
    fake.now = fake.registrations[0].exp * 1000 + 1;
    await client.fetchWithVisa(request);
    expect(fake.registrations).toHaveLength(2);
    expect(fake.calls.map(({ pid }) => pid)).toEqual([
      fake.registrations[0].pid, fake.registrations[1].pid, fake.registrations[1].pid,
    ]);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  }));

it("falls back silently while the old pass is valid, retries next login, and replaces an expired disk pass", () =>
  isolatedCache(async () => {
    const fake = fakeGateway();
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    await createVisaClient(options(fake)).getVisa();
    const first = fake.registrations[0];
    fake.now = (first.exp - 90) * 1000;
    fake.registrationFailure = () => Response.json({ error: "authentication_unavailable" }, { status: 503 });
    const client = createVisaClient(options(fake));
    const oldVisa = await client.getVisa();
    expect(fake.logins.at(-1)).toBe(first.pid);
    fake.registrationFailure = null;
    client.invalidate();
    const newVisa = await client.getVisa();
    expect(newVisa).not.toBe(oldVisa);
    expect(fake.logins.at(-1)).toBe(fake.registrations[2].pid);
    const send = (visa) => fake.transport(GATEWAY + "/api/v1/self", { headers: {
      authorization: "Bearer " + visa,
      "x-passcontrol-proof": client.createProof(visa, "GET", GATEWAY + "/api/v1/self"),
    } });
    await send(oldVisa);
    await send(newVisa);
    expect(fake.calls.map(({ pid }) => pid)).toEqual([first.pid, fake.registrations[2].pid]);
    fake.now += 3 * 24 * HOUR;
    await createVisaClient(options(fake)).getVisa();
    expect(fake.registrations).toHaveLength(4);
    expect(fake.logins.at(-1)).toBe(fake.registrations[3].pid);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  }), 30_000);

it.each(["pass_unknown", "pass_expired", "pass_revoked"])("replaces a pass once on login refusal %s", (error) =>
  isolatedCache(async () => {
    for (const persistent of [false, true]) {
      const fake = fakeGateway();
      const client = createVisaClient(options(fake, persistent ? "https://second.example" : GATEWAY));
      let failures = 0;
      fake.loginFailure = () => failures++ === 0 || persistent ? Response.json({ error }, { status: 401 }) : null;
      if (persistent) {
        await expect(client.getVisa()).rejects.toMatchObject({ status: 401, code: error, message: expect.stringMatching(/boarding pass.*renew/i) });
      } else {
        expect(await client.getVisa()).toMatch(/^visa-/);
      }
      expect(fake.registrations).toHaveLength(2);
      expect(fake.logins).toEqual(fake.registrations.map(({ pid }) => pid));
    }
  }), 30_000);

it("the fake challenge route reports pass lookup and lifecycle refusals", async () => {
  const fake = fakeGateway();
  const passes = createPassManager({ ...options(fake), origin: GATEWAY });
  await passes.withPass(async (pass) => {
    async function challenge(gateway) {
      const bytes = Buffer.from(JSON.stringify({
        passport_id: passportId, pass_id: pass.pid, ts: gateway.now,
        nonce: crypto.randomUUID(), purpose: "challenge",
      }));
      return gateway.transport(GATEWAY + "/api/auth/challenge", {
        method: "POST",
        body: JSON.stringify({ payload: b64url(bytes), signature: b64url(sign(INSTANCE_ALG, pass.key, bytes)) }),
      });
    }

    const unknown = await challenge(fakeGateway());
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "pass_unknown" });
    fake.now = pass.exp * 1000;
    const expired = await challenge(fake);
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: "pass_expired" });
    fake.revokePass(pass.pid);
    const revoked = await challenge(fake);
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({ error: "pass_revoked" });
  });
});

it("does one replacement and one request retry for an explicit pass refusal", () =>
  isolatedCache(async () => {
    const fake = fakeGateway();
    const client = createVisaClient(options(fake));
    fake.requestFailure = () => Response.json({ error: "pass_revoked" }, { status: 401 });
    const request = (visa) => fake.transport(GATEWAY + "/api/v1/self", { headers: {
      authorization: "Bearer " + visa,
      "x-passcontrol-proof": client.createProof(visa, "GET", GATEWAY + "/api/v1/self"),
    } });
    await expect(client.fetchWithVisa(request)).rejects.toMatchObject({ status: 401, code: "pass_revoked" });
    expect(fake.registrations).toHaveLength(2);
    expect(fake.calls.map(({ pid }) => pid)).toEqual(fake.registrations.map(({ pid }) => pid));
  }));

it("keeps credential material out of registration and challenge errors", () =>
  isolatedCache(async (dir) => {
    const fake = fakeGateway();
    fake.registrationFailure = () => Response.json({
      error: "authentication_unavailable", message: passportSecret,
    }, { status: 503 });
    await createVisaClient(options(fake)).getVisa().then(() => { throw new Error("expected refusal"); }, (error) => {
      expect(error.status).toBe(503);
      expect(error.message.includes(passportSecret)).toBe(false);
    });
    fake.registrationFailure = null;
    const client = createVisaClient(options(fake));
    await client.getVisa();
    const [file] = await readdir(dir);
    const { seed } = JSON.parse(await readFile(join(dir, file), "utf8"));
    for (const status of [403, 503]) {
      client.invalidate();
      fake.loginFailure = () => Response.json({ error: "root_login_disabled", message: passportSecret + seed }, { status });
      await client.getVisa().then(() => { throw new Error("expected refusal"); }, (error) => {
        expect(error.status).toBe(status);
        expect(error.message.includes(passportSecret) || error.message.includes(seed)).toBe(false);
        if (status === 403) expect(error.message).toMatch(/boarding pass.*root login is disabled/i);
      });
    }
  }));

it.each([
  [426, "passport_algorithm_retired", /Upgrade.*post-quantum passport/],
  [401, "pass_expired", /boarding pass.*renew/i],
  [403, "root_login_disabled", /boarding pass.*root login is disabled/i],
])("explains challenge refusal %s %s", (status, error, message) => {
  expect(formatChallengeError(status, JSON.stringify({ error }))).toMatch(message);
});

it("MCP gateway logs in through a pass and proves chat and self calls", () =>
  isolatedCache(async () => {
    const fake = fakeGateway();
    const mcp = createGatewayClient(options(fake));
    const chat = await mcp.chat({ provider: "openai", model: "test", messages: [] });
    expect(chat.text).toBe("proof accepted");
    await mcp.self();
    expect(fake.calls.map(({ method }) => method)).toEqual(["POST", "GET"]);
    expect(fake.logins).toHaveLength(1);
  }));

it("SDK attaches a sender proof for the effective method and retries with a new pass", async () => {
  const fake = fakeGateway();
  vi.spyOn(Date, "now").mockImplementation(() => fake.now);
  const sdk = new PassControl(options(fake));
  fake.requestFailure = () => fake.calls.length === 1 ? Response.json({ error: "pass_unknown" }, { status: 401 }) : null;
  const target = GATEWAY + "/api/v1/openai/chat/completions?ignored=1";
  const result = await sdk.fetch(new Request(target), { method: "POST", body: "{}" });
  expect(result.ok).toBe(true);
  expect(fake.calls.map(({ method }) => method)).toEqual(["POST", "POST"]);
  expect(fake.calls.map(({ pid }) => pid)).toEqual(fake.registrations.map(({ pid }) => pid));
  expect(fake.registrations).toHaveLength(2);
});

it("rejects a non-HTTPS door before requesting a boarding pass", async () => {
  const door = createFakeGateway();
  const fetch = vi.fn(door.transport);
  const signDoor = createDoorSigningPath({ ...options(door), fetch, passStore: memoryPassStore() });
  await expect(signDoor({ targetUri: "http://door.example" })).rejects.toThrow("An HTTPS door is required");
  expect(fetch).not.toHaveBeenCalled();
});

it("renews a revoked boarding pass during door signing", async () => {
  const door = createFakeGateway({ door: { id: "33333333-3333-4333-8333-333333333333" } });
  const signDoor = createDoorSigningPath({ ...options(door), passStore: memoryPassStore() });
  const input = { targetUri: "https://door.example", method: "POST", act: "buy", commit: true };
  const first = await signDoor(input);
  const oldPass = door.registrations[0].pid;
  expect(first.request.headers["signature-input"]).toContain(`keyid="${oldPass}"`);
  const tokenClaims = ({ request }) => JSON.parse(Buffer.from(request.headers["agent-token"].split(".")[1], "base64url").toString());
  expect(tokenClaims(first).pid).toBe(oldPass);
  door.revokePass(oldPass);
  const second = await signDoor(input);
  expect(door.registrations).toHaveLength(2);
  expect(second.request.headers["signature-input"]).toContain(`keyid="${door.registrations[1].pid}"`);
  expect(tokenClaims(second).pid).toBe(door.registrations[1].pid);
  expect(tokenClaims(second).jti).not.toBe(tokenClaims(first).jti);
  expect(door.logins).toHaveLength(0);
}, 30_000);

it.each([
  { name: "forwards an authenticated local request with the visa's pass proof", stale: false },
  { name: "replaces an unknown cached pass exactly once and forwards the request", stale: true },
])("sidecar $name", ({ stale }) =>
  isolatedCache(async () => {
    const fake = fakeGateway();
    if (stale) await createVisaClient(options(fakeGateway())).getVisa();
    vi.spyOn(Date, "now").mockImplementation(() => fake.now);
    const challengeStatuses = [];
    vi.stubGlobal("fetch", async (url, init) => {
      const response = await fake.transport(url, init);
      if (new URL(url).pathname === "/api/auth/challenge") challengeStatuses.push(response.status);
      return response;
    });
    const { server } = createSidecar({
      gateway: GATEWAY, passportId, passportSecret, reportCalls: false, tripwireDigests: new Set(),
    });
    vi.spyOn(server, "address").mockReturnValue({ port: 8788 });

    const req = Object.assign(new EventEmitter(), {
      url: "/api/v1/openai/chat/completions",
      method: "POST",
      headers: {
        host: "localhost:8788",
        authorization: "Bearer " + sidecarKey(passportSecret),
        "content-type": "application/json",
      },
      resume() {},
    });
    let text = "";
    const res = new Writable({ write(chunk, _encoding, done) { text += chunk; done(); } });
    res.writeHead = vi.fn();
    const finished = new Promise((resolve) => res.once("finish", resolve));
    server.emit("request", req, res);
    req.emit("data", Buffer.from(JSON.stringify({ model: "test", messages: [] })));
    req.emit("end");
    await finished;

    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
    expect(JSON.parse(text).choices[0].message.content).toBe("proof accepted");
    expect(challengeStatuses).toEqual(stale ? [401, 200] : [200]);
    expect(fake.registrations).toHaveLength(1);
    expect(fake.logins).toEqual([fake.registrations[0].pid]);
    expect(fake.calls).toEqual([{ method: "POST", pid: fake.logins[0] }]);
  }));
