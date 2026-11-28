import { expect, it } from "vitest";
import { mandateIntentValue, MANDATE_INTENT_HEADER } from "@/sdk/verify";
import type { SeenNonce, MandateIntent } from "@/sdk/verify";

it("the verify entry types a custom nonce store and serializes mandate intent", async () => {
  const keys = new Set<string>();
  const store: SeenNonce = { claim(key, expiresAt, passport) {
    if (expiresAt <= Date.now() / 1000 || passport !== "passport" || keys.has(key)) return false;
    keys.add(key);
    return true;
  } };
  expect(await store.claim("issuer|passport|nonce", Date.now() / 1000 + 60, "passport")).toBe(true);
  expect(await store.claim("issuer|passport|nonce", Date.now() / 1000 + 60, "passport")).toBe(false);
  const intent: MandateIntent = { id: "mandate", act: "buy", amount: { value: 100, currency: "EUR" }, commit: true };
  expect(MANDATE_INTENT_HEADER).toBe("passcontrol-act");
  expect(JSON.parse(Buffer.from(mandateIntentValue(intent), "base64url").toString())).toEqual(intent);
});
