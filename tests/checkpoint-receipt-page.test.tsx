// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReceiptVerifier } from "@/components/ReceiptVerifier";

vi.hoisted(() => {
  globalThis.Uint8Array = new TextEncoder().encode("").constructor as Uint8ArrayConstructor;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const fixture = JSON.parse(readFileSync("tests/fixtures/checkpoints.json", "utf8"));

it("shows pending before sealing and post-quantum final after verifying inclusion", async () => {
  let sealed = false;
  const { issuer, jwks, jti, inclusion, checkpoints, previous, pin, receipt } = fixture;
  const fetch = vi.fn(async (url: string) => {
    if (url === issuer + "/.well-known/jwks.json") return Response.json(jwks);
    if (url === issuer + `/api/public/v1/receipts/${jti}/inclusion`) {
      return sealed ? Response.json(inclusion) : Response.json({ error: { code: "pending" } }, { status: 404 });
    }
    if (url.startsWith(issuer + "/api/public/v1/checkpoints?")) return Response.json({ checkpoints: [], next_after: null });
    if (url === issuer + "/api/public/v1/checkpoints/1") return Response.json({ seq: 1, jws: checkpoints.sealed });
    if (url === issuer + "/api/public/v1/checkpoints/0") return Response.json({ seq: 0, jws: previous });
    throw new Error("unexpected lookup");
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  render(<ReceiptVerifier localIssuer={issuer} localRootThumbprint={pin} />);
  fireEvent.change(screen.getByLabelText("Signed receipt"), { target: { value: receipt } });
  const button = screen.getByRole("button", { name: "Verify receipt" });
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByText(/sealing within the hour/i).getAttribute("data-state")).toBe("pending"));

  sealed = true;
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByText(/post-quantum final/i).getAttribute("data-state")).toBe("pq-final"));
  expect(screen.queryByText(/sealing within the hour/i)).toBeNull();
  expect(fetch.mock.calls.every(([url]) => !url.includes(receipt))).toBe(true);
});
