# Verify a PassControl receipt in your own system

A valid signature means the configured PassControl issuer signed this artifact.
It does **not** mean it belongs to your agent, your customer, or your mission.
An issuer can sign receipts for many agents, including sandbox sessions. Accepting
any receipt signed by its key lets someone submit another session's real receipt.

## Establish trust before accepting a receipt

Configure the trusted HTTPS issuer origin in your application, independently of
anything supplied with a receipt. Fetch its `/.well-known/jwks.json` over HTTPS;
do not follow a receipt's key URL or automatically trust its `iss`. Reject redirects
to other origins. Self-hosted installations have their own issuer and keys.

Keep the complete key set. For version 6 receipts, use the protected header’s
`kid` to select the issuer’s certified ML-DSA-44 or SLH-DSA-SHA2-128s key.
The SDK and CLI ship with Cloud's root pin. For other issuers, obtain the
root thumbprint independently and pass it in `pinnedRoots` in the SDK.
Require `typ: passcontrol-receipt+jwt`. The issuer’s `kid` is the RFC 7638
thumbprint of the signing key. Retain the certified keys and any historical
Ed25519 public keys needed to verify receipts issued before rotation.

Cache the document for its served `Cache-Control: max-age`, accounting for `Age`;
do not hardcode a lifetime or keep an indefinite cache. The route defaults to
300 seconds, but the operator can change it. On an unknown `kid`, refresh once
with revalidation before rejecting it. Bound/rate-limit these refreshes in a
public ingestion service. Reject verification failures and unavailable keys;
never fall back to accepting decoded claims.

Verify the signature over the original compact JWS signing input **before
reading claims as evidence or using them for application decisions**. Decoding
JSON alone is not verification. The SDK decodes `iss` and `ver` early as untrusted
routing/rejection hints, restricts the issuer to `trustedIssuers`, and returns
`ok: true` only after signature verification. Its optional `jwksCache` is a plain
Map with no expiry; the example supplies an HTTP cache instead. You can also pass
`checkpointCache` (a `Map`) next to `jwksCache` to reuse verified online
checkpoints across calls; when `jwksCache` is passed without `checkpointCache`,
verified checkpoints share the `jwksCache` lifetime by default, while each
version 6 receipt still performs its own checkpoint inclusion lookup and proof check.

## Bind the verified claims to your own expectations

After `verifyReceipt` from `passcontrol/verify` succeeds:

1. Compare `iss` with your configured issuer. Check an integer `ver` and the
   authentication format you actually support. Do not treat a newer format as an
   older one merely because its signature verifies.
2. Compare **both** `sub` and `agid` with the expected identity from your trusted
   integration configuration. Never populate those expectations from the receipt,
   a caller's form fields, or an arbitrary sandbox session. For passport calls,
   `sub` is the passport ID and `agid` is the agent ID. For Direct Agent Key calls,
   **both identify the agent**, not the access key.
3. Check `auth.kind` with the version-specific rules below. A signature from the
   instance key does not itself prove a passport authenticated the call.
4. If the operation requires a mission, require `msn` and compare `msn.id` and
   `msn.h` with your expected mission ID and hash. Check `msn.d` against the
   decision your operation requires (the example requires `in`). A missing or
   different mission is a rejection, even for the right agent.
5. Read `res.status` and `res.http` as the **recorded outcome**. A signed refusal
   is still a valid receipt; for a successful-call workflow require the expected
   result, such as `res.status === "ok"`. Signature validity is not permission
   to perform a new action. Add any operation-specific provider, path, request
   digest, or time constraints your workflow needs.

`iat` is issuance time in epoch seconds, not an expiry. Historical receipts do
not become fresh authorization tokens because they have a recent timestamp.
The request digest, when present, covers the client's original request bytes;
it does not attest to the response. Missing receipts do not prove no calls occurred.

## Key pinning and rotation

Post-quantum verification anchors trust to one **instance root** (`SLH-DSA-SHA2-128s`,
`pc_use: "root"` in `/.well-known/jwks.json`). Its private key stays offline. It never
signs receipts, agent tokens, revocation lists, or checkpoints directly.

### Get and pin the root thumbprint

Obtain the issuer's root thumbprint out of band—from the operator's published
configuration, your own self-host setup output (`INSTANCE_ROOT_THUMBPRINT`), or by
verifying a saved copy of the issuer's dual-signed anchor document
(`/.well-known/passcontrol-pq-root.json`, when published by the issuer):

```sh
passcontrol instance verify-anchor anchor.json
```

The anchor is co-signed by the issuer's legacy Ed25519 key and the new SLH-DSA root.
Once you record the verified root thumbprint, pass it explicitly in your verifier
configuration:

- **Node SDK (`verifyReceipt`, `verifyAgent`, `verifyAgentRequest`, `checkMandate`):**
  pass `pinnedRoots: { "https://your-gateway.example": "<root-thumbprint>" }`.
- **CLI:** pass `--root-thumbprint <root-thumbprint>` to `passcontrol verify receipt`
  or `passcontrol verify token`.
- **Python verifier:** pass `--root-thumbprint <root-thumbprint>` (or `pinned_roots`
  in code).

Without a matching pin (and without `trustOnFirstUse: true`), post-quantum verification
fails closed with `root_not_pinned`. Supply `pinnedRoots` as a plain object mapping
issuer origins to thumbprints; a malformed `pinnedRoots` value fails closed with
`root_not_pinned` instead of falling back to `trustOnFirstUse`.

### Operational and checkpoint certificates

The offline root signs short-lived certificates (`typ: "passcontrol-instance-cert+jws"`,
valid for 400 days) for online signing keys and publishes them in the `pc_cert` field of
each AKP key in `/.well-known/jwks.json`:

- **Operational instance key (`use: "instance"`):** signs v6 receipts, v2 agent tokens,
  v2 revocation lists, v2 mandate credentials, statements, and session seals. In normal
  operation this key is `ML-DSA-44`. Under `LATTICE_SIGNATURES=refuse`, the operator
  uses a separate root-certified `SLH-DSA-SHA2-128s` key with `use: "instance"`
  (`INSTANCE_PQ_EMERGENCY_SIGNING_KEY`).
- **Checkpoint key (`use: "checkpoint"`, `pc_use: "checkpoint"`):** an
  `SLH-DSA-SHA2-128s` key that signs hourly receipt checkpoints
  (`typ: "passcontrol-checkpoint+jws"`). Verifiers reject a checkpoint key used to sign
  a receipt or an operational key used to sign a checkpoint.

A verifier checks that `pc_cert` is signed by the pinned root, matches the issuer and
expected `use`, matches the key's `pub` and `kid`, and covers the artifact's `iat`
(or `built_at` for checkpoints) within `[nbf, exp)`.

### What rotation looks like to a verifier

Routine operational or checkpoint key rotation does **not** change your pinned root
thumbprint:

1. The operator generates a new online key (`passcontrol keygen instance-key --use instance`
   or `--use checkpoint`), certifies it with the offline root
   (`passcontrol instance certify --issuer <https-origin> --key <public-jwk-file> --use instance`),
   and publishes the new key and its `pc_cert` in `/.well-known/jwks.json` before
   signing with it.
2. When a verifier sees an unfamiliar `kid`, it refreshes `/.well-known/jwks.json`
   (after cache expiry or once on miss), verifies the new `pc_cert` against the same
   pinned root, and accepts artifacts signed by the new key.
3. The operator retains retired public keys and their certificates in
   `/.well-known/jwks.json` (and historical Ed25519 keys for v1–v5 artifacts). Because
   each certificate covers `[nbf, exp)` at the receipt's `iat`, old receipts remain
   verifiable after the key retires—even after its certificate expires.

Rotating the **instance root itself** is an exceptional event: update your configured
`pinnedRoots` out of band (or verify the new anchor before updating the pin).

### What `trustOnFirstUse` risks

`trustOnFirstUse: true` (CLI: `--trust-on-first-use`) lets the verifier fetch
`/.well-known/passcontrol-pq-root.json` from the configured issuer and learn the root
thumbprint from that dual-signed anchor when no pin is configured.

- **Risk:** Trust on first use depends on the integrity of the HTTPS connection, DNS,
  and the issuer's origin at the moment of the first fetch. An attacker who controls
  that origin or intercepts TLS during the first check—or who compromises a retired
  Ed25519 key—can present a rogue anchor and bind you to the wrong root.
- **Rule:** Always prefer an explicit, out-of-band `pinnedRoots` / `--root-thumbprint`
  value in production. If both a matching pin and `trustOnFirstUse: true` are passed,
  the explicit pin takes precedence.

## Passport and Direct Agent Key shapes

Version 6 is the current post-quantum receipt format (`ML-DSA-44`, or
`SLH-DSA-SHA2-128s` under `LATTICE_SIGNATURES=refuse`). It covers all five receipt kinds
through a mandatory `auth.kind` field:

| Kind (`ver: 6`) | `auth.kind` | `sub` | `agid` | Notes |
| --- | --- | --- | --- | --- |
| Passport call | `passport` | Passport ID (`slh1.…`) | Agent ID | `vjti` identifies the visa; `auth.prf: true` when per-request sender proof was enforced |
| Direct Agent Key | `direct_key` | Agent ID | Agent ID | `auth.kid` is the access-key ID and `auth.use` the credential-use ID |
| Delegated worker | `delegated` | Root passport ID | Agent ID | `auth.act` is the worker passport, plus `auth.dlg`, `auth.dep`, `auth.ch`, and `vjti` |
| Gateway ending | `gateway_ending` | `"gateway"` | Agent ID | `end` records the owner stop (`thg`, `knd`, `trg`, `sat`) |
| Door act (Cloud mandate) | `door_act` | Passport ID (`slh1.…`) | Agent ID | Includes `msn` and `door`; `res.status` is `counted` or `outside` |

Historical Ed25519 receipts (versions 1–5) remain verifiable and use the older version-per-kind layout:

| Historical format | `ver` | `sub` | `agid` | Authentication evidence |
| --- | --- | --- | --- | --- |
| Passport via visa | 1 | Passport ID | Agent ID | `auth` absent; `vjti` identifies the visa |
| Passport proof for this request | 1 | Passport ID | Agent ID | `auth.kind: passport_proof_per_request`, plus `vjti` |
| Direct Agent Key | 2 | Agent ID | Agent ID | `auth.kind: direct_key`; `auth.kid` is the access-key ID and `auth.use` the credential-use ID |

The protected header's `kid` identifies the **instance signing key**; the direct
receipt's `auth.kid` identifies a different key used for authentication.
A visa-based passport receipt records passport-derived authentication; only
`auth.prf: true` (v6) or `passport_proof_per_request` (v1) attests that proof was
checked for this exact request.
A Direct Agent Key receipt attests bearer possession, not a passport signature.

In the historical Ed25519 formats, version 3 is delegated authentication (root passport in
`sub`, worker in `act`), version 4 is a gateway ending (`sub: gateway`,
`auth.kind: gateway_ending`), and version 5 is a door act (`auth.kind: door_act`,
with `msn` and `door` details). Do not accept delegated, gateway-ending, or door-act
receipts (v3–v5 or their v6 `auth.kind` equivalents) as ordinary passport/direct
provider-call receipts. A door act's `res.status` is `counted` or `outside`;
its `door` describes the act and destination. The runnable example deliberately accepts
only passport and direct-key provider calls; supporting the other kinds requires their
own identity and operation policy.

For version 6 receipts, `verifyReceipt` also checks the issuer's hourly SLH-DSA
checkpoint feed by `jti` and reports finality separately from signature validity:
`pq_final` (committed to a verified checkpoint), `pending` (no checkpoint proof published
yet, including when a high-volume hour exceeds the 4,500-row batch cap and defers
overflow receipts to a following hour), or `unverified` (proof or checkpoint could not
be checked). If an online inclusion lookup returns `pending` and the optional
self-host wake-up call fails or times out during a slow seal, the verifier preserves
`pending` rather than downgrading it to `unverified`. Pass `checkpointCache` (or reuse
a shared `jwksCache`) to avoid re-fetching verified checkpoints across a batch, or pass
`checkpoint: false` for signature verification alone. See [hourly receipt checkpoints](../public-api-v1.md#hourly-receipt-checkpoints).

## Prevent replay, and preserve evidence

Require a nonempty `jti`. On ingestion use an atomic unique constraint on
`(iss, jti)` in the **same database transaction** that stores the raw JWS and
performs your effect. Concurrent duplicates must not double-credit a call,
double-count spend, or trigger the same action twice. A signature is replayable;
verifying it again does not make it a new event. Do not deduplicate by `sub`,
mission, request digest, or `iat`: different real receipts may share those values.
Keep dedupe records for as long as replay could cause an effect.

Store the original compact JWS, not just decoded JSON or a saved `verified: true`.
On read, re-verify its signature and apply the expected identity/mission policy
again before presenting it as verified evidence. A read does not insert a new
`jti`; ingestion and evidence inspection are separate operations. Archive public
JWKS material and its trusted provenance if you need verification after the
issuer is unavailable; a key taken from the receipt itself establishes no trust.

## Runnable example

Copy [examples/verify-receipt](../../examples/verify-receipt/) into your Node project
with its declared `passcontrol` dependency available, then run:

```sh
PASSCONTROL_VERIFY_ROOT_THUMBPRINT="$TRUSTED_ROOT_THUMBPRINT" \
  node examples/verify-receipt/run.mjs receipt.txt https://issuer.example passport-id agent-id passport mission-id mission-hash
```

Use your independently configured identifiers. For a direct receipt supply the
agent ID for both identity arguments and `direct_key` as the kind. Omit both
mission arguments only when your workflow does not require a mission.

`createReceiptVerifier({ issuer, verifyReceipt })` in
[verify.mjs](../../examples/verify-receipt/verify.mjs) reuses the SDK verifier.
`verify(raw, expected)` checks an artifact without consuming it;
`accept(raw, expected, insertOnce)` additionally requires an atomic insertion
callback. The CLI only inspects receipts and prints their recorded outcome;
your database transaction and business outcome checks belong in the integrator.
Run the repository regression tests with
`npx vitest run tests/verify-receipt-example.test.ts`.

<!-- Reviewer evidence: lib/receipt.ts (buildReceiptClaims, signDoorActReceipt,
requestDigest, format constants and receipt limits); lib/crypto/jws.ts
(RECEIPT_TYP, signCompactJws, verifyCompactJws); lib/crypto/instanceKey.ts
(publicJwk, jwkThumbprint, loadInstanceVerifiers, instanceIssuer);
app/.well-known/jwks.json/route.ts (GET, maxAgeSeconds); cli/protocols.mjs
(RECEIPT_PROTOCOL, DOOR_ACT_RECEIPT_VERSION); sdk/verify.ts (ReceiptClaims,
verifySigned, verifyReceipt, loadJwks, selectCandidates); lib/log.ts (LogEntry.status).
The expected-identity, cache expiry, ingestion and replay policies above are
integrator requirements implemented or illustrated in examples/verify-receipt/,
not extra guarantees supplied by a signature. -->

## Ed25519 archive cutover

In 2.1.0 the SDK, CLI and receipt page pin Cloud's root. By default they
check the signed `cutover` in `/.well-known/passcontrol-archive-seal.json`.
They do **not** check archive inclusion. A valid signature alone gives no
archive finality.

Assume a trusted Cloud issuer, valid Ed25519 signature and claims, and a
JWKS containing both the signing key and the pinned root unless stated.
Tokens must be fresh and for the right audience. Strict means
`requirePostQuantum: true` (CLI `--require-post-quantum`). The receipt page
has no strict mode or proof input. The CLI column gives the underlying
result. The command prints a message and exits with status 1 on failure.

| Cloud Ed25519 case | SDK default | CLI default | Receipt page | SDK and CLI strict |
| --- | --- | --- | --- | --- |
| Receipt or token, pinned root missing from JWKS | `archive_unavailable` | `archive_unavailable` | Receipt unchecked (`archive_unavailable`), token `wrong_type` | `archive_proof_required` |
| Receipt v1–5, no seal (HTTP 404) | OK | OK | Signature matches | `archive_proof_required` |
| Receipt, `iat <= cutover`, seal but no proof supplied | OK | OK | Signature matches | OK, `pq_final` if lookup succeeds, else `archive_proof_required` |
| Receipt, `iat <= cutover`, seal and valid proof supplied | OK | OK | Signature matches, proof unused | OK, `pq_final` |
| Receipt, `iat > cutover` | `legacy_after_cutover` | `legacy_after_cutover` | Rejected (`legacy_after_cutover`) | `archive_proof_required` |
| Agent token v1, no seal (HTTP 404) | OK | OK | `wrong_type` | `archive_proof_required` |
| Token, seal only, `iat <= cutover + 900` | OK | OK | `wrong_type` | `archive_proof_required` |
| Token, same time limit, proof offered (tokens are outside the archive) | OK, proof ignored | OK, proof ignored by verifier | `wrong_type` | `archive_proof_required` |
| Token, `iat > cutover + 900` | `legacy_after_cutover` | `legacy_after_cutover` | `wrong_type` | `archive_proof_required` |

**No seal.** Only an exact 404 after the root matches means no published
cutover. A missing root, invalid seal, timeout or other seal fetch failure
returns `archive_unavailable` by default. Retry later. The 900 seconds apply
to token issue time and never extend expiry. Tokens have no archive proof.
The CLI rejects `--archive-proof` for tokens before verification.

An explicit SDK `cutover` or CLI `--cutover` adds an earlier check in both
modes. Any later `iat` gives `legacy_after_cutover`, even for tokens.

**Strict receipts.** With no saved evidence, the verifier fetches the seal
and queries `/api/public/v1/archive/inclusion` by the exact JWS hash. A valid
online proof works even if you supply nothing. Missing or invalid evidence
returns `archive_proof_required`. The seal must list the signing `kid`.
For saved evidence pass `archive: { seal, inclusion }` or `--archive-proof FILE`
with the same JSON fields. Use the compact `jws` string and the
[inclusion response](../public-api-v1.md#ed25519-archive-seal). The CLI still
fetches issuer keys. For offline SDK checks, keep a trusted JWKS too.

**Self-host.** Other origins have no embedded pin. Without a pin, default
Ed25519 verification skips seal discovery. Strict verification refuses the
receipt or token with `archive_proof_required`, even with trust on first use.
Supply `pinnedRoots` or `--root-thumbprint` to apply the table. The page can
use its own configured root or a thumbprint you enter.
