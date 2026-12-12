// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DirectAgentPassportUpgrade } from "@/components/DirectAgentPassportUpgrade";
import { KeyImportOnramp } from "@/components/KeyImportOnramp";
import { deriveKeyPair, formatPassportId, ROOT_ALG } from "@/cli/pq-core.mjs";
import { ProviderKeyOnramp } from "@/components/ProviderKeyOnramp";
import { PassportLifecycle } from "@/components/PassportLifecycle";
import { PassportIssuanceModal } from "@/components/PassportIssuanceModal";
import { verifyPassportProof } from "@/lib/auth/passport-proof";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("@/app/dashboard/actions-client", () => ({
  probeProviderKey: async (body: unknown) => (await fetch("/probe", { method: "POST", body: JSON.stringify(body) })).json(),
  completeKeyImport: async (body: unknown) => (await fetch("/provider-attach", { method: "POST", body: JSON.stringify(body) })).json(),
  completeKeyImportDirect: vi.fn(),
  attachAgentPassport: async (...args: unknown[]) => fetch("/attach", { method: "POST", body: JSON.stringify(args) }),
  createAgent: async (body: unknown) => (await fetch("/action", { method: "POST", body: JSON.stringify(body) })).json(),
}));
vi.mock("@/app/dashboard/agents/[id]/passport-actions", () => ({
  rotateAgentPassport: async (...args: unknown[]) => (await fetch("/rotate", { method: "POST", body: JSON.stringify(args) })).json(),
  revokeAgentPass: async (...args: unknown[]) => (await fetch("/revoke-pass", { method: "POST", body: JSON.stringify(args) })).json(),
  setAgentPassportExpiry: vi.fn(),
}));
vi.mock("@/lib/supabase/client", () => ({
  browserClient: () => {
    const query = {
      from: () => query, select: () => query, eq: () => query, in: () => query,
      gt: () => query, order: () => query, limit: () => query, maybeSingle: async () => ({ data: null }),
      channel: () => query, on: () => query, subscribe: () => query, removeChannel: () => undefined,
    };
    return query;
  },
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Uint8Array", new TextEncoder().encode("").constructor);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("issues a PQ passport, reveals its root once, and sends only public material", async () => {
  const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ agentId: "a1", createdAt: "2026-10-02T00:00:00Z" }));
  vi.stubGlobal("fetch", fetchSpy);
  await act(async () => root.render(<PassportIssuanceModal userId="u1" integrations={["generic"]} />));
  await click("Issue passport");
  await type(host.querySelector<HTMLInputElement>('[placeholder="prod-summarizer"]')!, "summarizer");
  await click("Generate & issue");
  const reveal = host.querySelector('[data-state="pq-root-reveal"]');
  expect(reveal, host.querySelector("[role=alert]")?.textContent ?? "").not.toBeNull();
  const secret = reveal!.textContent!.match(/PASSPORT_SECRET='?(pc_slh1_[\w-]{64})/)?.[1];
  expect(secret).toBeDefined();
  expect(host.textContent!.split(secret!)).toHaveLength(2);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await click("Copy passport ID");
  expect(writeText.mock.calls[0]?.[0]).toMatch(/^slh1\./);
  await click("Copy private environment");
  expect(writeText.mock.calls[1]?.[0]).toContain(secret);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const body = String(fetchSpy.mock.calls[0]![1]?.body);
  expect(body).not.toContain(secret!.slice("pc_slh1_".length));
  const { passportPubkey, passportProof } = JSON.parse(body);
  expect(passportPubkey).toMatch(/^slh1\./);
  expect(verifyPassportProof("u1", passportPubkey, passportProof, window.location.origin)).toBe(true);
  await act(async () => host.querySelector<HTMLInputElement>('[data-state="pq-root-reveal"] input[type=checkbox]')!.click());
  await click("Finish later");
  expect(host.textContent).not.toContain(secret);
  expect(host.querySelector('[data-state="pq-root-reveal"]')).toBeNull();
});

it("lists and revokes boarding passes and reveals the replacement root only until Done", async () => {
  const pid = "pass1." + "A".repeat(43);
  const fetchSpy = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, revokedAt: "2099-01-01T12:00:00Z" }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchSpy);
  await act(async () => root.render(<PassportLifecycle agentId="a1" userId="u1" status="active"
    currentPassportId={"slh1." + "A".repeat(43)} previousPassportId={null} previousValidUntil={null}
    expiresAt={null} visaTtlSeconds={300}
    passes={[{ pid, created_at: "2099-01-01T00:00:00Z", exp: "2099-01-02T00:00:00Z", revoked_at: null }]} />));
  expect(host.querySelector('[data-state="pass-active"]')?.textContent).toContain(pid);
  await click("Revoke pass");
  expect(host.querySelector('[data-state="pass-revoked"]')?.textContent).toContain(pid);
  await click("Rotate passport key");
  await click("Rotate now");
  const reveal = host.querySelector('[data-state="new-secret"]')!;
  const secret = reveal.textContent!.match(/pc_slh1_[\w-]{64}/)?.[0];
  expect(secret).toBeDefined();
  expect(host.textContent!.split(secret!)).toHaveLength(2);
  const bodies = fetchSpy.mock.calls.map(([, options]) => String(options?.body));
  expect(bodies).toHaveLength(2);
  expect(bodies.join("")).not.toContain(secret!.slice("pc_slh1_".length));
  const [, passportId, , proof] = JSON.parse(bodies[1]!);
  expect(passportId).toMatch(/^slh1\./);
  expect(verifyPassportProof("u1", passportId, proof, window.location.origin)).toBe(true);
  await act(async () => reveal.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  await click("Done");
  expect(host.textContent).not.toContain(secret);
});

it("checks labelled and bare roots locally and rejects a different or retired key", async () => {
  const fetchSpy = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchSpy);
  const seed = "A".repeat(64);
  const { publicKey, secretKey } = deriveKeyPair(ROOT_ALG, new Uint8Array(48));
  secretKey.fill(0);
  const passportId = formatPassportId(ROOT_ALG, publicKey);
  await act(async () => root.render(<KeyImportOnramp passportId={passportId} />));
  await click("Import a PQ root");
  const input = host.querySelector<HTMLInputElement>('[data-state="pq-root-import"] input[type=password]')!;
  expect(input).not.toBeNull();
  for (const [value, state] of [
    ["A".repeat(43), "retired"],
    ["B".repeat(64), "mismatch"],
    [seed, "matched"],
    ["pc_slh1_" + seed, "matched"],
    [`export PASSPORT_SECRET='pc_slh1_${seed}'`, "matched"],
  ]) {
    await type(input, value!);
    await click("Check passport");
    const result = host.querySelector(`[data-state="${state}"]`);
    expect(result).not.toBeNull();
    if (state === "matched") expect(result!.textContent).toContain(passportId);
    expect(input.value).toBe("");
    expect(host.textContent).not.toContain(value);
  }
  await click("Done");
  expect(host.querySelector('[data-state="pq-root-import"]')).toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("attaches a PQ passport to a Direct Agent and clears the private root after Done", async () => {
  const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchSpy);
  await act(async () => root.render(<DirectAgentPassportUpgrade agentId="a1" agentName="worker" userId="u1" />));
  await click("Add signing passport");
  await click("Generate and attach");
  const reveal = host.querySelector('[data-state="pq-root-reveal"]');
  expect(reveal).not.toBeNull();
  const secret = reveal!.textContent!.match(/PASSPORT_SECRET=(pc_slh1_[\w-]{64})/)?.[1];
  expect(secret).toBeDefined();
  expect(host.textContent!.split(secret!)).toHaveLength(2);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const body = String(fetchSpy.mock.calls[0]![1]?.body);
  expect(body).not.toContain(secret!.slice("pc_slh1_".length));
  const [id, passportId, proof] = JSON.parse(body);
  expect(id).toBe("a1");
  expect(passportId).toMatch(/^slh1\./);
  expect(verifyPassportProof("u1", passportId, proof, window.location.origin)).toBe(true);
  expect(verifyPassportProof("u2", passportId, proof, window.location.origin)).toBe(false);
  await act(async () => reveal!.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  await click("Done");
  expect(host.textContent).not.toContain(secret);
});

it("keeps a labelled root out of the provider probe and sends only the ownership proof when issuing there", async () => {
  const fetchSpy = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, handoff: "handoff", mode: "manual", models: [], modelsTotal: 0 }))
    .mockResolvedValueOnce(Response.json({ agentId: "a1", createdAt: "2026-10-02T00:00:00Z" }));
  vi.stubGlobal("fetch", fetchSpy);
  await act(async () => root.render(<ProviderKeyOnramp userId="u1" integrations={["generic"]} />));
  const field = host.querySelector<HTMLInputElement>("input[type=password]")!;
  await type(field, "pc_slh1_" + "A".repeat(64));
  await click("Detect models");
  expect(fetchSpy).not.toHaveBeenCalled();
  await type(field, "sk-ant-demo-provider-fixture");
  await click("Detect models");
  await type(host.querySelector<HTMLInputElement>('[placeholder="prod-summarizer"]')!, "worker");
  await act(async () => host.querySelectorAll<HTMLInputElement>('[name="worker-credential"]')[1]!.click());
  await click("Store key & issue passport");
  const reveal = host.querySelector('[data-state="pq-root-reveal"]');
  expect(reveal).not.toBeNull();
  const secret = reveal!.textContent!.match(/PASSPORT_SECRET=(pc_slh1_[\w-]{64})/)?.[1];
  expect(secret).toBeDefined();
  expect(host.textContent!.split(secret!)).toHaveLength(2);
  const bodies = fetchSpy.mock.calls.map(([, options]) => String(options?.body));
  expect(bodies).toHaveLength(2);
  expect(bodies.join("")).not.toContain(secret!.slice("pc_slh1_".length));
  const { passportPubkey, passportProof } = JSON.parse(bodies[1]!);
  expect(verifyPassportProof("u1", passportPubkey, passportProof, window.location.origin)).toBe(true);
  await act(async () => reveal!.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  await click("Finish later");
  expect(host.textContent).not.toContain(secret);
});

it("keeps a generated root out of external effects if issuance fails", async () => {
  const rootSeed = "B".repeat(64);
  const bytes = Uint8Array.from(atob(rootSeed), (char) => char.charCodeAt(0));
  const random = vi.spyOn(crypto, "getRandomValues").mockImplementationOnce((target) => {
    (target as Uint8Array).set(bytes);
    return target;
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fetchSpy = vi.fn<typeof fetch>().mockRejectedValue(new Error("Cannot issue this passport."));
  vi.stubGlobal("fetch", fetchSpy);
  try {
    await act(async () => root.render(<PassportIssuanceModal userId="u1" integrations={["generic"]} />));
    await click("Issue passport");
    await type(host.querySelector<HTMLInputElement>('[placeholder="prod-summarizer"]')!, "summarizer");
    await click("Generate & issue");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Cannot issue this passport.");
    expect(host.querySelector('[data-state="pq-root-reveal"]')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![1]?.body)).not.toContain(rootSeed);
    expect(host.textContent).not.toContain(rootSeed);
    expect(JSON.stringify([...errors.mock.calls, ...log.mock.calls])).not.toContain(rootSeed);
  } finally {
    random.mockRestore();
    errors.mockRestore();
    log.mockRestore();
  }
});
