# Example agents for PassControl

Configured example scripts to exercise PassControl end-to-end (you don't have to own a
real agent — these *are* the example agents). Self-contained `.mjs`, run with plain
`node`; they use the same flows the SDK wraps (`../sdk/`).

**Start here:** `direct-key-worker.mjs` is the canonical integration — an existing worker
that uses the official OpenAI SDK, changed only by the two variables the dashboard's agent
Setup page gives you. See [the section below](#the-canonical-integration-a-direct-agent-key-worker).

| Script | Plane | What it does |
|---|---|---|
| `direct-key-worker.mjs` | data | **The canonical integration.** The OpenAI SDK with a Direct Agent Key: one governed call (prints the receipt ID), then one model outside the agent's access, refused by PassControl before it reaches the provider. |
| `starter-agent.mjs` | data | A real **tool-using loop** (think → call tool → think) run through the gateway — the "be user #1" demo. Every model round-trip is proxied and attempts to record audit evidence. |
| `chat-agent.mjs` | data | Minimal: signs a challenge → mints a visa → calls a model **through the gateway**. Attempts to record real call + spend evidence. |
| `visa-sidecar.mjs` | data | A local reverse proxy that mints/refreshes the visa for you — makes PassControl **drop-in for any agent that wants a static key** (OpenHands, Aider, Cline, …), no SDK required. |
| `fleet-admin.mjs` | control | Drives `/api/control/v1` with a `pc_` API key: list/create/suspend/revoke agents, read spend/audit, toggle kill switch. |

## The canonical integration: a Direct Agent Key worker

1. In the dashboard, connect an agent (a Direct Agent Key is the default) and store the key
   when it is shown once.
2. Open the agent's **Setup**, copy the OpenAI-compatible configuration, save it as
   `passcontrol.env`, and replace the placeholder with your key.
3. From this checkout (`npm ci` installs the `openai` package):

```bash
set -a; . ./passcontrol.env; set +a
node examples/direct-key-worker.mjs
```

It prints what actually came back for each call: *allowed and forwarded* with the
provider-reported usage and a receipt ID, then *refused by PassControl — HTTP 403
blocked_scope* for `REFUSAL_MODEL` (default `passcontrol-refusal-demo`). If the agent's access
admits that model — a wildcard grant, say — it says so instead of claiming a refusal, and a
provider error is reported as the provider's, not PassControl's. It exits 0 only for the
expected pair. The key is never printed, and the SDK's automatic retries are off so each line
is exactly one governed call.

For native Anthropic, use the Anthropic SDK variant on the same Setup page.

## Product CLI

Install the CLI globally (`npm install -g passcontrol`) and drive everything with `passcontrol`:

On Windows, run these shell commands in PowerShell. Replace placeholders before running.

```bash
passcontrol status
passcontrol init
passcontrol call "Say hi in 3 words"
passcontrol mcp
passcontrol sidecar
passcontrol env openhands
passcontrol spend
passcontrol audit
passcontrol logs
```

> From a source checkout without the global install, every `passcontrol <cmd>` here is
> `npm run cli -- <cmd>`.

The scripts below remain useful as tiny, readable demos of what the CLI is doing.

## One-time local config

Create one local config file instead of pasting env vars into every command:

```bash
passcontrol init
# or: cp .passcontrol.example .passcontrol
# Fill PASSCONTROL_GATEWAY, then add PASSPORT_ID (slh1.…) / PASSPORT_SECRET (pc_slh1_…) and/or PASSCONTROL_API_KEY.
```

The CLI/examples load the nearest `.passcontrol` from your current directory or a parent
directory. A global profile from `passcontrol init --global` also works. Real
environment variables always win. For a one-off model override, set `MODEL` in your shell environment before running:

```bash
node examples/chat-agent.mjs "Say hi"
```

If config is missing, the CLI and scripts print a one-line fix.

## Using PassControl from an MCP client

Claude Desktop, Cursor, and Claude Code can use PassControl's governed `chat`,
`list_models` and `budget` tools (plus `sign_door_request` for Cloud mandates) without receiving a provider key or passport secret:

```bash
passcontrol init --global
passcontrol configure claude-desktop --write   # use `cursor` for Cursor
claude mcp add --scope user passcontrol -- passcontrol mcp
# Model routing: passcontrol configure claude-code --write
```

Restart the client. Its config contains only absolute launch paths; the passport is resolved from
the global profile or OS credential store, and model calls still traverse the gateway's scope, budget,
audit, and kill-switch enforcement.

## Using PassControl with a third-party agent (the visa sidecar)

Most agents (OpenHands, Aider, Cline, Continue…) expect a **static** API key + base URL —
but a PassControl visa expires in 5 minutes, and those agents won't refresh it. The
**visa sidecar** bridges that: it holds your passport, mints + refreshes the visa in the
background, and injects it into every request it forwards to the gateway.

```bash
# 1. Start the gateway (npm run dev:docker) and issue a passport in the dashboard.
# 2. Put that passport in .passcontrol, then run:
passcontrol sidecar
#    → listening on http://127.0.0.1:8788, forwarding to the gateway with a fresh visa

# Optional: print copy/paste settings for common agents.
passcontrol env openhands
passcontrol env aider
passcontrol env cline
passcontrol env continue
passcontrol env litellm
```

Then point your agent at the sidecar exactly as you'd point it at the gateway, with the
API key set to the derived `pcs_` sidecar key printed by `passcontrol env <client>`:

- **OpenHands / LiteLLM:** base URL `http://127.0.0.1:8788/api/v1/anthropic` (or
  `/api/v1/openai`), API key = the `pcs_` sidecar key printed by `passcontrol env openhands`, model within the passport's scope.
- **Aider:** use the OpenAI-compatible preset (`OPENAI_API_BASE`, `OPENAI_API_KEY`,
  `AIDER_MODEL`) printed by `passcontrol env aider`.
- **Cline / Continue:** use their OpenAI-compatible/custom provider UI with the sidecar base
  URL and the `pcs_` sidecar key printed by `passcontrol env <client>`. The Continue preset prints connection fields without selecting a request API; OpenAI POST `/responses` is also
  supported by the gateway.

The agent never holds a real key *or* a visa — the sidecar owns the visa, the gateway owns
the provider key. Make sure the passport's **scope** covers the model the agent calls and
give it a **budget** so you can watch PassControl govern a real agent.

## Prereqs
- The gateway running (`npm run dev:docker` for the local stack, or `npm run dev` for your
  own `.env.local`) or deployed — set `PASSCONTROL_GATEWAY`.
- A **provider key** added in the dashboard (so the proxy has a real key to inject).
- A **write-scoped API key** (dashboard → API keys) for `fleet-admin.mjs`.
- A local `.passcontrol` copied from `.passcontrol.example`, or equivalent env vars.

## Typical test loop
```bash
passcontrol init
# Fill PASSCONTROL_GATEWAY and PASSCONTROL_API_KEY first.

# 1. Mint a test agent (prints its passport ONCE)
passcontrol agent create test-bot
#   → paste the printed PASSPORT_ID (slh1.…) / PASSPORT_SECRET (pc_slh1_…) into .passcontrol

# 2. Have that agent call a model through the gateway
passcontrol call "Say hi in 3 words"

# 3. See the effect
passcontrol spend
passcontrol logs --limit 10
passcontrol audit --limit 10

# 4. Kill-switch drill
passcontrol agent suspend "AGENT_ID"   # next call → 403
passcontrol agent resume "AGENT_ID"
```

## Notes
- The passport **private key never leaves the process** — `chat-agent.mjs` only signs
  challenges locally; `fleet-admin.mjs create` generates the keypair and sends only the
  public key.
- Keys/secrets are read from env or `.passcontrol`. The real `.passcontrol` file is
  gitignored; only `.passcontrol.example` is meant to ship. These scripts are test tooling,
  not part of the app build or test suite.


The sidecar, direct CLI `call`, MCP server, TypeScript SDK, and post-quantum example
scripts (`chat-agent.mjs`, `starter-agent.mjs`) all attach per-request sender proofs
(`X-PassControl-Proof`) and work in required mode. Supported gateway providers include Gemini via its
OpenAI-compatible API. Logs/receipts are best-effort and budgets reserve estimates;
see [the behavior reference](../DOCUMENTATION.md) for uncertainty and recovery.

## Mandate shop

Mandate issuance, the live mandate check endpoint and agent-token `mnd` claims are
PassControl Cloud features. `PASSCONTROL_ISSUER` must point at a Cloud issuer, such
as `https://passcontrol.vertias.eu`. `shop-door.mjs` shows how any website verifies
a Cloud agent's mandate; verification remains public.

`shop-door.mjs` is a small Node HTTP door with one demo notebook. It verifies the
passport signature, then calls `checkMandate` from `passcontrol/verify` with the
operation's EUR minor units and `commit: true`. `shop-agent.mjs` gets a door pass
and sends two signed requests: €49.99 returns `inside` with a reservation receipt;
€20 then returns `outside` / `total` under a fresh €50 total allowance.

In this checkout, run `npm run build:cli` once to compile the package. Copied
examples use the installed `passcontrol` package exposing these helpers. Configure the
agent's passport through [the shared config](#one-time-local-config), and set
`PASSCONTROL_ISSUER` to your trusted bare HTTPS Cloud issuer and `SHOP_ORIGIN` to the
shop's public HTTPS origin. Put the shop's loopback HTTP listener (port 3001 by
default, or `PORT`) behind HTTPS at that origin. The passport needs an already
approved, active public mandate naming that exact origin, act `buy`, EUR 5000 per
act and total, and an expiry such as Friday 23:59. Use an unused allowance for the
walk-through; these examples do not create or approve mandates.

Run in separate terminals from this checkout:

```bash
node examples/shop-door.mjs
node examples/shop-agent.mjs
```

The example makes no payment, charges no card, and fulfils no order. A receipt
attests the issuer's reservation or refusal. The shop decides whether to act.
Body bytes are unsigned; this demo derives the amount from the signed URL.
`examples/door.mjs` remains the passport-only example.

This is a single-process, low-volume demo: `MemorySeenNonce` refuses nonce reuse.
A bounded list of exact successful proofs permits retries until signature expiry;
each retry verifies again and makes a live check, so stops still take priority.
The issuer returns the saved receipt without counting twice. A full retry list
fails closed for uncached retries. Production doors need shared nonce and
idempotency storage and their own fulfilment policy.
