# PassControl

**An identity and credential gateway for AI agents.** The agent never holds the real
provider key: PassControl authenticates it, checks scope, policy and budget, then injects
the key and forwards the request. Call logs and signed receipts let you inspect what
happened, with [explicit limits on that evidence](#limits-and-security-status).

Use it when you want to give each agent its own permissions, spending allowance and
stop control without copying provider secrets into every tool. Bring your own provider key.

| Start here | Choose it when | You operate |
|---|---|---|
| [Cloud](#cloud) — free beta, open sign-up | You want a managed gateway without running a database or Docker | Your agents and provider account |
| [Self-host](#self-host) — full working core | You want the gateway and provider credentials on infrastructure you control | Gateway, dashboard, Supabase Auth + Vault + database, and Redis |

A **Passport** is an SLH-DSA-SHA2-128s root key (`slh1.` ID) that certifies short-lived
24-hour ML-DSA-44 boarding passes (`pass1.` ID) used to obtain work-visas. A **Direct
Agent Key** is a lower-assurance bearer credential bound to one agent; its calls are
not passport-signed. Both go through gateway controls.

Built by one developer under [Vertias](https://vertias.eu). Early software, **not
independently audited**. Start with a non-critical provider key. Source-available under
[BSL 1.1](./LICENSE), except the Claude Code plugin in
[`plugins/passcontrol/`](./plugins/passcontrol), which is MIT.

## Cloud

[Create a free account](https://passcontrol.vertias.eu/signup). To look around first, try
[the keyless browser sandbox](https://passcontrol.vertias.eu/hijack). The agent’s moves
and replies are scripted; the server checks are real. No signup, no money moves.

Once you have an account, install the CLI with Node/npm and sign in:

```sh
npm install -g passcontrol
passcontrol login
```

Approve only the device code from your own terminal: this grants the machine a workspace
control key. Login creates a Passport locally, registers its public key, and attempts a
keyless governed call and receipt verification. That check needs demo and signing enabled;
it is not a real-provider test.

For a real call, add a provider key in the dashboard, give the agent a matching
provider/model scope and budgets, and follow [the first-call tutorial](./TUTORIAL.md#4-govern-it).
For a static-key client, use **Connect an agent** and copy its generated gateway URL,
Direct Agent Key and concrete model into your client. The provider key stays in Vault.

## Self-host

Already stuck? See [self-host troubleshooting and operations](./docs/self-host.md).

Use **Node 26+**, npm, Git, Docker and the Supabase CLI. The npm package contains the CLI
and compiled SDK; setup obtains the public application source and starts the local stack.

```sh
npm install -g passcontrol
passcontrol setup
```

Setup starts Supabase (Postgres + Auth + Vault) and Redis with a REST adapter, applies
migrations, seeds a local account and opens the dashboard. There are no shared default
credentials. This is a **local development setup**, not a production deployment.

**Updating.** `passcontrol update` updates the CLI and the checkout `setup` made. It shows the
plan first (`--check` stops there), asks once (`--yes` for scripts), then updates an npm global
install of the CLI to the exact version it found and lets the new CLI finish. For the app it
fast-forwards to the public repo's `main`, runs `npm ci`, applies new migrations (listed in the
plan; they only go forward), and restarts the dashboard if it was running. It leaves a checkout
alone, and says why, if it has local changes, has diverged, is not a clone of the public repo,
or was moved since setup (re-running the stack there would start an empty database). npx, pnpm,
yarn, bun and volta installs get the right command printed instead. If an update stops part way,
`passcontrol update --app-only` finishes it.

**Upgrading to 2.0.** Update the CLI with the gateway. When a Passport key is created, rotated or
attached, its proof of ownership now names the PassControl it was made for, and a 2.0 gateway
refuses the older format, so an older CLI cannot add or rotate a Passport. Only a proved key can
sign in: an agent whose Passport never signed in with its own key loses it on upgrade. Re-attach it
by running `passcontrol export`, then `passcontrol import <that file>` on the machine that holds the
private key, or issue the agent a new Passport.

1. **Make a Passport call.** Add a non-critical provider key in **Provider Keys**. Issue a
   Passport with a matching provider/model scope and budgets. Choose the dashboard's
   Sidecar or MCP configuration flow, copy its generated Passport import command into
   your terminal, then paste the one-time secret at the hidden prompt. The command itself
   contains no secret. Follow the generated client configuration and send a small prompt.
   Check the call and budget charge in the dashboard.
2. **Try a Direct Agent Key.** Use **Connect an agent**, select a concrete model within
   scope, and copy the generated gateway URL and reveal-once key into your static-key
   client. Send another prompt and check its authentication method in the call log.
3. **Check the budget.** Lower the test agent's token budget below the next request's
   reservation estimate and retry; expect a budget refusal. Restore the budget afterward.
4. **Check the kill switch.** Arm it in the dashboard and retry; subsequent requests
   should be refused. Disarm it when finished. It cannot cancel a request already upstream.

The Passport import hands browser-issued configuration to the CLI without putting its
secret in shell history. Keep the one-time secret until import succeeds.
[The tutorial](./TUTORIAL.md#3-your-first-governed-call-self-host-path) explains the manual
CLI path; [client options](#connect-a-real-agent) cover SDK, Sidecar and MCP.

## Limits and security status

PassControl is **not independently audited**. No independent audit or production assurance
is implied by the test suite. The public identity API ([below](#check-an-agent-at-your-website))
is versioned `v1`; the workspace control API (`/api/control/v1`) manages your own workspace and
is not a public developer service.

PassControl governs requests routed through it. It cannot prevent an agent from using
another credential or network path, secure a compromised signer, guarantee a provider's
usage report, or make an issuer's assertions independently true. Budget admission reserves
an estimate, not a guaranteed invoice ceiling. Logging and receipt signing are best-effort;
a valid receipt does not prove every call was recorded.

The gateway operator remains trusted: Cloud uses managed server-side Supabase Vault;
self-hosting uses your Vault. The gateway decrypts and injects the provider key. This is
credential isolation, not end-to-end encryption from agent to provider.

Short visas, stop controls, pricing tables and evidence each have further limits below.
Report vulnerabilities through [GitHub private vulnerability reporting](https://github.com/Vertias3u/PassControl/security/advisories/new).
See [SECURITY.md](./SECURITY.md) and [LICENSE](./LICENSE) for security guidance and usage terms.

## Connect a real agent

Use the dashboard's generated provider-native configuration: gateway base URL, Direct
Agent Key and model. Anthropic uses its native base URL and key variables. Never paste
a Passport private key into an API-key field.

To see the whole integration run once, [`examples/direct-key-worker.mjs`](./examples/direct-key-worker.mjs)
is an ordinary OpenAI-SDK worker configured only by the agent's Setup file
(`passcontrol.env`). It makes one governed call and prints its receipt ID, then asks for a
model outside the agent's access and shows PassControl refusing it before the provider.

Add a provider credential in the dashboard and give the agent a concrete model within
its scope and suitable budgets. Choose by what your client supports:

| Client | Integration |
|---|---|
| Static base URL + API key | Dashboard **Connect an agent**: copy its provider-native URL and DAK |
| Your JS/TS code | `PassControl` from `passcontrol/sdk`; [SDK guide](./docs/integrations/passport-sdk.md) |
| Static-key client needing Passport | `passcontrol sidecar`, then `passcontrol env <integration>` |
| MCP client | `passcontrol mcp`; configure as below |
| Coding agent | [Claude Code](./docs/integrations/claude-code.md), [Codex](./docs/integrations/codex.md), [OpenRouter](./docs/integrations/openrouter.md), [Ollama](./docs/integrations/ollama.md) |

Direct Agent Keys point the client at the PassControl gateway origin. Passport Sidecar clients
point at loopback with a provider path (for example `http://127.0.0.1:8788/api/v1/anthropic`) and the sidecar forwards to the gateway.
The sidecar, direct CLI `call`, MCP server, and TypeScript SDK all attach per-request
sender proofs for post-quantum passports, so all of them work when sender proof is required.

For a Passport bridge to Cloud or self-host, start this in one terminal:

```sh
passcontrol sidecar
```

In another terminal, print the client settings:

```sh
passcontrol env hermes
```

For MCP, write client configuration using the global Passport profile, with no secret
in the generated configuration:

```sh
passcontrol configure claude-desktop --write
```

The cursor preset also writes configuration. `passcontrol configure claude-code --write` routes Claude Code's own model calls through the sidecar by merging two env keys and a `PreToolUse` hook into its settings. `passcontrol configure codex --write` does the same for Codex with a profile file of its own, used as `codex --profile passcontrol`.

The sidecar listens on loopback by default and checks the derived `pcs_` sidecar key
printed by `passcontrol env <client>`, then substitutes a visa. Treat access to that local listener as access to the configured agent. It is
not a sandbox against other processes running as you. Its provider CONNECT requests are
refused; use base URLs rather than TLS interception.

To see each call as it happens, run `passcontrol watch` beside the agent (`--port` for a
sidecar that is not on 8788). It is a read-only, full-screen board: one row per call the
sidecar relays, with its time, declared session and sub-agent, model, BOARDED or DENIED
(with the gateway's refusal code), and latency, under the agent's budget. It reads a feed
on the sidecar's own loopback port, held in memory and never written to disk. A call that
does not go through that sidecar is not on it, and the board cannot stop anything.

The accepted presets are defined in [`cli/presets.mjs`](./cli/presets.mjs), including the native Ollama listener. Run `passcontrol env` with an unknown name to print the generated list. Compatibility still depends on the client using
supported paths. [Hermes configuration](./docs/integrations/hermes.md).

## Check an agent at your website

Version 2.0 adds a public identity contract for services that agents visit. An agent mints a
short-lived token for your audience with its Passport; you check it offline against the
issuer's published keys, with no account or API key:

```js
import { verifyAgent } from "passcontrol/verify";

const identity = await verifyAgent(tokenFromAuthorizationHeader, {
  audience: "https://your-service.example",
  pinnedRoots: {
    "https://passcontrol.vertias.eu": "PASTE_INSTANCE_ROOT_THUMBPRINT",
  },
});
```

`verifyAgent` trusts `https://passcontrol.vertias.eu` unless you pass `trustedIssuers`.
Pin the issuer's root thumbprint in `pinnedRoots` to verify post-quantum tokens (or opt in
to `trustOnFirstUse: true` if you accept learning the root from the issuer's anchor). A valid
passport is **not permission**: your service still decides what that identity may do. Agents can
also sign their HTTP requests with Web Bot Auth (`signAgentRequest`). Contract, Python example
and limits: [the public identity API](./docs/public-api-v1.md).

## CLI configuration and key storage

<details>
<summary>Command browser, key custody and Passport import</summary>

Run **`passcontrol`** with no arguments in an interactive terminal to open the command
browser: searchable grouped commands, recent actions, and configuration-aware options.
Use `passcontrol --help` or explicit commands in scripts.

The direct CLI `call` attaches per-request sender proofs for post-quantum passports; real
provider calls need a stored key and matching scope. Key migration moves an existing file key to the OS store.

```sh
passcontrol status
passcontrol call "Say hello"
passcontrol doctor --deep
passcontrol key status
passcontrol key migrate
passcontrol logout
```

The CLI supports macOS Keychain, Linux Secret Service (`secret-tool`), and Windows
DPAPI-backed storage. An OS-backed profile holds a marker instead of the secret.

New Passport keys saved by login, agent create --write, dedicated tool profiles, or
init with a new secret use the OS credential store first, with verified readback.
If the store is unavailable, the CLI saves the key in the private configuration file
and prints how to move it later: `passcontrol key migrate --to os`.
Set `PASSCONTROL_KEY_STORAGE=file` to choose file storage for CI or containers.
Set `PASSCONTROL_KEY_STRICT=1` to require OS storage: file keys, environment secret
overrides, file fallback on read failure, and file writes on creation are refused.
Strict mode takes precedence over the file opt-out. `passcontrol key status` shows
whether strict mode is on. Existing file keys keep working with strict mode off;
upgrading never migrates them silently. Explicit environment secrets still take
precedence when strict mode is off.

Custody shown by the gateway is
**DECLARED evidence**, not proof of storage. The signer still reads key material into
process memory; this is not a non-exportable hardware key.

For a Passport issued in the dashboard for Sidecar or MCP, import it without putting the
one-time secret in shell history:

```bash
passcontrol passport import --global --gateway https://YOUR-PASSCONTROL-HOST --id PUBLIC_PASSPORT_ID
```

The CLI proves the 48-byte SLH-DSA-SHA2-128s root seed (`pc_slh1_…`) matches the `slh1.`
public ID, stores it in macOS Keychain,
Linux Secret Service, or Windows DPAPI, verifies readback, and only then atomically updates the
global profile. Replacement requires `--replace`. The public command contains no secret.

</details>

## Security and protocol reference

<details>
<summary>Authentication, enforcement, budget uncertainty, providers and evidence</summary>

### Request and authentication flow

```text
Direct Agent Key ───────────────────────────────────────────────┐
                                                              v
Passport private key ── signs challenge ──> short-lived visa ──> gateway
  stays client-side                           + request proof     |
                                              when required      |
                 authentication → kill/suspend → scope/policy → budget hold
                                                                 |
                                              Vault key → provider → response
                                                                 |
                                              settlement + best-effort log/receipt
```

A Passport root private key never reaches Cloud or the gateway. It uses an
SLH-DSA-SHA2-128s root (`slh1.` ID, seed printed once as `pc_slh1_…`) to certify a
24-hour ML-DSA-44 boarding pass (`pass1.` ID) that renews silently. The pass signs
challenge bytes locally to mint a work-visa and signs per-request proofs when required.
Ed25519 passports are retired (`426 passport_algorithm_retired`). Visas are HS256 tokens,
normally valid for five minutes (`VISA_TTL_SECONDS`: 300–900 seconds).

| Credential | What the client does | Boundary |
|---|---|---|
| **Direct Agent Key (DAK)** | Sends a named, reveal-once `pc_agent_…` bearer key | Bound to one agent; hash stored server-side, optional expiry, independently revocable. Works with static-key clients. Does not mint visas or authorize control-plane operations. |
| **Passport** | Holds an SLH-DSA-SHA2-128s root that certifies 24-hour ML-DSA-44 boarding passes for challenges and visas | Proves possession at mint. Private key stays in the SDK runtime, CLI, sidecar, or MCP process. |
| **Passport with required sender proof** | Sends a fresh pass-signed proof with each visa-authenticated request | A stolen visa alone is insufficient. The proof binds method, gateway origin/path, time, nonce, and visa hash. |
| **Control key** | Sends `pc_…` to `/api/control/v1` | Manages the workspace; separate from either agent credential. Keep it out of agent integrations. |

Passport sender-proof modes are **off**, **observe**, and **required**. Off ignores
proofs; observe records what would pass without enforcing it; required rejects missing,
invalid, stale, or replayed proofs. Only enforced success is recorded as
`passport_proof_per_request`; observing a valid proof does not upgrade authentication.
The sidecar, direct CLI `call`, MCP server, and TypeScript SDK all attach `X-PassControl-Proof`
for post-quantum passports and work in required mode. Under `LATTICE_SIGNATURES=refuse`,
sender proofs pause and receive `lattice_signatures_refused`.
Proofs do **not** bind the request body or query string and do not attest hardware or
key storage. See [authentication and lifecycle](./DOCUMENTATION.md#passport-lifecycle-and-sender-proof).

Passport expiry and rotation grace are checked at mint, not on every existing visa.
Use suspend/revoke or a kill switch to stop subsequent requests using issued visas;
these controls do not cancel an upstream request already in flight. Public lifecycle
checks and the signed [revocation list](./DOCUMENTATION.md#public-passport-revocation-list)
are separate from signature verification.

### What the gateway enforces

- An allowlist of provider endpoints, plus the agent's provider/model scope.
- Live policy rules: model/endpoint denials, time windows, request limits; optional
  shadow evaluation records candidate decisions without enforcing them.
- Token and cost admission limits through atomic reservations and settlement.
- Platform/tenant kill switches and per-agent suspension/revocation.
- "Ask me first" on service calls: a rule can hold the exact request until the owner
  approves it once, from the dashboard or with Telegram buttons.
- Provider failover within supported request families and each attempt's authorization
  and budget checks; it is not arbitrary API translation. Embeddings never fail over.
- The injected provider key is removed from what comes back: if an upstream echoes it in
  an error body, a JSON answer or an event stream (even split across chunks), the agent
  receives `[REDACTED_PROVIDER_KEY]` instead. For keys of 16+ characters this also covers
  base64 (including inside Basic auth), hex, percent-encoded and reversed copies, and any
  run of 12+ characters of the key's secret part (a key cut in halves or truncated). A key
  streamed back a few characters per event is caught too: for Anthropic Messages, OpenAI
  Chat Completions and OpenAI Responses streams the text is followed the way the client's
  SDK joins it. Ordinary events are not delayed; an event waits only while the text ends
  with the first four or more characters of the key. Not followed: Ollama's native
  (newline-delimited) stream and streamed fields other than text, tool input and thinking,
  which keep the byte-level check.

Passport scopes are snapshots in visas; scope edits can take up to the configured visa
TTL to replace those snapshots. Other live controls have their own cache/invalidation
behavior. Kill-state reads default to fail-open; `KILL_SWITCH_FAIL_CLOSED=true` blocks
on kill/suspend read failure. Required sender-proof replay checks and DAK credential
validation fail closed. Redis persistence and no-eviction configuration matter.

#### Budgets under uncertainty

Admission reserves an **estimate**, not a provider invoice or a guaranteed upper bound.
Concurrent attempts consume reserved headroom. Complete usage settles measured tokens
and table-priced cost; actual usage can exceed the estimate and cap. Anthropic cache
reads/writes count toward token usage as well as their applicable price.

A broken stream, missing usage, or ambiguous dispatch is not assumed free. An uncertain
settlement retains at least the estimate (or higher observed usage); an attempt whose
ending never runs leaves an open hold that does not expire. `may_have_dispatched`
means dispatch permission was claimed, not that billing is proven. Such a hold cannot
be released as `not_spent` through recovery.

An agent can also have a **daily or monthly spend limit** (calendar UTC), checked in the
same reservation as its cumulative caps and refused with `402 blocked_budget_period` and a
`retry-after` to the next reset. A call counts toward the period it finishes in; spend
earlier in the period counts when the limit is set; an attempt that never settles keeps
counting until an operator resolves it. An **output ceiling** (`max_output_tokens` in the
agent's policy) refuses any request whose stated output limit is missing or larger — it is
never rewritten to fit.

Lost or mismatched established budget generations cause `503 blocked_budget_state`,
not a fresh allowance. Recovery is an explicit operator action over retained logs and
adjustments; it cannot reconstruct missing evidence. See [Budget recovery](./docs/budget-recovery.md).

Prices are an in-code estimate table, one row per model, read from each provider's pricing
page. Under a dollar limit, a model with no row is refused `402 unpriced_model`; without one it
is estimated at the provider's highest listed rate. **Custom endpoints are unpriced**, even when the model name
matches: logs mark cost unknown, receipts carry `unp`, and token accounting continues.
They add nothing to an agent's cost budget, and an agent with a dollar limit is refused them
(`402 unpriced_endpoint`): limit those agents by tokens.
Known/table-priced cost, conservative enforced spend, and open holds are different figures.
The dashboard therefore labels the all-time counter **Settled budget charges** and shows its
durable call-attributed charges, separate operator adjustments, any visible difference, and
live open reservations marked **not yet charged**. The call table keeps observed cost and budget
charge in separate columns and can load older durable rows on demand. An unavailable database or
Redis explanation is shown as unavailable, never as zero.

### Supported providers and endpoints

All paths below are relative to `/api/v1/<provider>`. SDK base URLs and aliases are in
[the endpoint reference](./DOCUMENTATION.md#data-plane--proxy-a-model-call).

| Provider ID | Inference | Discovery |
|---|---|---|
| `openai` | Chat Completions, **POST Responses** and **POST Embeddings** | Models list/detail |
| `anthropic` | Messages | Models list/detail |
| `mistral` | OpenAI-compatible Chat Completions and **POST Embeddings** | Models list/detail |
| `groq`, `together` | OpenAI-compatible Chat Completions | Models list/detail |
| `deepseek` | OpenAI-compatible Chat Completions | Not proxied |
| `gemini` | Google's **OpenAI-compatible** Chat Completions | Models list/detail |
| `xai` | **POST Responses** only (legacy Chat Completions refused) | Models list/detail |
| `openrouter` | OpenRouter's Chat Completions, one key for its whole catalog; charged at the cost OpenRouter reports | Models list |
| `azure` | Azure OpenAI v1: Chat Completions, **POST Responses** and **POST Embeddings**, at the resource address stored with the key | Models list |
| `local` | A model server you run (Ollama, LM Studio, vLLM): Chat Completions at the address stored with the credential, self-host only | Models list |

Gemini's native `generateContent` API is not supported. Responses is served for OpenAI,
xAI and Azure; embeddings for OpenAI, Mistral and Azure, and an embeddings call never fails over, because
another model's vectors would not match the ones already stored. Response retrieval/deletion,
files, fine-tuning, batches, and token-counting endpoints are not proxied. OpenAI's priced hosted tools (web search, file search, code interpreter and hosted shell) are
accepted and charged on top of tokens. Unpriced hosted tools and `*-search-preview` models
are refused. Model availability still depends on your provider account.

Custom provider base URLs support compatible deployments such as Ollama, vLLM, or
LiteLLM without adding provider IDs. They require operator opt-in:
`PROVIDER_ENDPOINT_MODE=selfhost` permits HTTP, private addresses, and custom ports;
a comma-separated hostname list permits only listed HTTPS hosts on port 443. Unset/off
refuses custom endpoints. The local stack (`npm run dev:docker`, `passcontrol start`) runs
with `selfhost` unless you set `off`: it is one developer's own gateway, so the person who
sets an endpoint is the person who owns it. A hosted deployment's default stays off. Shape validation is **not full SSRF prevention**: it does not
resolve or pin DNS. Operators must control egress and trust the destination receiving
the provider credential. Upstream redirects are refused, never followed.

### Receipts, statements, and identity evidence

Current **v6** receipts use a root-certified ML-DSA-44 instance key (or a certified
SLH-DSA-SHA2-128s emergency key under `LATTICE_SIGNATURES=refuse`) and cover all five
receipt kinds through `auth.kind`: `passport`, `direct_key`, `delegated`,
`gateway_ending`, and `door_act`. Historical Ed25519 receipt versions remain verifiable:
passport calls (v1), Direct Agent Key calls (v2), delegated worker calls (v3), gateway
endings on the owner's stop (v4, with no passport or agent key), and acts a website
accepted under a Cloud mandate (v5). Pass `--require-post-quantum` to require an
archive-seal proof for Ed25519 receipts. Older verifiers refuse versions newer than they know.

A signed call receipt records the issuer's decision, authentication method, reported
usage/cost, and (when read) a digest of client request bytes. It does not include the
provider response body. Verify it with an explicitly trusted issuer and pinned root thumbprint:

```bash
passcontrol verify receipt "<jws>" --issuer https://your-gateway.example \
  --root-thumbprint "<root-thumbprint>"
```

Hourly SLH-DSA checkpoints commit to sealed v6 receipts so verifiers can report finality
(`pq_final`, `pending`, or `unverified`). The public `/.well-known/jwks.json` publishes
the instance root, certified operational and checkpoint keys, and retained historical keys;
[the hosted receipt verifier](https://passcontrol.vertias.eu/verify/receipt) and
`/verify/receipt` on your deployment check in the visitor's browser. A valid signature proves that key
signed those bytes. It does not prove the issuer is honest, the provider billed that
amount, or all calls were recorded. Logging/signing is best-effort; absent receipts
prove nothing. Retain old public keys and certificates for historical verification when rotating the
instance signer. See [receipt verification and key pinning](./docs/integrations/verify-receipts.md).

**Cloud signed spend statements** commit to a fixed set of receipts using a Merkle root
and link to a preceding statement. Inclusion proofs establish membership in that signed
set. They do not independently audit totals, completeness, or provider invoices. A chain
check needs the relevant earlier statements or a trusted checkpoint. The public self-host
tree ships the format and verification code/page, **not statement production, scheduling,
or statement/proof-serving routes**. See [statement format and limits](./docs/statement-format.md).


![Recorded kill-switch demonstration: subsequent requests are refused](./docs/demo/kill-switch.gif)

The recording illustrates a stop control on successive calls; it does not show cancellation
of an already-dispatched stream.

</details>

## Self-host operations reference

<details>
<summary>Source setup, lifecycle, credential switching and portability</summary>

Both the application and the published CLI package declare **Node 26+** (`package.json`
sets `engines.node` to `>=26`, which the server uses for native ML-DSA and SLH-DSA). Use
`passcontrol setup --no-open` to suppress browser launch. From a source checkout, the equivalent development path is:

```bash
git clone https://github.com/Vertias3u/PassControl.git
cd PassControl
npm ci
npm run dev:stack
npm run dev:docker
```

Local setup starts Supabase (Postgres + Auth + Vault) and Redis with a REST adapter,
applies migrations, and seeds a local account. It writes `.env.docker`; use
`npm run dev:docker` to load it. This is development setup, not a production deployment.
There are no shared default credentials. `passcontrol setup --app-dir <path>` selects a
checkout; `passcontrol unlink` forgets a remembered one.

By default, local lifecycle commands manage `http://localhost:3000` independently from the active
Cloud API gateway. `setup`, `start`, and `restart` verify PassControl at `/api/version` and require
the launcher to remain alive before switching the global active gateway. `status` reports the active
API gateway and CLI-managed local dashboard separately; `open` opens the active gateway. Explicit
loopback ports remain supported, but a portless local URL is rejected instead of becoming port 80.
`--port-offset N` moves the whole local stack, including the dashboard to port `3000 + N`.
For example, `passcontrol setup --port-offset 100` puts the dashboard at `http://localhost:3100`.

Switching from a credentialed remote gateway clears gateway-bound local credentials only—it does
not revoke the remote key or Passport. Interactive use requires a separate confirmation;
noninteractive use requires `--forget-active-credentials`, and `--yes` is not a substitute.
Shell or project-file gateway overrides are refused and named before services start, because a
global write could not override them safely. Clean up any still-active remote identity at its
original gateway.

Self-host is built for one developer on their own machine; this repository does not ship
a production deployment path. To let agents running elsewhere reach PassControl, or to give
passports a verify page anyone can open, use [Cloud](#cloud).

| Boundary | Cloud | Public self-host tree |
|---|---|---|
| Gateway, dashboard, auth, budgets, receipts, SDK | Managed deployment | Included; you operate them |
| Provider credentials and request processing | Managed infrastructure | Your infrastructure and chosen upstreams |
| Passport private key | Client-side | Client-side |
| Signed spend statement issuance/proof service | Hosted capability | Verification and format only |
| Invite workflow, hosted quotas and hosted-site operations | Cloud-specific | Not the hosted service |

Workspace portability: `passcontrol export --out workspace.json` saves configuration;
`passcontrol import workspace.json` previews it before an explicit import. The CLI path
does not migrate provider secrets or manufacture verified owner identity. Treat exports
as sensitive configuration and inspect the result for partial/refused items.

[Release updates](https://passcontrol.vertias.eu/updates) and the
[learning center](https://passcontrol.vertias.eu/learn) are hosted-site resources.

</details>

For the full reference, see [API documentation](./DOCUMENTATION.md).
Contributions: [CONTRIBUTING.md](./CONTRIBUTING.md).
