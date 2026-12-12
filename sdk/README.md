# PassControl client SDK

`passcontrol/verify` exports the `SeenNonce` type for custom nonce stores and the `MandateIntent` type, `mandateIntentValue` helper and `MANDATE_INTENT_HEADER` constant for canonical mandate intent headers.

The thin client that hides **visa minting**. Your agent holds an Ed25519 passport;
this SDK signs the challenge, mints the short-lived work-visa, refreshes it before it
expires, and injects it into requests — so integrating PassControl means *re-pointing*
your existing OpenAI/Anthropic SDK, **not rewriting the agent**.

Install it beside the provider SDK used by your agent:

On Windows, run these shell commands in PowerShell. Replace placeholders before running.

```bash
npm install passcontrol openai
# or: npm install passcontrol @anthropic-ai/sdk
```

Dependencies: [`@noble/curves`](https://github.com/paulmillr/noble-curves), `@noble/hashes`, and the
platform `fetch`/`crypto`. Runs on Node 18+ and edge/server runtimes.

> Keep `passportSecret` in the trusted agent runtime and out of source control, logs,
> browser bundles and `NEXT_PUBLIC_`/`VITE_` variables. It only ever *signs*; it never
> travels to the gateway.

### `gateway` must be a bare origin

Scheme + host + optional port. No path, query, fragment or embedded credentials, and **HTTPS
except on loopback** — `localhost`, `127.0.0.1` and `[::1]` may use plain HTTP for local
development. The constructor throws otherwise, before any network access.

**Both credential-bearing clients enforce this identical rule, from one shared implementation**
(`PassControl` for the visa, `ControlClient` for the `pc_` control-plane key). The value is
parsed as a URL — never prefix- or suffix-matched — and the origin the client uses is re-derived
from the parse, so `https://trusted.example@attacker.example` is refused rather than read as the
host it imitates. Neither secret belongs anywhere but a trusted server runtime.

That rejects two self-host shapes worth knowing about up front:

- **Plain HTTP on a non-loopback host** — a Docker Compose service name
  (`http://passcontrol:3000`), `http://host.docker.internal:3000`, or a LAN address. Front the
  gateway with TLS, or reach it through a loopback port-forward.
- **A gateway served under a sub-path** (`https://example.com/passcontrol`). Give it its own
  origin or subdomain.

The rule limits the initial credential destination: the SDK pins it to exactly this origin
and refuses to attach it anywhere else, so a gateway value that is loose about scheme or path
would weaken the pin it is used to define.

## Before the passport examples

In the [dashboard](https://passcontrol.vertias.eu/dashboard), choose **Issue passport**
and save the private passport when it is revealed. Its public ID is `PASSPORT_ID`;
the private key is `PASSPORT_SECRET`. Load both into your application's private
environment. The SDK does not read the CLI login config.

For simpler setup, use **Connect an agent** in the dashboard to issue a Direct Agent
Key and copy its provider-native base URL, key, and concrete model into your existing
provider SDK. That path needs no passport or visa-minting SDK; see the
[Direct Agent Key setup](https://github.com/Vertias3u/PassControl/blob/main/README.md#cloud).

## Drop-in with the OpenAI SDK

```ts
import OpenAI from "openai";
import { PassControl } from "passcontrol/sdk";

const pc = new PassControl({
  gateway: process.env.PASSCONTROL_GATEWAY!,   // https://your-gateway.example.com
  passportId: process.env.PASSPORT_ID!,        // base64url Ed25519 public key
  passportSecret: process.env.PASSPORT_SECRET!,// base64url Ed25519 private key
});

const openai = new OpenAI(pc.clientOptions("openai"));

const r = await openai.chat.completions.create({
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Say hello in 3 words." }],
});
```

## Drop-in with the Anthropic SDK

```ts
import Anthropic from "@anthropic-ai/sdk";
import { PassControl } from "passcontrol/sdk";

const pc = new PassControl({ gateway, passportId, passportSecret });
const anthropic = new Anthropic(pc.clientOptions("anthropic"));

const msg = await anthropic.messages.create({
  model: "claude-haiku-4-5",
  max_tokens: 128,
  messages: [{ role: "user", content: "Say hello in 3 words." }],
});
```

`clientOptions(provider)` returns `{ baseURL, apiKey, fetch }`. The `fetch` wrapper owns
auth (it sets `Authorization: Bearer <visa>` and strips any `x-api-key`), so the `apiKey`
is a non-secret placeholder the SDK constructor requires — your real provider key never
leaves the gateway's vault. It also refuses to attach a visa to any origin or non-provider
path outside the configured PassControl gateway.

## Raw usage (no provider SDK)

```ts
const pc = new PassControl({ gateway, passportId, passportSecret });

// Mint/refresh a visa yourself:
const visa = await pc.getVisa();

// …or use the wrapped fetch directly against the proxy:
const res = await pc.fetch(`${gateway}/api/v1/anthropic/v1/messages`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 64,
    messages: [{ role: "user", content: "hi" }] }),
});
```

## Control-plane SDK (manage your fleet)

Separate from the data-plane client above: `ControlClient` (in `./control`) is a typed
wrapper over the workspace control API (`/api/control/v1`), authenticated with a `pc_` API key.
It mirrors the REST resources, unwraps the `{ data }` envelope, and throws
`ControlApiError` (with `status`, `code`, `requestId`) on failure.

```ts
import { ControlClient } from "passcontrol/sdk";
import { ed25519 } from "@noble/curves/ed25519";

const pc = new ControlClient({
  gateway: process.env.PASSCONTROL_GATEWAY!,
  apiKey: process.env.PASSCONTROL_API_KEY!, // pc_… (server-side only)
});

const agents = await pc.agents.list({ status: "active" });
const account = await pc.account.get(); // { user_id, email, control_key_scope }
const privateKey = ed25519.utils.randomPrivateKey(); // keep this locally
const passportPubkey = Buffer.from(ed25519.getPublicKey(privateKey)).toString("base64url");
// Bound to the gateway you call: its origin (scheme + host + port), no path, no trailing slash.
const gateway = new URL(process.env.PASSCONTROL_GATEWAY!).origin;
const message = new TextEncoder().encode(`passcontrol:passport-proof:v2\n${gateway}\n${account.user_id}\n${passportPubkey}`);
const passportProof = Buffer.from(ed25519.sign(message, privateKey)).toString("base64url");
const created = await pc.agents.create(
  { name: "billing-bot", passportPubkey, passportProof, scopes: [{ provider: "anthropic", models: ["claude-*"] }] },
  { idempotencyKey: "create-billing-bot" } // safe retries
);
await pc.agents.suspend(created.id);
await pc.killSwitch.set(true); // arm the tenant master kill

const spend = await pc.spend.get(); // micro-cents; USD = µ¢ / 100_000_000
```

Creating, rotating, or attaching a passport requires `passportProof`, the base64url
Ed25519 signature of the exact UTF-8 message shown above (no trailing newline).
The message names the gateway's origin, so a proof made for one PassControl is refused
by any other. The control API returns 422 `passport_proof_required` when absent and
`passport_proof_invalid` when the signature does not match this gateway, account and
key; 503 `passport_audience_unset` means the gateway has no `PASSCONTROL_ISSUER` set.
Workspace import restores agents without their passport (a file proves nothing about
who holds a key); each one gets it back through the attach call with a proof. Only
proved keys can leave permanent revocations.

Its `gateway` follows [the same bare-origin rule](#gateway-must-be-a-bare-origin) as the
data-plane client, and for a stronger reason: a `pc_` key is long-lived and manages the whole
fleet, so it is only ever attached to `<origin>/api/control/v1` on the validated origin. Plain
HTTP off loopback, a sub-path, or embedded userinfo throw at construction, before the transport
— default or custom — is called. Keep the key server-side; it is never printed by the client.

Resources: `account.get`, `agents.{list,get,create,update,suspend,resume,revoke}`, `logs.{list,page}`,
`audit.list`, `spend.get`, `killSwitch.{get,set}`. Cloud-only `statements.{list,get,inclusion}` retrieves signed spend statements and
inclusion proofs; the statement routes are absent from Core. Writes accept `{ idempotencyKey }`.
The full reference lives in [the public OpenAPI document](https://github.com/Vertias3u/PassControl/blob/main/openapi.yaml).

## Behavior

- **Cache + refresh.** A minted visa is cached and reused until it is within
  `refreshSkewSeconds` (default 30s) of expiry, then re-minted automatically.
- **Single-flight.** Concurrent `getVisa()` calls share one challenge request.
- **401 retry.** If a proxied call returns `401` (visa rejected/expired), the SDK
  invalidates the cache, re-mints once, and retries if the effective request body is replayable. Single-use init streams are not retried.
- **Origin pinning.** A visa is attached only to `/api/v1/*` on the configured gateway origin.
  Any other origin, scheme, port or path — including the challenge endpoint and the control
  plane — is refused before the request leaves the process.
- **No secret on the wire.** The passport private key only signs the challenge locally;
  the gateway only ever sees the public key and the signature.


## Compatibility and assurance

`clientOptions` accepts `openai`, `anthropic`, `groq`, `mistral`, `together`, `deepseek`,
`gemini`, `xai`, `openrouter`, `azure` and `local` (a model server you run, such as Ollama; self-host only). OpenAI POST Responses works through `pc.fetch`/the OpenAI SDK as well as
Chat Completions. xAI is served through its Responses API only (`client.responses.create`);
its legacy Chat Completions endpoint is refused. Gemini uses Google's OpenAI-compatible endpoint; native
`generateContent` is not supported. Azure OpenAI takes the plain OpenAI client (not
`AzureOpenAI`), with `model` set to your deployment name; the gateway sends the call to the
resource address stored with your Azure key. See [accepted paths](https://github.com/Vertias3u/PassControl/blob/main/DOCUMENTATION.md#data-plane--proxy-a-model-call).

The TypeScript SDK **does not attach sender proofs**. Its provider requests use
bearer visas: they work with sender-proof mode off/observe, but required mode refuses
them without an additional correct proof implementation. The current sidecar attaches
proofs. A valid mint signature is not a signature over each provider request.

The wrapper validates the initial gateway origin/path. It does not override fetch's
redirect policy, so it is not a complete redirect-chain credential boundary. Gateway
upstream forwarding separately refuses provider redirects. Keep custom transports and
the configured gateway trusted.

The SDK takes a raw secret supplied by your application; it does not automatically read
the CLI's OS credential store. The CLI's storage declarations are not storage attestation.
Signed receipts are issuer assertions and best-effort, not proof of complete logging or
provider billing. The SDK exports statement/inclusion verification; statement retrieval
methods target Cloud's service and do not add it to a self-hosted installation.

### Verify post-quantum instance signatures

The receipt, agent token, statement, session and mandate verifiers accept both
generations of instance signatures. For post-quantum signatures, supply the
issuer’s root thumbprint from a trusted source.

```ts
import { verifyReceipt } from "passcontrol/verify";

function verifyPinnedReceipt(receipt: string, issuer: string, rootThumbprint: string) {
  return verifyReceipt(receipt, {
    trustedIssuers: [issuer],
    pinnedRoots: { [issuer]: rootThumbprint },
  });
}
```

Use the issuer's origin as the key in a plain `pinnedRoots` object, with an
optional trailing slash. HTTPS and exact HTTP loopback hosts (`localhost`,
`127.0.0.1`, and `[::1]`) are supported. A configured pin takes precedence over `trustOnFirstUse`.
Invalid, conflicting, or malformed `pinnedRoots` values fail closed (returning
`root_not_pinned` for PQ verification, or `archive_unavailable` on legacy request
signatures) without falling back to `trustOnFirstUse`. For issuers without a
configured pin, `trustOnFirstUse: true` allows the verifier to learn the root
from the issuer's dual-signed anchor. The process remembers the first verified
anchor for each issuer and fetch transport.

Set `requirePostQuantum: true` to require a valid archive inclusion proof under a
pinned root for Ed25519 signatures (missing or invalid evidence returns
`archive_proof_required`). Even without `requirePostQuantum`, when `pinnedRoots`
pins an issuer, ordinary Ed25519 verification checks the issuer's archive seal to
enforce cutover: HTTP 404 means no cutover is published, while a network error,
timeout, unexpected status, malformed seal, or missing pinned root fails closed
with `archive_unavailable` (retry later rather than accepting the artifact or
treating it as forged). A caller with an authenticated cutover can also pass
`cutover` in Unix seconds to reject Ed25519 artifacts issued after that time.
These options also apply when checking a live mandate with `checkMandate`.

For version 6 receipts, `verifyReceipt` accepts an optional `checkpointCache`
(`Map`) next to `jwksCache` to reuse verified online checkpoints across calls;
when `jwksCache` is passed without `checkpointCache`, verified checkpoints share
the `jwksCache` lifetime by default, while each receipt still runs its own
inclusion lookup and proof check. If an online lookup returns `pending` and the
optional self-host wake-up call fails or times out during a slow seal,
`verifyReceipt` preserves `finality: "pending"` rather than returning
`unverified`.

For post-quantum passports, a live mandate request must be signed by the same
boarding pass (`keyid`) that minted its `Agent-Token` (`pid`), or the check
refuses with `invalid_proof`. Minting the token with `createAgentTokenProof` and
signing with `signAgentRequest` inside one `createPassManager().withPass(...)`
callback keeps both on the same pass.
