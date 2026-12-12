// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProviderKeyOnramp } from "@/components/ProviderKeyOnramp";

// Owner, 2026-12-10: the first on-ramp step showed claude-haiku-4-5 in "Model to call"
// even after the pasted key was detected as OpenAI. The field starts empty, and what
// the operator types there is the model the next step grants.

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("@/app/dashboard/actions-client", () => ({
  probeProviderKey: async (body: unknown) => (await fetch("/probe", { method: "POST", body: JSON.stringify(body) })).json(),
  completeKeyImport: vi.fn(),
  completeKeyImportDirect: vi.fn(),
  attachAgentPassport: vi.fn(),
  createAgent: vi.fn(),
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function modelToCall() {
  const label = [...host.querySelectorAll("label")].find((item) => item.textContent?.includes("Model to call"));
  return label!.querySelector<HTMLInputElement>("input")!;
}

async function detect() {
  const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Detect models");
  await act(async () => button!.click());
}

it("starts the model to call empty and keeps it empty when the key is detected as another provider", async () => {
  await act(async () => root.render(<ProviderKeyOnramp userId="u1" integrations={["generic"]} />));
  expect(modelToCall().value).toBe("");
  await type(host.querySelector<HTMLInputElement>("input[type=password]")!, "sk-proj-" + "a".repeat(40));
  expect(host.querySelector("select")!.value).toBe("openai");
  expect(modelToCall().value).toBe("");
});

it("stays empty when the provider is chosen by hand", async () => {
  await act(async () => root.render(<ProviderKeyOnramp userId="u1" integrations={["generic"]} />));
  const select = host.querySelector("select")!;
  await act(async () => {
    select.value = "openai";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(modelToCall().value).toBe("");
});

it("grants the model the operator typed on the first step", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ ok: true, handoff: "h", mode: "manual", models: ["gpt-6-luna", "gpt-6"], modelsTotal: 2 }),
  ));
  await act(async () => root.render(<ProviderKeyOnramp userId="u1" integrations={["generic"]} />));
  await type(host.querySelector<HTMLInputElement>("input[type=password]")!, "sk-proj-" + "a".repeat(40));
  await type(modelToCall(), "gpt-6");
  await detect();
  const grant = host.querySelector<HTMLInputElement>('[placeholder="Enter exact model ids"]')!;
  expect(grant.value).toBe("gpt-6");
});
