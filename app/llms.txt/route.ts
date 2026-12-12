import { RELEASE_SERIES } from "@/lib/version";
import { PROVIDERS } from "@/lib/providers";
import { providerDisplayName } from "@/lib/model-display";


// Served at /llms.txt — a concise, factual description for AI answer engines
// (AEO). Honest by design: source-available (not OSI), solo-built, early, not
// audited. Keep claims in sync with SHOW_HN.md / the landing page.
// The Links section. Defined out here, not inline in the document below, because a
// curate marker inside a template literal is not a comment — it would be served as a
// line of the actual llms.txt.
// Core keeps the two links that are about the software and drops the four that are
// about our deployment. The contact address goes with them: an assistant reading a
// self-hosted instance's llms.txt should not be told to email us about it.
const LINKS = `- Source code: https://github.com/Vertias3u/PassControl
- Security policy: https://github.com/Vertias3u/PassControl/blob/main/SECURITY.md`;

const BUILD_CONTEXT = `Early (${RELEASE_SERIES}), self-hostable, and not yet independently audited.`;
const STATUS_CONTEXT = `${RELEASE_SERIES}, not independently audited — run it against a non-critical key first.`;
const CLOUD_FEATURES = "";
const CLOUD_LOCAL_CONTEXT = "";
const CLOUD_STOP_CONTEXT = "";

const BODY = `# PassControl

> Source-available identity and credential gateway for AI agents. An agent uses a
> Direct Agent Key or a Passport-derived short-lived work-visa. The gateway checks
> authorization and budgets, injects a provider credential from Vault and forwards
> the request. The Passport private key stays client-side. ${BUILD_CONTEXT}

## What it is
PassControl keeps provider keys out of agent configuration. Cloud stores them in a
managed server-side Vault; self-hosters operate their own gateway, Supabase and Redis.
The gateway sees plaintext traffic and credentials during forwarding. Its operator
is trusted. Requests that bypass this gateway are outside its controls.

## Authentication
- Direct Agent Keys are named, independently revocable bearer credentials for one agent.
- Passports use an SLH-DSA-SHA2-128s root (slh1. ID, seed printed once as pc_slh1_...)
  to certify short-lived 24-hour ML-DSA-44 boarding passes (pass1. ID) that renew silently.
  Boarding passes sign replay-protected challenges to mint visas (default five minutes,
  configurable up to fifteen). Ed25519 passports and delegations are retired (426
  passport_algorithm_retired). Pass, passport and rotation grace deadlines cap minted
  visa and Agent-Token lifetimes.
- Sender-proof modes are off, observe and required. Only required mode enforces a fresh
  request proof. The sidecar, direct CLI calls, MCP chat and TypeScript SDK all attach
  pass-signed request proofs for post-quantum passports. Under LATTICE_SIGNATURES=refuse,
  boarding passes and sender proofs pause and return lattice_signatures_refused. Proofs
  bind method, origin/path, timestamp, nonce and visa hash, not body/query or hardware custody.
- OS key storage is supported by the CLI. Gateway custody evidence is DECLARED, not
  verified storage. A signed revocation list needs freshness checks and excludes
  expiry, suspension and kill-switch state.

## What it does
${CLOUD_FEATURES}- Delegate to worker agents with narrower model scopes, spending caps and expiries; suspending the parent stops its workers.
- Claude Code subscription mode uses sidecar hooks for stops and client-reported usage; model calls bypass the gateway and are not charged to gateway budgets.
- Claude Code tool rules can refuse tools or use "Ask me first" for approval of the exact input once; these session guardrails depend on the client hooks.
- Injection guard checks tool results for injected instructions; monitor records findings, and hold mode asks before risky actions after a strong finding. Findings are hints, not proof.
- Signed receipts (v6, ML-DSA-44 under a root-certified instance key, with hourly
  SLH-DSA checkpoints and an archive seal for historical Ed25519 receipts) record gateway
  decisions; public verifiers check signatures, pinned roots, finality (with optional
  checkpointCache next to jwksCache, keeping pending if a slow-seal wake-up fails) and
  worker delegation chains, failing closed with archive_unavailable when a pinned-root
  legacy check cannot authenticate the cutover seal, subject to issuer-key reachability.
- Kill switch and suspension stop subsequent calls for an agent or workspace, including delegated workers; they cannot recall a dispatched call.

## Capabilities and limits
- Providers: ${PROVIDERS.map(providerDisplayName).join(", ")}.
- Local model means OpenAI-compatible local servers such as Ollama / LM Studio, available in self-hosting with operator opt-in${CLOUD_LOCAL_CONTEXT}.
- OpenAI and Azure OpenAI support POST Responses, Chat Completions and Embeddings;
  Mistral supports Chat Completions and POST Embeddings; Anthropic supports Messages;
  xAI supports POST Responses only. Local servers support OpenAI-compatible chat and
  Ollama’s native POST /api/chat and /api/generate. Other providers use OpenAI-compatible
  chat. Gemini native generateContent is not supported.
- Azure OpenAI uses its v1 API at the resource address stored with the key (Microsoft-owned
  hosts only, every deployment mode). Azure calls are unpriced; a dollar limit refuses them.
- Custom endpoints require operator opt-in. Selfhost mode permits private HTTP services;
  hostname-list validation is not full SSRF prevention. Provider redirects are refused.
- Budgets reserve estimates. Unknown usage retains conservative charges; abandoned holds
  do not expire. Lost established state blocks rather than granting fresh capacity.
  Custom endpoints are unpriced, not free; token accounting continues.
- Stop controls block subsequent requests, not already-dispatched calls. Kill-state reads
  default fail-open; an operator can choose fail-closed.${CLOUD_STOP_CONTEXT} Persistence/no-eviction matters.
- Logs and signed receipts are best-effort. Signatures authenticate issuer assertions,
  not provider execution, invoice accuracy or complete traffic coverage.
- Cloud spend statements commit to receipt sets with Merkle roots. They are not an
  independent audit. The public tree ships verifiers and format, not chain operations.
- Owner claims are declared unless a domain/GitHub control check succeeded. Neither
  control check proves legal identity. Company registry evidence does not prove authority.
- License: Business Source License 1.1 (source-available, not OSI open-source).
- Stack: Next.js, Supabase (Postgres/Vault/Auth), Redis with a REST interface.
- Status: ${STATUS_CONTEXT}

## Links
${LINKS}
`;

export function GET(): Response {
  return new Response(BODY, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600, s-maxage=86400",
    },
  });
}
