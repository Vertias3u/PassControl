import assert from "node:assert/strict";
import { PACKAGE_VERSION } from "../../cli/config.mjs";
import { fakeGateway } from "./pq-fake-gateway.mjs";
import { ROOT_ALG, decodeCanonical, parsePassportId, verifySignature } from "../../cli/pq-core.mjs";

const owner = "00000000-0000-4000-8000-000000000001";
const agent = "00000000-0000-4000-8000-000000000002";
const gateway = fakeGateway();
if (process.env.PC_TEST_NODE_VERSION) {
  Object.defineProperty(process.versions, "node", { value: process.env.PC_TEST_NODE_VERSION });
}
const data = (body) => Response.json({ data: body });

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { pathname, origin } = new URL(request.url);
  const rotating = /^\/api\/control\/v1\/agents\/[^/]+\/rotate$/.test(pathname);
  if (rotating || (pathname === "/api/control/v1/agents" && request.method === "POST")) {
    const { name, passportPubkey, passportProof } = await request.json();
    const key = parsePassportId(passportPubkey);
    const message = new TextEncoder().encode(`passcontrol:passport-proof:v2\n${origin}\n${owner}\n${passportPubkey}`);
    assert.ok(verifySignature(ROOT_ALG, key, message, decodeCanonical(passportProof)), "Expected a PQ ownership proof");
    return data(rotating ? { previous_valid_until: "2026-09-01T00:00:00.000Z" } : { id: agent, name });
  }
  switch (pathname) {
    case "/api/auth/device/start":
      return Response.json({ device_code: "device", user_code: "ABCD5678", interval: 0 });
    case "/api/auth/device/token":
      return Response.json({ api_key: "pc_fake", user_id: owner });
    case "/api/control/v1/account":
      return data({ user_id: owner });
    case "/api/control/v1/agents":
      return data([]);
    case "/api/control/v1/keys/self/downgrade":
    case "/api/control/v1/keys/self/revoke":
      return data({});
    case "/api/version":
      return Response.json({ version: PACKAGE_VERSION });
    case "/api/health":
      return Response.json({ ok: true });
    default:
      if (/^\/api\/(?:auth\/(?:passes|challenge)|v1\/)/.test(pathname)) {
        return gateway.transport(request);
      }
      return Response.json({ error: "not_found" }, { status: 404 });
  }
};
