// PassControl test agent — DATA PLANE.
//
// Exercises the full agent path end-to-end: signs a challenge with its boarding pass,
// mints a short-lived visa, then calls a model THROUGH the gateway (which injects
// the real provider key and logs the call). Use this to generate real audit/spend
// rows and confirm the proxy works.
//
// Run:
//   cp .passcontrol.example .passcontrol   # fill PASSPORT_ID/PASSPORT_SECRET
//   node examples/chat-agent.mjs "Say hello in 3 words"
//
// Optional env: PROVIDER=anthropic|openai  MODEL=...  (sensible defaults below).
// Get a PASSPORT_ID/SECRET from the dashboard "Issue passport" modal (the private
// key is shown once), or mint one with fleet-admin.mjs `create`.
import { createFilePassStore } from "../cli/pass-store.mjs";
import { createPqVisaClient } from "../cli/pq-visa-client.mjs";
import { config, fail, formatProxyError, ok, requirePassport, resolveModel, step } from "./_config.mjs";

const GATEWAY = config.gateway;
const { passportId: PASSPORT_ID, passportSecret: PASSPORT_SECRET } = requirePassport();
const PROVIDER = config.provider;
const MODEL = resolveModel(PROVIDER);
const PROMPT = process.argv.slice(2).join(" ") || process.env.PROMPT || "Say hello in exactly 3 words.";

const visas = createPqVisaClient({
  origin: GATEWAY, passportId: PASSPORT_ID, passportSecret: PASSPORT_SECRET, fetch, passStore: createFilePassStore(),
});

function buildRequest() {
  if (PROVIDER === "openai") {
    return {
      path: "v1/chat/completions",
      body: { model: MODEL, stream: true, messages: [{ role: "user", content: PROMPT }] },
    };
  }
  return {
    path: "v1/messages",
    body: { model: MODEL, max_tokens: 128, stream: true, messages: [{ role: "user", content: PROMPT }] },
  };
}

// Pull the human-readable text out of either provider's SSE stream.
function extractDelta(json) {
  return (
    json?.delta?.text ?? // anthropic content_block_delta
    json?.choices?.[0]?.delta?.content ?? // openai
    ""
  );
}

async function main() {
  step(`${PROVIDER}/${MODEL} via ${GATEWAY}`);
  step(`prompt: ${PROMPT}\n`);
  const { path, body } = buildRequest();

  const url = `${GATEWAY}/api/v1/${PROVIDER}/${path}`;
  const res = await visas.fetchWithVisa(visa => fetch(url, {
    method: "POST", redirect: "error",
    headers: {
      "content-type": "application/json", authorization: `Bearer ${visa}`,
      "x-passcontrol-proof": visas.createProof(visa, "POST", url),
    },
    body: JSON.stringify(body),
  }));
  if (!res.ok) {
    throw new Error(formatProxyError(res.status, await res.text()));
  }

  process.stdout.write("\nresponse: ");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let stopReason = null;
  let wrote = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const m = line.match(/^data:\s*(.*)$/);
      if (!m || m[1] === "[DONE]") continue;
      try {
        const json = JSON.parse(m[1]);
        if (json?.type === "message_delta" && json.delta?.stop_reason) stopReason = json.delta.stop_reason;
        const delta = extractDelta(json);
        wrote += delta.length;
        process.stdout.write(delta);
      } catch {
        /* keep-alive / non-JSON line */
      }
    }
  }
  console.log("");
  // Newer models can decline (stop_reason "refusal") and their thinking counts
  // toward max_tokens, so a stream can end with no answer: say so, not "done".
  if (stopReason === "refusal") throw new Error("refused: the model declined this request. Try a different prompt.");
  if (stopReason === "max_tokens") throw new Error("truncated: the reply reached max_tokens before it finished (thinking counts toward it).");
  if (wrote === 0) throw new Error("empty reply: the stream carried no text.");
  ok("done - check the dashboard audit log + spend for this call.");
}

main().catch((e) => {
  fail(e.message);
  process.exit(1);
});
