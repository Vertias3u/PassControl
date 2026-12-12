import { expect, it } from "vitest";
import { verifyDelegationChainFromDirectory } from "@/sdk/verify";
import { PassControl } from "@/sdk/passcontrol";
import { fakeGateway, memoryPassStore, pqPassport } from "./support/pq-fake-gateway.mjs";

it("signs a delegation and exchanges it with the worker's own boarding pass", async () => {
  const gateway = "https://gateway.example";
  const root = pqPassport(new Uint8Array(48).fill(17));
  const worker = pqPassport(new Uint8Array(48).fill(18));
  const fake = fakeGateway({ door: { id: "33333333-3333-4333-8333-333333333333" } });
  const agent = new PassControl({ gateway, ...root, fetch: fake.transport, passStore: memoryPassStore() });
  const result = await agent.delegate({ workerPublicKey: worker.passportId,
    scope: [{ provider: "openai", models: ["gpt-4o"] }], capMicrocents: 0, ttlSeconds: 30 });
  expect(await verifyDelegationChainFromDirectory({
    chain: result.chain, issuer: gateway, rootPassportId: root.passportId,
  }, { fetch: fake.transport, trustOnFirstUse: true })).toMatchObject({ ok: true });
  const client = PassControl.fromDelegation({
    gateway, workerPrivateKey: worker.passportSecret, chain: result.chain,
    fetch: fake.transport, passStore: memoryPassStore(),
  });
  const response = await client.fetch(gateway + "/api/v1/openai/chat/completions");
  expect(response.status).toBe(200);
  expect(fake.registrations.map((pass: { sub: string }) => pass.sub)).toEqual([root.passportId, worker.passportId]);
  expect(fake.delegations).toHaveLength(1);
  expect(fake.logins).toHaveLength(0);
}, 25_000);
