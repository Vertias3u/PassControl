// PassControl — STARTER AGENT (be user #1).
//
// A real tool-using agent: it mints a visa, then runs a think→call-tool→think loop
// THROUGH your gateway. Every model round-trip is a proxied call, so you can watch
// the audit log fill, budget burn, and (if you arm it) the kill switch bite — i.e.
// you get to *experience* the product the way your users will.
//
// Run (after: provider key added in the dashboard + a passport issued):
//   cp .passcontrol.example .passcontrol   # fill PASSPORT_ID/PASSPORT_SECRET
//   node examples/starter-agent.mjs
//
// Get PASSPORT_ID/SECRET from the dashboard "Issue passport" modal, or:
//   node examples/fleet-admin.mjs create my-first-agent
import { createFilePassStore } from "../cli/pass-store.mjs";
import { createPqVisaClient } from "../cli/pq-visa-client.mjs";
import { config, fail, formatProxyError, ok, requirePassport, resolveModel, step } from "./_config.mjs";

const GATEWAY = config.gateway;
const { passportId: PASSPORT_ID, passportSecret: PASSPORT_SECRET } = requirePassport();
const MODEL = resolveModel("anthropic");
const MAX_TURNS = 6;

// ── 1. Register a boarding pass and mint a work visa on demand ───────────────
const visas = createPqVisaClient({
  origin: GATEWAY, passportId: PASSPORT_ID, passportSecret: PASSPORT_SECRET, fetch, passStore: createFilePassStore(),
});

// ── 2. The agent's tools (run locally; the model decides when to call them) ───
const tools = [
  {
    name: "get_weather",
    description: "Get the current weather for a city.",
    input_schema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
  {
    name: "calculate",
    description: "Evaluate a basic arithmetic expression, e.g. '240 * 0.18'.",
    input_schema: {
      type: "object",
      properties: { expression: { type: "string" } },
      required: ["expression"],
    },
  },
];

function runTool(name, input) {
  if (name === "get_weather") {
    // Mock — a real agent would hit a weather API here.
    const temps = { sofia: "21°C, clear", london: "13°C, drizzle", tokyo: "26°C, humid" };
    return temps[String(input.city ?? "").toLowerCase()] ?? "18°C, partly cloudy";
  }
  if (name === "calculate") {
    const expr = String(input.expression ?? "");
    if (!/^[0-9+\-*/(). %]+$/.test(expr)) return "refused: unsafe expression";
    try {
      // eslint-disable-next-line no-new-func
      const result = Function(`"use strict"; return (${expr.replace(/%/g, "/100")})`)();
      // Trim binary-float noise (43.199999999999996 -> 43.2) without forcing decimals.
      return typeof result === "number" ? String(Math.round(result * 1e6) / 1e6) : String(result);
    } catch {
      return "error: could not evaluate";
    }
  }
  return "unknown tool";
}

// ── 3. Call the model THROUGH PassControl (visa as the key) ───────────────────
async function callModel(messages) {
  const url = `${GATEWAY}/api/v1/anthropic/v1/messages`;
  const res = await visas.fetchWithVisa(visa => fetch(url, {
    method: "POST", redirect: "error",
    headers: {
      "content-type": "application/json", authorization: `Bearer ${visa}`,
      "x-passcontrol-proof": visas.createProof(visa, "POST", url),
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 512, tools, messages }),
  }));
  if (!res.ok) throw new Error(formatProxyError(res.status, await res.text()));
  return res.json();
}

// ── 4. The agent loop: think → (maybe) call tools → think → … → answer ────────
async function main() {
  step(`PassControl starter agent -> ${MODEL} via ${GATEWAY}\n`);
  await visas.getVisa();
  ok("visa minted\n");

  const messages = [
    {
      role: "user",
      content:
        "You are a helpful assistant with tools. What's the weather in Sofia, and what's an 18% tip on a 240 lev bill? Use your tools, then give one short summary.",
    },
  ];

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    const reply = await callModel(messages);
    const content = reply.content ?? [];
    const toolUses = content.filter((b) => b.type === "tool_use");
    const text = content.filter((b) => b.type === "text").map((b) => b.text).join("");

    // A turn that did not finish is not "finished": newer models can decline a
    // request (HTTP 200, stop_reason "refusal"), and their thinking counts toward
    // max_tokens, so a turn can end on the cap before writing any text.
    if (reply.stop_reason === "refusal") {
      throw new Error(`refused: the model declined this request (${reply.stop_details?.category ?? "no category given"}). Try a different prompt.`);
    }
    if (reply.stop_reason === "max_tokens") {
      throw new Error("truncated: the reply reached max_tokens before it finished (thinking counts toward it). Raise max_tokens or lower the effort level.");
    }
    if (reply.stop_reason !== "tool_use" && !text) {
      throw new Error("empty reply: the model ended its turn with no text and no tool call.");
    }

    messages.push({ role: "assistant", content });
    if (text) step(`assistant: ${text}\n`);

    if (reply.stop_reason !== "tool_use" || toolUses.length === 0) {
      ok("agent finished.");
      break;
    }

    const results = [];
    for (const tu of toolUses) {
      const out = runTool(tu.name, tu.input);
      step(`tool ${tu.name}(${JSON.stringify(tu.input)}) -> ${out}`);
      results.push({ type: "tool_result", tool_use_id: tu.id, content: out });
    }
    console.log("");
    messages.push({ role: "user", content: results });
  }

  console.log("\nNow open the dashboard — you should see the audit rows + spend from this run.");
  console.log("Try it again after arming the kill switch (fleet-admin.mjs kill on) to watch it get blocked.");
}

main().catch((e) => {
  console.error("");
  fail(e.message);
  process.exit(1);
});
