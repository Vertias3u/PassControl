# The PassControl API: public identity contract

A receiving service can say **“Accepts PassControl passports”**. It checks an identity
assertion, then decides whether to let that identity do anything. A valid passport is
**not permission**; the receiving service decides. No product name or certification
badge is implied by accepting this protocol.

Checking requires no account, API key, or sign-up. There is no list, search, or browse
endpoint: ask only about a passport ID you were given. An unpublished owner stays
unnamed. Provider keys, visas, Direct Agent Keys, account IDs, emails, IPs, budgets,
spend, policy, specific stop controls, and logs are outside this public contract.

The URI contract is `v1`, independently of the npm package release. Existing fields
keep their names and types; new fields can be added. Ignore unknown fields. JSON
responses include `apiVersion: "v1"` and
`notPermission: "A valid passport is not permission; the receiving service decides."`.
Those fields also appear inside new signed agent-token and revocation-list claims.
The signed list is served as compact JWS, rather than JSON.

## What the answers mean

| Surface | Proves | Does not prove |
| --- | --- | --- |
| `GET /api/public/v1/passports/{id}` | This issuer recognizes this passport and reports its public validity and deadlines now. | Possession of the private key, permission at your service, private operational state, or historical validity by itself. |
| `GET /api/verify/{id}` | Exactly the same answer from the same lookup. This alias remains permanently. | Any stronger assertion than the versioned path. |
| `GET /.well-known/jwks.json` | The issuer’s root and certified operational public keys, plus retained historical keys. | That an arbitrary issuer deserves trust. A JWKS is not itself an identity check. |
| `POST /api/auth/agent-token` | Its signed token attests that the passport holder authenticated to the issuer, for one audience and a short time, with the published owner snapshot if any. Minting requires a registered boarding pass signature; checking is anonymous. | Permission, current status after issuance, a unique physical agent, or resistance to replay within its bearer lifetime. |
| `GET /.well-known/passport-revocations` | The issuer signed permanent passport/delegation deaths and their effective deadlines, as of signed `iat`. | That an absent passport exists or is active. Expiry, suspension and kill state are excluded. |
| `GET /agents/{id}/revocations` | The issuer signed a post-quantum passport's recent pass revocations, including retained evidence after account deletion. | Whole-passport validity or the status of passes outside the retention window. |
| Signed receipts (`verifyReceipt` from `passcontrol/verify`) | The issuer signed the recorded authentication method, verdict and usage. See the receipt protocol for each format's limits. | An agent token, permission, response correctness, or that missing receipts mean no calls occurred. |

The passport response is `{ apiVersion, notPermission, data }`. `data` contains
`passportId`, `displayId`, `status`, `issuedAt`, `expiresAt`, `retired`, and `owner`.
Status is `active`, `stopped`, `suspended`, `revoked`, `expired`, or `unknown`.
An otherwise active passport reports `stopped` when a tenant or platform kill,
denylist entry, or agent suspension is armed. It is not valid for use right now;
the specific control and internal agent/account IDs stay private. An unreadable
stop check returns 503 (`verification_unavailable`), never `active` or a claim
that an owner armed a stop. Database non-active states need no live stop read.
Dates are ISO strings or null. `retired` is null or `{ notValidAfter: string | null }`.
`owner` is null unless published, or `{ kind, subject, tier, verifiedAt, company }`.
`company` is null or `{ id, source, name, active, checkedAt }`; name and dates may be
null. Company registration is an owner's assertion about a public register, not
proof that the owner is that company. The tier records what was checked:
`unverified`, `domain`, `github`, or reserved `idv`. **No identity-document check
exists today.** A typed name is unverified.

Unknown and malformed IDs return 404 with `error.code: "not_found"`. Rate limiting
runs first for both, returning 429 (`rate_limited`, `Retry-After: 60`) without a
database read. An outage returns 503 (`verification_unavailable`), never a false
404. An ambiguous key returns 409 (`passport_ambiguous`). Errors also carry the two
metadata fields. Do not treat an outage as revocation.

```sh
curl --fail-with-body \
  'https://passcontrol.vertias.eu/api/public/v1/passports/PASTE_PASSPORT_ID'
curl --fail-with-body 'https://passcontrol.vertias.eu/.well-known/jwks.json'
curl --fail-with-body 'https://passcontrol.vertias.eu/.well-known/passport-revocations'
```

The JWKS `keys` array holds only public key material in three shapes:

- **Instance root:** `kty: "AKP"`, `alg: "SLH-DSA-SHA2-128s"`, `pub`, `kid`, and `pc_use: "root"`.
- **Certified operational or checkpoint keys:** `kty: "AKP"`, `alg: "ML-DSA-44"` or
  `"SLH-DSA-SHA2-128s"`, `pub`, `kid`, `use: "sig"`, and a root-signed `pc_cert` JWS
  (checkpoint keys also carry `pc_use: "checkpoint"`).
- **Retained historical Ed25519 keys:** `kty: "OKP"`, `crv: "Ed25519"`, `x`, `alg: "EdDSA"`,
  `use: "sig"`, and `kid`.

Agent-token claims are `iss`, `sub` (passport ID), `aud`, `jti`, integer `iat` and `exp`
in seconds, `agid` (agent identifier, never an account ID), `own` (null or
`{ kind, sub, tier, vat }`), and integer `ver`, plus the metadata fields. Version 2 tokens require an `slh1.` passport ID in `sub` and an explicit `pid`
(a valid `pass1.` ID for `ML-DSA-44` tokens, or `null` only for an `SLH-DSA-SHA2-128s`
emergency root login). Malformed version 2 identity claims fail verification with
`claims`. `vat` is string or null. Optional `nbf` is enforced if present. Version 2 headers use
`alg: "ML-DSA-44"` (or `"SLH-DSA-SHA2-128s"` under `LATTICE_SIGNATURES=refuse`),
`typ: "passcontrol-agent+jwt"`, and a published certified `kid`. Historical version 1
tokens used `alg: "EdDSA"`.

The signed list uses `typ: "passcontrol-crl+jws"`. Its claims are `iss`, integer
`iat`, `fmt: "passcontrol.revocations"`, integer `v`, metadata fields, `covers`,
`entries`, `delegations`, and `delegationWatermarks`. Passport entries are
`{ id, notValidAfter }`; delegation entries add `jti`; watermark entries instead
add `issuedAtOrBefore`. Deadlines are ISO strings. `covers.includes` names
`revoked`, `rotated`, `delegation_revoked`, `delegation_watermark`;
`covers.excludes` names `expired`, `suspended`, `kill_switch`. In v2 it also
names `pass_revoked`, and `passRevocations` is the URI template
`<iss>/agents/{passport}/revocations`.

Fetch `GET /agents/{id}/revocations` with the public post-quantum passport ID.
The instance signs the compact JWS with the same signing path as the shared list,
using `typ: "passcontrol-pass-revocations+jws"`. The claims are
`{ fmt: "passcontrol.pass-revocations", v: 1, iss, sub, iat, passes }`.
Each pass has `pid`, `revokedAt`, and `notValidAfter` (its expiry).
The list includes revoked passes whose expiry is strictly later than 30 days ago,
including evidence retained after account deletion. The per-pass certificate URL
retains older evidence. The response is cached for 60 seconds. Unknown, malformed,
and Ed25519 passport IDs return 404. Rate limiting returns 429. An unavailable
document or one larger than 1 MiB returns 503 for that passport.

When checking an artifact bound to a pass, verify both documents against the issuer's
published signing keys and require a fresh signed `iat` on each. Check the pass
document's `sub` against the artifact's passport. Refuse an artifact created at or
after its pass's `revokedAt`, or if the document is unavailable. The shared list
still covers whole-passport revocations.

### Boarding pass login

Send `POST /api/auth/challenge` with a JSON body containing `payload` and
`signature`. Encode the raw challenge JSON as base64url and sign those bytes
with the registered ML-DSA-44 boarding pass key. Include `passport_id` (the
`slh1.` root ID), `pass_id` (the `pass1.` ID), `ts` (Unix milliseconds),
and a fresh `nonce` inside the signed JSON. Set `purpose` to `challenge` if
you include it. The request body limit is 8 KiB in normal mode (16 KiB under
`LATTICE_SIGNATURES=refuse`).

A successful exchange returns an HS256 work visa carrying the acting pass ID
in `pid` and the pass's AKP JWK thumbprint in `cnf.jkt`. Standard, delegated,
and mission visas use versions 5, 6, and 7 respectively. The gateway rejects
versions 1 through 4. The visa expires at the earliest of its configured
deadline, the pass expiry, the passport expiry, and any grace deadline for the presented root.
Where sender proofs are required, sign them with the same pass key and send
them in `X-PassControl-Proof`. Revoking the pass stops requests even if the
visa is still within its lifetime.

| Status | Error | Meaning |
| --- | --- | --- |
| 401 | `pass_unknown` | No registered pass matches the presented root and agent. |
| 401 | `pass_expired` | The pass is outside its validity window. |
| 401 | `pass_revoked` | The pass was revoked. |
| 403 | `root_login_disabled` | The signed payload omitted `pass_id`. |
| 426 | `passport_algorithm_retired` | Upgrade the PassControl client and issue a post-quantum passport. The response includes a readable `message`. |
| 503 | `authentication_unavailable` | The gateway could not read the pass record. |

### Delegated worker visas

A delegator gives a worker a compact `passcontrol-delegation+jws` signed by
its current ML-DSA-44 boarding pass. The link's `iss` and `sub` are passport
IDs, and `pid` identifies the signing pass. Its `iat` and `exp` are Unix
seconds. The link cannot outlive the signing pass. A second link can only
narrow the first. Each link is limited to 8,192 characters in normal mode
(16,384 characters under `LATTICE_SIGNATURES=refuse`).

Send the root-first `chain` along with the worker's signed `payload` and
`signature` to `POST /api/auth/delegated`. The worker uses the login proof
shape with `purpose: "delegated"` and its own `pass_id`. The JSON body limit
is 24 KiB in normal mode (48 KiB under `LATTICE_SIGNATURES=refuse`). The worker's pass is the visa's `pid`, and each link's signing
pass is recorded in `dc[i].pid`. The visa `expires_in` is capped at the earliest
of the worker pass, signing passes, passport expiries, retiring-key grace, and
leaf delegation expiry. Revoking a signing pass stops new exchanges
and existing delegated visas. Mixed-algorithm chains are refused. A legacy
Ed25519 worker passport receives 426 `passport_algorithm_retired` before
signature verification, rate limiting, nonce claiming, or database work, in both
normal mode and `LATTICE_SIGNATURES=refuse`.

Use `await client.delegate({ workerPublicKey: workerPassportId, scope,
capMicrocents, ttlSeconds })` to create the chain and
`PassControl.fromDelegation({ gateway, chain, workerPrivateKey })` in the
worker. Supply the worker's own passport secret as `workerPrivateKey`.
Both clients select and renew their boarding passes as needed.
`verifyDelegationChainFromDirectory` checks the chain against the configured
issuer's signed pass certificates and revocation documents.

The single-pass control endpoint `POST /api/control/v1/agents/{id}/passes/revoke`
returns the original revocation time on retries. If `immediate` is false, the
revocation is recorded and takes effect within the visa lifetime (at most 15
minutes). Retry to make it immediate.

## Node: present and check at a door

Use the existing **`passcontrol`** npm package and the exact import
**`passcontrol/verify`**. Do not install a similarly named verifier package.

```js
import { verifyAgent } from "passcontrol/verify";

const identity = await verifyAgent(tokenFromAuthorizationHeader, {
  audience: "orders.example", // exactly the audience requested at minting
  pinnedRoots: {
    "https://passcontrol.vertias.eu": "PASTE_INSTANCE_ROOT_THUMBPRINT",
  },
  maxAgeSeconds: 300,
  revocation: { maxAgeSeconds: 300 }, // optional; fail closed if unavailable/stale
});
if (!identity.ok) throw new Error(identity.reason);
// Your service's own rule, after verification:
if (!allowedPassports.has(identity.passport)) throw new Error("Access declined");
```

Success returns `{ ok: true, passport, owner, tier, issuer, notPermission }`.
`passport` is the passport ID string. `owner` is the signed `own` snapshot narrowed
to its documented fields, or null. With no published owner, `tier` is `unverified`.
Failure returns `{ ok: false, reason }`. Reasons include `untrusted_issuer`,
`root_not_pinned`, `unknown_key`, `bad_signature`, `wrong_type`, `unsupported_version`,
`malformed`, `claims`, `wrong_audience`, `expired`, `not_yet_valid`, `too_old`,
`invalid_options`, `jwks_unreachable`, `revoked`, `stale_revocations`,
`revocation_unavailable`, `lattice_signatures_refused`, `legacy_after_cutover`,
`archive_proof_required`, `archive_unavailable`, and `algorithm_downgrade`.

Configure the issuer's root thumbprint in a plain `pinnedRoots` object to verify
post-quantum tokens (or opt in to `trustOnFirstUse: true` if you accept learning the
root from the issuer's anchor). A malformed `pinnedRoots` value fails closed with
`root_not_pinned` instead of falling back to `trustOnFirstUse`. When `pinnedRoots`
pins an issuer on an ordinary legacy Ed25519 check and the archive cutover seal
cannot be fetched or authenticated, the verifier fails closed with
`archive_unavailable`; retry later rather than accepting the artifact or treating it
as forged. See [key pinning and rotation](integrations/verify-receipts.md#key-pinning-and-rotation).

Only `https://passcontrol.vertias.eu` is trusted by default. `trustedIssuers`
**replaces** the default set: a self-host test can explicitly pass
`["https://your-instance.example"]`. Each issuer must be a canonical, bare HTTPS
ASCII origin, optionally followed by `/`. Non-ASCII input and any `xn--` label
are refused even if explicitly configured. Trailing dots, userinfo, paths, queries,
fragments, and noncanonical ports are refused; an explicit non-default port is
accepted only when that exact origin is deliberately trusted. Local HTTP is not
accepted by this door helper. Show canonical ASCII issuer origins to people.

For `verifyAgent`, key URLs are constructed only from the trusted origin, never a token header,
`jku`, or `Signature-Agent` URL. Redirects are refused. Total fetch/body timeout is
3 seconds; JWKS is capped at 256 KiB and the list at 1 MiB. Documents are cached in
memory for 300 seconds with ETag revalidation and concurrent fetch sharing. A
custom `fetch` gets its own cache. Cache expiry never extends the signed list's
freshness; a 304 still leaves the original signed `iat` subject to your limit.
Malformed or unreachable documents fail closed. Unknown key IDs do not bypass
the memory cache to repeatedly fetch keys. Retry after the cache TTL during a
new signing-key rollout. Prepublish new public keys before using them to sign.

Recommended maximum token age: **300 seconds** (the helper's default), or shorter
for sensitive decisions. Recommended revocation freshness: **300 seconds**, passed
explicitly when needed. The optional list check rejects a matching passport only
after its `notValidAfter` deadline. It does not check delegation links for this
root-passport token, expiry beyond `exp`, or current reversible stop state. A
signed future retirement is not yet a revocation.

The agent requests a token for this door with `POST /api/auth/agent-token`.
Encode JSON containing `passport_id`, `pid`, `ts` (Unix milliseconds), a fresh
`nonce`, `aud`, and optionally `ttl` and `purpose: "agent-token"`. Sign the raw
JSON bytes with the registered ML-DSA-44 pass and send the base64url fields
`payload` and `signature`. The request limit is 8 KiB in normal mode (16 KiB under
`LATTICE_SIGNATURES=refuse`). A missing `pid` returns
403 `root_login_disabled`. An Ed25519 passport returns 426
`passport_algorithm_retired`. Unknown, expired, and revoked passes return 401.
Version 2 tokens carry the authenticating pass's `pid` and use the issuer's
certified instance signing key. Returned `expires_in` can be shorter than the
requested `ttl` when capped by the earliest of the pass expiry, passport expiry,
or retiring-key grace deadline (returning 401 `passport_expired` if no lifetime
remains, or 403 `passport_expired` if the passport is already expired). Tokens are audience-bound bearer credentials. A stolen
token can be replayed at that same door until it expires. Use TLS and deduplicate
`jti` yourself if your action must be single-use; the helper returns a compact
identity result, so applications needing `jti` can use `verifyAgentToken` with an
explicit trusted issuer and their own replay storage. Do not log bearer tokens.
See [the door example](../examples/door.mjs) for a small HTTP receiver.

## Python JWT verification

Install `PyJWT>=2.10` and `cryptography>=47` on a build that supports ML-DSA.
This example verifies version 2 agent tokens and version 6 receipts signed with
ML-DSA-44. Configure the issuer and exact token audience yourself. Provision
`trusted_keys` from trusted operator configuration. For each operational key,
verify its certificate against the independently pinned issuer root before
adding its `kid`, base64url-decoded `pub` bytes and certified `nbf` and `exp`
timestamps. Retain the certified signing windows for historical receipts.
The header's `kid` selects only from this configured set.

The token example checks a five-minute maximum age. Apply your own access rule
and use fresh signed revocation evidence when your policy requires it. For
receipts, also compare the verified authentication method, outcome and any
expected mission with your own records. See [receipt verification](integrations/verify-receipts.md)
for those checks and the SDK verifier, which also handles root-certified
SLH-DSA-SHA2-128s fallback signatures.

```python
import time

import jwt
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA44PublicKey
from jwt.algorithms import Algorithm


class MLDSA44Verifier(Algorithm):
    def prepare_key(self, key):
        return MLDSA44PublicKey.from_public_bytes(key)

    def verify(self, msg, key, signature):
        try:
            key.verify(signature, msg)
            return True
        except InvalidSignature:
            return False

    def sign(self, msg, key):
        raise NotImplementedError

    @staticmethod
    def from_jwk(jwk):
        raise NotImplementedError

    @staticmethod
    def to_jwk(key, as_dict=False):
        raise NotImplementedError


# Register once at process startup.
jwt.register_algorithm("ML-DSA-44", MLDSA44Verifier())
ISSUER = "https://passcontrol.vertias.eu"
AUDIENCE = "https://orders.example"


def decode_signed(token, trusted_keys, typ, ver, extra_claims=(), **options):
    if len(token) > 65536:
        raise ValueError("Oversized JWT")
    header = jwt.get_unverified_header(token)
    if (header.get("typ") != typ or header.get("alg") != "ML-DSA-44"
            or not isinstance(header.get("kid"), str) or not header["kid"]
            or "crit" in header or "b64" in header):
        raise ValueError("Unsupported JWT header")
    # Local configuration maps kid to (raw public key bytes, nbf, exp).
    public_key, nbf, exp = trusted_keys[header["kid"]]
    claims = jwt.decode(
        token, public_key, algorithms=["ML-DSA-44"], issuer=ISSUER,
        options={"require": ["iss", "sub", "agid", "jti", "iat", "ver", *extra_claims],
                 "strict_aud": True}, **options,
    )
    if (type(claims["ver"]) is not int or claims["ver"] != ver
            or not all(isinstance(claims[k], str) and claims[k] for k in ("sub", "agid", "jti"))
            or type(claims["iat"]) is not int or not nbf <= claims["iat"] < exp):
        raise ValueError("Invalid JWT claims or signing window")
    return claims


def check_agent(token, trusted_keys):
    claims = decode_signed(
        token, trusted_keys, "passcontrol-agent+jwt", 2,
        extra_claims=("aud", "exp", "pid"), audience=AUDIENCE,
    )
    if (type(claims["exp"]) is not int or claims["exp"] <= claims["iat"]
            or ("nbf" in claims and type(claims["nbf"]) is not int)
            or not 0 <= time.time() - claims["iat"] <= 300
            or not claims["sub"].startswith("slh1.")
            or not isinstance(claims["pid"], str) or not claims["pid"].startswith("pass1.")):
        raise ValueError("Invalid agent token claims")
    return claims


def check_receipt(token, trusted_keys, expected_subject, expected_agent):
    claims = decode_signed(token, trusted_keys, "passcontrol-receipt+jwt", 6)
    if claims["sub"] != expected_subject or claims["agid"] != expected_agent:
        raise ValueError("Receipt identity mismatch")
    return claims
```

## Availability and offline verification

There is **no uptime guarantee** yet; the hosted service uses free infrastructure
tiers. Signature verification is offline after obtaining trusted public keys.
Keep the public keys needed to check historical receipts. A fresh token still
requires minting, and optional fresh revocation information still requires a
recent signed list. An outage does not extend a token's age or a list's freshness.
Heavy doors should cache keys and signed lists instead of polling live passport
lookups. Local verification never requires a PassControl account.

## Web Bot Auth


Core instances expose `GET /agents/{id}/keys` for canonical `slh1.` passport IDs.
The `application/http-message-signatures-directory+json` response contains
`{ root, passes }`. The root is an SLH-DSA public JWK. Pass entries carry only
`pid`, `nbf`, `exp`, and `revoked_at`, with up to 50 entries. Owned passports
with no passes can have an empty directory. An owned grace key can still be
looked up during its grace window. The gateway records ownership in
`passport_owned_at`. No account or operational state is published.

`GET /agents/{id}/passes/{pid}` provides the signed certificate and
`revoked_at`. Both URLs continue serving retained pass evidence after account
deletion. The 30-lookups-per-IP-per-minute limit runs before database reads.
Over-limit reads return 429 with `Retry-After: 60`. Unavailable lookups return
503. The directory rechecks evidence before answering 304 for a matching ETag.

An `slh1.` passport signs each request with its current registered
ML-DSA-44 boarding pass.

```js
import { createPassManager, signAgentRequest } from "passcontrol/sdk";
import { verifyAgentRequest } from "passcontrol/verify";

const issuer = "https://passcontrol.vertias.eu";
const passes = createPassManager({
  origin: issuer, passportId, passportSecret, now: Date.now, fetch,
});
const outbound = await passes.withPass(pass =>
  signAgentRequest(new Request("https://door.example/jobs"), {
    passportId, pass, issuer, expiresIn: 60,
  }));
const response = await fetch(outbound);

// At the door, configure the instance root pin and use the original public request URL.
const instanceRootThumbprint = process.env.PASSCONTROL_INSTANCE_ROOT_THUMBPRINT;
if (!instanceRootThumbprint) throw new Error("Missing instance root thumbprint");
const identity = await verifyAgentRequest(incomingRequest, {
  trustedIssuers: [issuer],
  pinnedRoots: { [issuer]: instanceRootThumbprint },
  revocation: { maxAgeSeconds: 300 },
});
if (!identity.ok) throw new Error(identity.reason);
if (!allowedPassports.has(identity.passport)) throw new Error("Access declined");
```

The signer returns a new request and preserves its headers and body. It emits
`Signature-Input`, `Signature`, and dictionary-form `Signature-Agent` with
label `pc`. The signature covers `@authority`, `@method`, `@target-uri`, and
`"signature-agent";key="pc"`. The signed parameters include integer
`created` and `expires`, the pass ID as `keyid`, a `tag`, and a fresh
`nonce`. Omit `alg`. Encode the 2,420-byte signature in standard base64 with
one trailing `=` inside the RFC 9421 byte sequence.

The door reads the certificate at `/agents/{passport}/passes/{pid}`. It
checks that the certificate chains to the passport named in
`Signature-Agent`, that `created` is within `[nbf, exp]`, and that any
recorded pass revocation is later than `created`. It also verifies fresh
signed whole-passport and per-passport revocation documents. Unavailable or
stale evidence fails closed. Each signature header is limited to 8,192
characters and the pass directory response to 65,536 bytes.

Success returns `{ ok: true, passport, issuer, keyid, signatureAgent, nonce,
expires, notPermission }`. The issuer must be an exact trusted HTTPS origin.
The verifier rejects redirects and private directory hosts. Configure the
issuer's instance root thumbprint with `pinnedRoots` to verify its signed
revocation documents. Pass `trustOnFirstUse: true` only if you intend to
trust the anchor served by the configured issuer.

Body bytes are not covered by this profile. `Agent-Token`, when present, is always covered; a verifier refuses an uncovered token. `PassControl-Act`, when present, is also covered. It identifies a
passport making this request, and does not authorize the operation or authenticate
its payload. Exact replay to the same method and URI remains possible until expiry;
provide `seenNonce` for replay protection. `MemorySeenNonce` is for one process
and low volume. `new MemorySeenNonce(capacity = 10_000, perPassportCapacity = 1_000)`
limits both total entries and entries per passport. Reaching either limit refuses
with `replay`; unexpired nonces are never evicted, and expired entries free their
slots. Production doors should back `SeenNonce` with shared storage, such as Redis
`SET NX` with expiry. Implement atomic `claim(key, expiresAt, passport?)`, where
`key` is `issuer|passport|nonce` and `expiresAt` is Unix seconds; the verifier passes
the passport separately for quota enforcement. Existing two-argument custom stores
remain compatible. Store errors fail closed. Live-check idempotency is separate:
an exact successful commit returns its stored answer once again. A signature
copied to another host, method or target URI fails verification. No future-created
or expired signature is accepted, and both age and total signature lifetime must
fit `maxAgeSeconds` (default 300).

This implements a deliberately narrow profile of
[RFC 9421](https://www.rfc-editor.org/rfc/rfc9421.html) and the
[current IETF Web Bot Auth protocol draft](https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/).
Unchecked draft interoperability points: compatibility with older bare-string headers;
the full structured-field grammar and multiple signer composition; directory proof
signatures when keys are hosted by someone else; optional key `nbf`/`exp` and
revocation cache policy; and stable identity through passport rotation. This
implementation uses the current dictionary form, direct HTTPS directory resolution,
caller-selected per-passport URLs, optional enforced JWK dates, and mandatory
revalidation. The per-agent path is an explicit PassControl choice rather than the
draft's optional well-known domain directory. External verifier interoperability
has not been tested.


## Mandate request profile (Cloud)

Subscription agents and API-key agents use the same passport signing path. No model
credential or subscription login is involved.
The local subscription hook fails open if the hook or sidecar is down; the door’s live mandate check fails closed.
The key-never-left proof does not apply to subscription model calls because PassControl holds no provider key for them.

A door pass for an active public mandate contains `mnd: {id, hash}`. `verifyAgent`
returns this reference. The hash commits to the current canonical public clauses.
A valid token alone grants no permission.

`signAgentRequest(request, {passportId, pass, issuer, mandate: {id, act,
amount: {value: 4999, currency: "EUR"}, commit: true}})` covers `Agent-Token` and
`PassControl-Act`. Set `Agent-Token` on the input Request. For post-quantum
passports, the mandate request must be signed by the same boarding pass (`keyid`)
that minted its `Agent-Token` (`pid`); a mismatch or a root token returns
`outside` / `invalid_proof`. Minting the token with `createAgentTokenProof` and
signing with `signAgentRequest` inside one `createPassManager().withPass(...)`
callback (as the SDK examples and MCP `sign_door_request` tool do) keeps both on
the same pass. `PassControl-Act` is
base64url UTF-8 JSON in the exact field order emitted by `mandateIntentValue`:
id, act, optional amount (value, currency), commit. The live check compares it to
the check body. Changing amount, act or commit requires a new agent signature.
`nonce` is required (22–128 base64url characters); the signer supplies 24 random
bytes. Exactly two intent tags exist: `web-bot-auth` for plain identity and
`passcontrol-mandate` (`MANDATE_REQUEST_TAG`) when the token carries `mnd`.
The tag is a signal; token verification remains necessary.

`GET /api/public/v1/mandates/{id}` returns generated sentences, the status and, only while
the status is `active` or `scheduled`, a credential. An approved, enforced mandate whose
start time is still ahead reports `scheduled` and `startsAt` (UTC); its credential carries
`nbf` and is not in force before that time. A revoked, completed, expired or stopped mandate,
or a Shadow trial (status `trial`, even before its start), answers with its status and
sentences and no credential. Expiry takes priority over scheduled and trial states.
The credential is `dc+sd-jwt`, with the custom
`eu.vertias.passcontrol.mandate.act.2` type for post-quantum credentials and one
`eu.vertias.passcontrol.constraints.special.1` constraint containing the clauses.
The credential and live mandate expire at the earliest clause deadline. All clauses are mandatory disclosures: the SD-JWT has zero disclosures and a
trailing `~`. For version 2, `cnf.jwk` names the passport root AKP public key.
The holder proves possession with a current boarding pass certified by that root. `private_hash` commits
to the canonical private mission, including its secret nonce; `public_hash` is the
hex SHA-256 of the canonical public array. PassControl's live check evaluates the clauses
it stored, never a presented credential; a door that evaluates the credential itself MUST
treat an unknown constraint type as failing (the AP2 rule). The SDK exports `evaluateMandateCredential` for local evaluation, including rejection of
unknown constraint types. It cannot check live revocation or spend; doors still call
`POST /api/public/v1/mandates/{id}/check` before acting.
This is a custom AP2-framework issuance profile. It does not implement AP2 payment
mandates, delegate chains or SD-JWT+KB presentations; live proof is Web Bot Auth.
A door trusting other issuers must explicitly configure that trust.

`POST /api/public/v1/mandates/{id}/check` accepts `{request: {method, targetUri,
headers}, act, amount?, commit}`. Forward the three signature headers,
`Agent-Token` and `PassControl-Act`. Amounts are non-negative integer minor units
in the clause's exact ISO 4217 currency. There is no currency conversion and no
comparison with the mission's gateway model budget. The door origin comes only
from the verified token's `aud`, which must equal the signed target URI's origin.
Body `where` and `origin` fields are ignored. Only special named-door clauses exist: a mission with any
other kind is refused when it is written (`general_not_built`), so the live check never sees one
and never answers with that reason.

Answers are `inside` (zero-based clause index and remaining), `outside` (clause or
null and reason, with `narrowed_since` on a stale public hash), `revoked`, `expired`
or `stopped`. A Shadow trial mission authorises nothing: it answers `outside` /
`trial` and counts nothing. A successful commit atomically reserves and durably records one act;
a peek counts nothing. Counting failures answer `outside` / `cannot_count`.
Identical signed commits are counted once and return the same stored answer while
the mandate remains active and current; stops, revocation and expiry take priority.
No answer decides the receiving door's own authorization policy or moves money.

Subscription agents can use the MCP `sign_door_request` tool. It selects or
renews the boarding pass, mints an agent token, checks a peek, then returns a
fresh signed request. For a pinned gateway root, start
`passcontrol mcp --root-thumbprint <thumbprint>`. It never sends that request to
the target. The receiving door still makes its live committing check when acting.

Authenticated outside decisions also carry refusal receipts when signing is available;
a stale reference receipt records both claimed and current public hashes. These are
not counted. A door-act receipt attests a reservation or refusal, never completion
of a purchase. Receipt `cost: 0` refers only to model/API usage; door money lives in
`door.amount` in its own currency. The seal independently checks counted door acts;
refusal receipts attest the issuer’s live decision, whose full ledger may be absent.

The receiving door derives the act and amount from the operation it is about to
perform and compares them to the signed intent. HTTP body bytes remain outside
this signature profile. A returned signed request does not attest its body bytes.

Disposable demo artifacts carry optional `sandbox: { approval: string }` disclosure.
It is additive on public mandate `data`, signed mandate credentials, Agent-Token
claims, live mandate answers (including peeks and ended mandates), and successful
SDK `verifyAgent` / `evaluateMandateCredential` results. The SDK `checkMandate`
answer preserves it. Values describe the approval: `passkey`, `demo key, not your
device`, or `sandbox` when only the tenant flag is available. It never grants
permission or attests a real owner. Absence does not establish ownership.
The Cloud-only `sealMission` helper (absent from the public SDK) adds the same optional output field from supplied sandbox evidence;
its offline result has no DB access and does not alter signed approval bytes.

## Hourly receipt checkpoints

The issuer publishes an SLH-DSA checkpoint for each sealed, nonempty hour,
capping each batch at 4,500 rows (overflow receipts remain `pending` until sealed
in a following hour). Public checkpoint reads share a 60-request limit per IP per
minute. Sealed checkpoint details, inclusion proofs, and completed feed pages
(non-null `next_after`) are served with `Cache-Control: public, max-age=31536000,
immutable`; feed tails (`next_after: null`), pending responses, and errors use
`no-store`.

| Request | Successful response |
| --- | --- |
| `GET /api/public/v1/checkpoints?after=SEQ` | `{ "checkpoints": [{ "seq": 0, "jws": "…" }], "next_after": null }` |
| `GET /api/public/v1/checkpoints/SEQ` | `{ "seq": 0, "jws": "…" }` |
| `GET /api/public/v1/receipts/ID/inclusion` | `{ "seq": 0, "leaf_index": 0, "tree_size": 1, "proof": [] }` |

Omit `after` to start at genesis. A page contains up to 100 checkpoints in
sequence order. Continue with the returned `next_after` when it is a number.
Sequences use canonical non-negative safe integers. The receipt ID is the
lowercase UUIDv4 in the signed `jti` claim. If the issuer has no published proof
for that ID, the response is HTTP 404 with `{"error":{"code":"pending"}}`.

Inclusion uses SHA-256 over `0x00 || UTF-8(compact_receipt_JWS)`. Each proof entry
is one 32-byte sibling hash, encoded as 64 lowercase hex characters, ordered
from leaf to root. Starting at the zero-based leaf index, use index parity and
the level width to derive the sibling's side. Promote an unpaired final node
unchanged. Internal pairs hash `0x01 || left || right`. The signed root and
predecessor digest use unpadded base64url.

Check the compact JWS under the issuer's root-certified checkpoint key with
protected `typ` equal to `passcontrol-checkpoint+jws` and certificate
`use: "checkpoint"`. Validate the certificate at the signed `built_at` time.
Sequence zero has a null `prev`. Each subsequent `prev` is SHA-256 of the exact
previous compact checkpoint JWS. Verify the signed sequence and tree size
against the proof before checking the path.

`verifyReceipt` from `passcontrol/verify`, `passcontrol verify receipt`, and the
Python receipt checker report post-quantum finality separately from signature
validity. Pass `checkpointCache` (a `Map`) next to `jwksCache` to reuse verified
online checkpoints across calls; when `jwksCache` is passed without
`checkpointCache`, verified checkpoints share the `jwksCache` lifetime by default.
Each receipt still performs its own inclusion lookup and proof check. If an online
inclusion lookup returns `pending` and the optional self-host wake-up call fails
or times out (for example during a slow seal or backoff), the JS and Python
verifiers preserve `pending` rather than downgrading it to `unverified`. The
online receipt check validates the target checkpoint's link to its immediate
predecessor. Use `verifyCheckpointChain` on the ordered feed from genesis to
verify every link.

Self-hosted instances seal a completed hour lazily on the first feed read; a
failed build enters a 120-second cooldown while existing sealed checkpoints
continue to be served. Set
`CHECKPOINT_SCHEDULER_ENABLED=true` when an external scheduler already calls
`/api/checkpoints/build` hourly. Operators can trigger a seal with
`passcontrol checkpoints build --issuer https://your-instance.example`.

## Ed25519 archive seal

At cutover an issuer can freeze a commitment to every stored Ed25519 call
receipt, gateway-ending receipt, stored door-act receipt, spend statement and
session seal. This includes every workspace and any sandbox still present.
The archive keeps hashes and positions, so a later account deletion or sandbox
purge leaves existing proofs available.

The archive excludes agent tokens, CRLs, mandate credentials, refused door-act
receipts that were returned without being stored, and sandboxes purged before
cutover. The first three are short-lived. Refused door-act receipts and artifacts
from already-purged sandboxes have no archive proof after an Ed25519 break.

| Request | Successful response |
| --- | --- |
| `GET /.well-known/passcontrol-archive-seal.json` | `{ "jws": "…" }` |
| `GET /.well-known/passcontrol-archive-leaves.csv` | CSV with columns `jws_sha256,leaf_hash,leaf_index` |
| `GET /api/public/v1/archive/inclusion?jws_sha256=HASH` | `{ "leaf_index": 0, "leaf_count": 1, "proof": [] }` |

Compute `HASH` as lowercase hexadecimal SHA-256 over the UTF-8 bytes of the
exact compact JWS, with no trailing newline. The proof endpoint accepts a
single 64-character hash. Its limit is 60 requests per IP address per minute.
An unknown hash and an unfrozen archive return the same `404 not_found`.
If the request limit or proof store is unavailable, the endpoint returns 503.
The seal and CSV each return 404 until published.

The compact seal header contains exactly `alg`, `typ` and `kid`. Require
`SLH-DSA-SHA2-128s`, `passcontrol-archive-seal+jws` and the independently
pinned instance root thumbprint. The signed payload contains exactly `v`
(version 1), `iss` (issuer origin), `root` (an unpadded base64url SHA-256 hash,
or null for an empty archive), `leaf_count`, `cutover` (Unix seconds), and
`ed25519_kids` (archived Ed25519 key thumbprints). A receipt's signed `iat`
must be at or before cutover, and its header `kid` must appear in that list.

A leaf is SHA-256 of byte `00` followed by the UTF-8 JWS. Identical artifacts
share the first occurrence in ascending source name, creation time and row ID
order. A parent is SHA-256 of byte `01` followed by its left and right child
hashes. An unpaired node is promoted unchanged. Proof hashes are 64 lowercase
hex characters in fold order. Derive which sibling steps exist and their side
from the reported index and the signed leaf count. Reject any missing or
leftover steps. The CSV lets a verifier reconstruct paths without querying the
issuer.

When `pinnedRoots` configures an issuer root, ordinary Ed25519 verification
checks `/.well-known/passcontrol-archive-seal.json` (or a caller-supplied
`archive.seal`) to enforce the cutover timestamp. An HTTP 404 from the seal URL
means no cutover is published. A network error, timeout, unexpected status,
malformed seal, or missing pinned root key fails closed with
`archive_unavailable`. A verifier should fail closed and retry later rather than
accepting the legacy artifact or treating it as forged. Without a configured pin,
ordinary legacy verification skips cutover discovery.
