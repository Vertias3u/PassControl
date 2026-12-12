# Vercel AI SDK

Route existing Vercel AI SDK `generateText` calls through PassControl using `@ai-sdk/openai-compatible` without putting a real provider API key in your app.

A runnable Node example lives in [`examples/ai-sdk-starter/`](../../examples/ai-sdk-starter/). It targets the OpenAI-compatible Chat Completions shape, sets `redirect: "error"`, and sets `maxRetries: 0` so refusals are not retried automatically.

## Setup

Requires Node.js 22.12 or newer. Install dependencies inside the example folder:

```bash
cd examples/ai-sdk-starter
npm ci
```

Choose **one** of the two modes (setting both throws in `configFromEnv`):

### Option A: Local Passport sidecar (including the keyless demo)

Start the sidecar on loopback in a first terminal:

```bash
npx passcontrol login
npx passcontrol sidecar
```

In a second terminal, run `npx passcontrol env generic` to get the `PASSCONTROL_SIDECAR_API_KEY` (`pcs_...`), then point the starter at a loopback provider route (for example the keyless `demo` route if enabled on your gateway):

```bash
export PASSCONTROL_SIDECAR_BASE_URL=http://127.0.0.1:8788/api/v1/demo
export PASSCONTROL_SIDECAR_API_KEY=pcs_...
export PASSCONTROL_MODEL=demo-1
```

### Option B: Direct Agent Key

In Control Tower, create a dedicated test agent scoped to one concrete OpenAI-compatible model, store the real provider key in the workspace Vault, and copy the agent's Setup values into `passcontrol.env` (from [`passcontrol.env.example`](../../examples/ai-sdk-starter/passcontrol.env.example)):

```bash
cp passcontrol.env.example passcontrol.env
```

```dotenv
OPENAI_BASE_URL=https://passcontrol.vertias.eu/api/v1/openai/v1
OPENAI_API_KEY=PASTE_YOUR_DIRECT_AGENT_KEY
OPENAI_MODEL=YOUR_ALLOWED_MODEL_ID
```

`configFromEnv` rejects raw provider keys (it requires a `pc_agent_...` Direct Agent Key) and rejects non-gateway URLs. Keep `passcontrol.env` server-side and uncommitted. Direct Agent Keys are lower-assurance bearer credentials; if you need Passport signing, use the local sidecar above or the [Passport SDK](./passport-sdk.md).

## First call

```bash
npm start
```

`first-call.mjs` calls `generateText` through `createOpenAICompatible` and prints the model reply along with the `x-passcontrol-receipt-id` header if one was returned. It exits `0` when allowed, `2` on a PassControl governance refusal, and `1` on other errors.

## What a refusal looks like

When PassControl refuses a call before forwarding it, the gateway returns a JSON body with `error` (and, where applicable, `message` and `dashboard`), an `x-passcontrol-receipt-id` header for governed refusals, and a `retry-after` header (seconds) for timed limits.

Common wire statuses and codes handled in [`examples/ai-sdk-starter/refusal.mjs`](../../examples/ai-sdk-starter/refusal.mjs):

- **HTTP 402 — spending limits and unpriced calls under a dollar limit:** `blocked_budget`, `blocked_budget_period` (includes `retry-after`), `blocked_budget_pause` (includes `retry-after` on periodic limits), `blocked_budget_subagent`, `blocked_budget_delegation`, `blocked_budget_mission`, `blocked_session_cap` (money cap), `unpriced_model`, `unpriced_endpoint`, `unpriced_option`.
- **HTTP 403 — revocation, scope, endpoint, policy, and guards:** `blocked_suspended`, `blocked_scope`, `blocked_endpoint`, `blocked_policy`, `blocked_secret`, `blocked_session_cap` (calls/minutes cap), `delegation_revoked`, `mission_required`, `mission_ended`, `mission_invalid`, `approval_denied`.
  - When a kill switch stops a call, the gateway still answers `403 blocked_suspended` on the wire so callers cannot probe which stop fired; `blocked_killed` is recorded only in the audit log and signed receipt.
- **HTTP 429 — runaway / rate policy refusals:** `blocked_loop` (includes `retry-after`), `blocked_policy` (hourly policy rate limit), `approval_queue_full` (includes `retry-after`).
- **HTTP 400 / 409 — unsupported request features or pending approvals:** `400 server_side_tools_unsupported`, `400 background_not_supported`, `400 model_selection_unsupported`, `409 approval_pending` (includes `retry-after`).

Two errors that are deliberately **not** classified as cap/policy refusals:

- **HTTP 503 `blocked_budget_state`:** the gateway could not verify its own spend state and failed closed; this is an infrastructure fault, not an exhausted budget.
- **HTTP 402 `provider_credit_exhausted`:** the call was permitted and forwarded, and the upstream provider rejected it for credit.

## Verify a receipt

The `x-passcontrol-receipt-id` response header only identifies the recorded call; it is not a signature. To verify the signed receipt:

1. Open **Control Tower → Activity**, locate the call by its receipt ID, and copy the signed receipt JWT into a local file such as `receipt.txt`.
2. Run:

```bash
npm run verify -- receipt.txt
```

To verify against a self-hosted gateway, pass its trusted HTTPS origin as the second argument:

```bash
npm run verify -- receipt.txt https://your-gateway.example
```

[`verify-receipt.mjs`](../../examples/ai-sdk-starter/verify-receipt.mjs) calls `verifyReceipt` from `passcontrol/verify`, verifies the signature against the trusted issuer's certified signing keys, and prints the recorded outcome (`claims.res.status`).
