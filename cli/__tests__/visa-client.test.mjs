import { describe, expect, it, vi } from "vitest";
import { fakeGateway, pqPassport } from "../../tests/support/pq-fake-gateway.mjs";
import { createVisaClient } from "../visa-client.mjs";

const GATEWAY = "https://gateway.test";
const passport = pqPassport();
const passStore = { load: () => null, save: () => {} };

function gateway(responses) {
  return fakeGateway({
    passportId: passport.passportId, liveClock: false,
    onChallenge: () => Response.json({ visa: responses.shift(), expires_in: 300 }),
  });
}

describe("shared visa client", () => {
  it("single-flights minting, caches outside the skew window, and refreshes inside it", async () => {
    const fake = gateway(["visa-one", "visa-two"]);
    fake.now = 1_000;
    const fetchMock = vi.fn(fake.transport);
    const visas = createVisaClient({
      gateway: GATEWAY,
      ...passport, passStore,
      fetch: fetchMock,
      now: () => fake.now,
      refreshSkewSeconds: 30,
    });

    await expect(Promise.all([visas.getVisa(), visas.getVisa()])).resolves.toEqual([
      "visa-one",
      "visa-one",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fake.now = 270_999;
    await expect(visas.getVisa()).resolves.toBe("visa-one");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fake.now = 271_000;
    await expect(visas.getVisa()).resolves.toBe("visa-two");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("invalidates and re-mints once when a visa-authenticated request returns 401", async () => {
    const fake = gateway(["visa-one", "visa-two"]);
    fake.now = 1_000;
    const fetchMock = vi.fn(fake.transport);
    const request = vi
      .fn()
      .mockResolvedValueOnce(new Response("expired", { status: 401 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const visas = createVisaClient({
      gateway: GATEWAY,
      ...passport, passStore,
      fetch: fetchMock,
      now: () => fake.now,
    });

    const response = await visas.fetchWithVisa(request);

    expect(response.status).toBe(200);
    expect(request.mock.calls.map(([visa]) => visa)).toEqual(["visa-one", "visa-two"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("the signed challenge names its door (cloud review CP5)", () => {
  it("signs purpose: challenge inside the payload", async () => {
    const fake = gateway(["visa"]);
    fake.now = 1_000;
    const fetchMock = vi.fn(fake.transport);
    const visas = createVisaClient({
      gateway: GATEWAY,
      ...passport, passStore,
      fetch: fetchMock,
      now: () => fake.now,
      refreshSkewSeconds: 30,
    });
    await visas.getVisa();
    const body = JSON.parse(fetchMock.mock.calls[1][1].body);
    const claims = JSON.parse(Buffer.from(body.payload, "base64url").toString("utf8"));
    expect(claims.purpose).toBe("challenge");
  });
});
