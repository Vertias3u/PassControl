// Round 4 of the 2.0 security review (Gemini 8, 9): typed refusals, never a coerced value or
// a misleading "retry" answer.
import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519";
import { createAgent, rotatePassport } from "@/lib/fleet";
import { passportProofMessage } from "@/lib/auth/passport-proof";

const KEY = Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(9))).toString("base64url");
const USER = "00000000-0000-4000-8000-0000000000aa";
const AGENT = "00000000-0000-4000-8000-0000000000bb";
const untouched = { from() { throw new Error("database touched before validation"); }, rpc() { throw new Error("rpc"); } } as never;
const holding = (agent: Record<string, unknown>) => ({
  from() {
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: agent, error: null }) };
    return q;
  },
}) as never;

describe("createAgent expiry", () => {
  for (const expiresAt of [["2099-01-01T00:00:00Z"], 2099, { toString: null, valueOf: null }]) {
    it(`refuses a non-string expiry (${JSON.stringify(expiresAt)})`, async () => {
      const r = await createAgent(untouched, USER, { name: "a", passportPubkey: KEY, scopes: [], budget_tokens: null, budget_cents: null, expiresAt } as never);
      expect(r).toMatchObject({ ok: false, status: 422, code: "invalid_request", message: "Invalid expiry date." });
    });
  }
});

describe("rotatePassport", () => {
  it("refuses a non-string key without throwing", async () => {
    await expect(rotatePassport(untouched, USER, AGENT, { toString: null, valueOf: null } as never, 0)).resolves.toMatchObject({ ok: false, status: 422 });
  });
  it("tells a keyless agent to attach a passport instead of answering 'retry'", async () => {
    const r = await rotatePassport(holding({ id: AGENT, status: "active", passport_pubkey: null }), USER, AGENT, KEY, 0, null, Buffer.from(ed25519.sign(passportProofMessage(USER, KEY, "http://localhost:3000"), new Uint8Array(32).fill(9))).toString("base64url"));
    expect(r).toMatchObject({ ok: false, status: 409, code: "no_passport" });
  });
});
