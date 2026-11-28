# Passport SDK

`passcontrol/verify` exports the `SeenNonce` type for custom nonce stores and the `MandateIntent` type, `mandateIntentValue` helper and `MANDATE_INTENT_HEADER` constant for canonical mandate intent headers.

Use this path when you control JavaScript or TypeScript application code — it needs no local
process at all.

If an application accepts only a base URL and static API key, it cannot sign a challenge, so it
has two options: a **Cloud Direct Agent Key** (simplest, lower-assurance bearer possession) or the
**passport connector** (`passcontrol sidecar`), which signs on its behalf. The connector is not
self-hosting and works against Cloud — it is one local process, and the SDK remains the default
Cloud path only because it needs none.

## What stays where

- PassControl Cloud stores the real provider credential server-side.
- Your agent runtime stores `PASSPORT_SECRET` and signs challenges locally.
- Cloud receives a public Passport ID, signed challenge and short-lived visa. It never receives
  the private passport key.
- Every provider call still goes to `https://passcontrol.vertias.eu/api/v1/<provider>/...`.

For self-hosting, replace that origin with your own PassControl gateway. The dashboard asks you
to choose SDK, Sidecar/static-key tool, or MCP before issuance and shows only that path's setup.
Its generated SDK install command derives `passcontrol@^<current release>` from the application
version, so the instructions and shipped package do not carry separate version literals.

Do not put `PASSPORT_SECRET` in source control, logs, browser bundles or public environment
variables such as `NEXT_PUBLIC_*` or `VITE_*`.

## `PASSCONTROL_GATEWAY` must be a bare origin

Scheme + host + optional port — no path, query, fragment or embedded credentials — and HTTPS
unless the host is loopback (`localhost`, `127.0.0.1`, `[::1]`), where plain HTTP is accepted for
local development. Anything else throws at construction, before any network access.

For Cloud that is simply `https://passcontrol.vertias.eu`. Self-hosters should know it rules out
plain HTTP on a non-loopback host — a Compose service name such as `http://passcontrol:3000`,
`http://host.docker.internal:3000`, or a LAN address — and rules out a gateway served under a
sub-path. Front the deployment with TLS or reach it over a loopback port-forward.

The SDK validates the initial request destination, refusing another origin or a
non-`/api/v1/*` path. Redirect handling is a separate limitation described below. A gateway value that was loose about scheme or
path would weaken the pin it defines.

## OpenAI and OpenAI-compatible providers

```bash
npm install passcontrol openai
```

```ts
import OpenAI from "openai";
import { PassControl } from "passcontrol/sdk";

const passcontrol = new PassControl({
  gateway: process.env.PASSCONTROL_GATEWAY!,
  passportId: process.env.PASSPORT_ID!,
  passportSecret: process.env.PASSPORT_SECRET!,
});

const client = new OpenAI(passcontrol.clientOptions("openai"));
const response = await client.chat.completions.create({
  model: process.env.PASSCONTROL_MODEL!,
  messages: [{ role: "user", content: "Reply with: PassControl connected" }],
});
```

The same wrapper supports the providers in `OPENAI_SHAPE_PROVIDERS` in
[`cli/config.mjs`](../../cli/config.mjs) by changing the literal passed to `clientOptions`. The request remains in the OpenAI chat-completions shape.

## Anthropic

```bash
npm install passcontrol @anthropic-ai/sdk
```

```ts
import Anthropic from "@anthropic-ai/sdk";
import { PassControl } from "passcontrol/sdk";

const passcontrol = new PassControl({
  gateway: process.env.PASSCONTROL_GATEWAY!,
  passportId: process.env.PASSPORT_ID!,
  passportSecret: process.env.PASSPORT_SECRET!,
});

const client = new Anthropic(passcontrol.clientOptions("anthropic"));
const response = await client.messages.create({
  model: process.env.PASSCONTROL_MODEL!,
  max_tokens: 32,
  messages: [{ role: "user", content: "Reply with: PassControl connected" }],
});
```

## Model patterns are not model IDs

An allowed pattern such as `claude-*` is an authorization rule. It permits matching models but
is not a model ID Anthropic can call. `PASSCONTROL_MODEL` must contain one concrete provider model
ID covered by the passport's allowed patterns.

## Proof

A successful call attempts to persist an append-only `agent_logs` row with
`auth_method=passport` and `status=ok`; asynchronous logging can fail. A receipt is called signed only when that stored row
contains the receipt. A failed challenge occurs before a tenant call row can be written.

### What that row proves, exactly

Authentication is two steps, and they are separate events:

1. **Challenge / mint.** The passport private key signs a canonical payload; the gateway verifies
   that Ed25519 signature, burns a single-use nonce, and issues a short-lived HS256 work visa.
2. **Provider call.** The request presents that visa. The gateway verifies the visa — a reusable
   bearer token until it expires — and checks kill state, scope and budget. This SDK does not attach an Ed25519 request proof on this step; the gateway can
   enforce one when a proof-capable client supplies it.

So a stored `auth_method=passport` row proves the call **used a passport-derived visa**, and
therefore that a challenge signature was verified earlier when that visa was minted. It does not
prove the private key signed that particular provider request; a still-valid visa presented by
anyone who obtained it would produce the same row. That is why the dashboard says *Passport visa
accepted* rather than *Passport signature accepted*, and why visa lifetime is the window that
matters when a passport is compromised — suspend the agent to cut an issued visa short.

The **signed receipt** on the row is a third, different signature: the PassControl deployment
signs the receipt over the decision it recorded. It is evidence about the gateway's record, not
about the agent's passport, and the two must not be read as the same claim.


## Delegating to a worker

An agent that starts its own workers can hand each one a narrower slice of what it may do: a
model scope inside its own, a spending cap, and an expiry of at most 24 hours. The worker
generates its own key and sends the agent only the public half.

```ts
import { PassControl, generateWorkerKey } from "passcontrol/sdk";

// In the worker: make a key, send workerKey.publicKey to the agent.
const workerKey = generateWorkerKey();

// In the agent: sign the delegation, offline.
const { chain } = agent.delegate({
  workerPublicKey: workerKey.publicKey,
  scope: [{ provider: "anthropic", models: ["claude-haiku-4-5"] }],
  capMicrocents: 50_000_000, // $0.50, for the life of the delegation
  ttlSeconds: 3600,
});

// In the worker: use it like any client.
const worker = PassControl.fromDelegation({ gateway, chain, workerPrivateKey: workerKey.privateKey });
```

- The worker cannot call outside the delegation's scope, spend past its cap, or outlive it.
  The agent's own budget, kill switch and suspension still cover it.
- A worker may delegate once more, narrower again (`worker.delegate(...)`), and no further. Pass
  `allowFurtherDelegation: false` to forbid that.
- A worker's call is always under a dollar limit (its cap), so a model PassControl cannot price
  is refused for it with 402 `unpriced_model`.
- `audience` defaults to the gateway origin. If you reach the gateway at an address other than
  its issuer (receipts' `iss`), pass the issuer.
- The worker's receipts name the worker's key and the delegation, never the agent's passport.
  They are receipt version 3, so verifiers older than this release refuse them as too new.
  `verifyReceiptDelegation(claims, chain)` checks that a receipt and a chain belong together.
- Receipt version 4 records an ending sent by PassControl on the owner's stop, with no passport or agent key; older verifiers refuse it.
- Revoke one delegation, or every delegation the agent issued before now, with
  `POST /api/control/v1/agents/{id}/delegations/revoke` (`{ "jti": "..." }` or `{ "all": true }`).
  A revocation is permanent. `GET .../delegations` lists the ones the gateway has seen.
- Like every SDK client, a worker sends **no sender proof**. If the agent's sender-proof mode is
  `required`, its workers are refused.

## Compatibility and assurance

`clientOptions` accepts the provider IDs defined by `Provider` in
[`sdk/passcontrol.ts`](../../sdk/passcontrol.ts). OpenAI POST Responses works through `pc.fetch`/the OpenAI SDK as well as
Chat Completions. xAI is served through its Responses API only (`client.responses.create`);
its legacy Chat Completions endpoint is refused. Gemini uses Google's OpenAI-compatible endpoint; native
`generateContent` is not supported. Azure OpenAI takes the plain OpenAI client (not
`AzureOpenAI`), with `model` set to your deployment name; the gateway sends the call to the
resource address stored with your Azure key. See [accepted paths](../../DOCUMENTATION.md#data-plane--proxy-a-model-call).

The TypeScript SDK **does not attach sender proofs**. Its provider requests use
bearer visas: they work with sender-proof mode off/observe, but required mode refuses
them without an additional correct proof implementation. The current sidecar attaches
proofs. A valid mint signature is not a signature over each provider request.

Do not use the CLI Passport import command for an SDK runtime that stores the secret itself.
Sidecar and MCP use `passcontrol passport import --global --gateway <origin> --id <public-id>`:
the public command has no private key, and the secret is read hidden or from raw stdin into the
OS credential store. Sidecar clients then target the loopback URL with its provider path (for example `http://127.0.0.1:8788/api/v1/anthropic`); Direct Agent Keys and
SDK provider clients target the PassControl gateway.

The wrapper validates the initial gateway origin/path. It does not override fetch's
redirect policy, so it is not a complete redirect-chain credential boundary. Gateway
upstream forwarding separately refuses provider redirects. Keep custom transports and
the configured gateway trusted.

The SDK takes a raw secret supplied by your application; it does not automatically read
the CLI's OS credential store. The CLI's storage declarations are not storage attestation.
Signed receipts are issuer assertions and best-effort, not proof of complete logging or
provider billing. The SDK exports statement/inclusion verification; statement retrieval
methods target Cloud's service and do not add it to a self-hosted installation.
