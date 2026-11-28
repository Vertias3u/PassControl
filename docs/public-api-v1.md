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
| `GET /.well-known/jwks.json` | Public Ed25519 signing keys obtained from an issuer you already trust over HTTPS. | That an arbitrary issuer deserves trust. A JWKS is not itself an identity check. |
| `POST /api/auth/agent-token` | Its signed token attests that the passport holder authenticated to the issuer, for one audience and a short time, with the published owner snapshot if any. Minting requires the passport's signature; checking is anonymous. | Permission, current status after issuance, a unique physical agent, or resistance to replay within its bearer lifetime. |
| `GET /.well-known/passport-revocations` | The issuer signed permanent passport/delegation deaths and their effective deadlines, as of signed `iat`. | That an absent passport exists or is active. Expiry, suspension and kill state are excluded. |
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

The JWKS has `keys`, each with string `kty`, `crv`, `x`, `alg`, `use`, and `kid`.
Only public key material is returned. Agent-token claims are `iss`, `sub` (passport
ID), `aud`, `jti`, integer `iat` and `exp` in seconds, `agid` (agent identifier, never
an account ID), `own` (null or `{ kind, sub, tier, vat }`), and integer `ver`, plus
the metadata fields. `vat` is string or null. Optional `nbf` is enforced if present.
Headers use `alg: "EdDSA"`, `typ: "passcontrol-agent+jwt"`, and a published `kid`.

The signed list uses `typ: "passcontrol-crl+jws"`. Its claims are `iss`, integer
`iat`, `fmt: "passcontrol.revocations"`, integer `v`, metadata fields, `covers`,
`entries`, `delegations`, and `delegationWatermarks`. Passport entries are
`{ id, notValidAfter }`; delegation entries add `jti`; watermark entries instead
add `issuedAtOrBefore`. Deadlines are ISO strings. `covers.includes` names
`revoked`, `rotated`, `delegation_revoked`, `delegation_watermark`;
`covers.excludes` names `expired`, `suspended`, `kill_switch`. The list is a
revocation feed, not an agent directory. There is no active-passport listing.

## Node: present and check at a door

Use the existing **`passcontrol`** npm package and the exact import
**`passcontrol/verify`**. Do not install a similarly named verifier package.

```js
import { verifyAgent } from "passcontrol/verify";

const identity = await verifyAgent(tokenFromAuthorizationHeader, {
  audience: "orders.example", // exactly the audience requested at minting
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
`unknown_key`, `bad_signature`, `wrong_type`, `unsupported_version`, `malformed`,
`claims`, `wrong_audience`, `expired`, `not_yet_valid`, `too_old`, `invalid_options`,
`jwks_unreachable`, `revoked`, `stale_revocations`, and `revocation_unavailable`.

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
3 seconds; JWKS is capped at 64 KiB and the list at 1 MiB. Documents are cached in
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

The agent requests a token for this door by signing the agent-token proof and
calling `POST /api/auth/agent-token`; see the
[agent-token proof format](../DOCUMENTATION.md#agent-to-agent-tokens). Tokens are EdDSA only. They are audience-bound bearer credentials: a stolen
token can be replayed at that same door until it expires. Use TLS and deduplicate
`jti` yourself if your action must be single-use; the helper returns a compact
identity result, so applications needing `jti` can use `verifyAgentToken` with an
explicit trusted issuer and their own replay storage. Do not log bearer tokens.
See [the door example](../examples/door.mjs) for a small HTTP receiver.

## Python: check a JWT against the JWKS

Install `PyJWT[crypto]`. This checks a token against a **fixed trusted issuer**, not
against an issuer or key URL chosen by the token. It enforces audience, expiry,
not-before, a five-minute maximum age, type, version and exact key ID. It performs
no revocation check; add signed-list verification with a freshness requirement if
your decision needs it. A busy Python door should cache and revalidate the JWKS.

```python
import json, time, urllib.request
import jwt

ISSUER = "https://passcontrol.vertias.eu"
AUDIENCE = "orders.example"
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("Key redirect refused")

def check_agent(token):
    header = jwt.get_unverified_header(token)
    untrusted = jwt.decode(token, options={"verify_signature": False})
    if untrusted.get("iss") != ISSUER:
        raise ValueError("untrusted_issuer")
    if (header.get("alg") != "EdDSA" or
        header.get("typ") != "passcontrol-agent+jwt" or
        not isinstance(header.get("kid"), str) or not header["kid"] or
        "crit" in header or "b64" in header):
        raise ValueError("Unsupported token header")
    opener = urllib.request.build_opener(NoRedirect)
    with opener.open(ISSUER + "/.well-known/jwks.json", timeout=3) as response:
        raw = response.read(65537)
    if len(raw) > 65536:
        raise ValueError("Oversized JWKS")
    keys = json.loads(raw)["keys"]
    key = next(k for k in keys if k.get("kid") == header["kid"] and
               k.get("kty") == "OKP" and k.get("crv") == "Ed25519" and
               k.get("alg", "EdDSA") == "EdDSA" and k.get("use", "sig") == "sig")
    claims = jwt.decode(token, jwt.PyJWK.from_dict(key).key,
                        algorithms=["EdDSA"], audience=AUDIENCE, issuer=ISSUER,
                        options={"require": ["iss", "sub", "aud", "jti", "iat", "exp", "agid", "ver"]})
    if claims["aud"] != AUDIENCE or claims["ver"] != 1:
        raise ValueError("Wrong audience or version")
    if type(claims["iat"]) is not int or type(claims["exp"]) is not int:
        raise ValueError("Invalid timestamps")
    if not 0 <= time.time() - claims["iat"] <= 300:
        raise ValueError("Token too old or issued in future")
    return claims  # Identity only. Apply your own permission rule next.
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


Core instances expose `GET /agents/{id}/keys`. Here `id` is a canonical passport
public key (43 base64url characters), never a dashboard agent UUID. The directory
publishes the CURRENT owned passport key and its independently owned grace key
until the grace deadline. The current passport must have `passport_owned_at` set.
Suspended, expired, revoked, unowned and unknown passports return the same 404;
keys with effective tombstones never appear. A future tombstone schedules the end
of a grace window and does not end it early. An owned grace id may select the same
directory during that window. Rotation changes the current passport id, so agents
should update their configured directory selector after rotation.

The response is a JWK set `{ keys: [...] }` with media type
`application/http-message-signatures-directory+json`. Each public Ed25519 key has
`kty`, `crv`, `x`, `kid` (RFC 7638 SHA-256 JWK thumbprint), `use: "sig"`, and
`alg: "EdDSA"`. No owner, budget or operational state is published. Rate limiting
runs before every database read, including ETag revalidation: 30 lookups per IP
per minute, then 429 with `Retry-After: 60`. Malformed ids do not reach a lookup.
Outages return 503. Successful answers carry ETag and
`Cache-Control: public, no-cache, must-revalidate`; a matching ETag returns 304
only after eligibility and tombstones have been checked again.

```js
import { signAgentRequest } from "passcontrol/sdk";
import { verifyAgentRequest } from "passcontrol/verify";

const outbound = await signAgentRequest(new Request("https://door.example/jobs"), {
  passportId,                  // current directory selector, or owned grace id
  privateKey,                  // 32-byte Ed25519 seed or canonical base64url
  issuer: "https://passcontrol.vertias.eu",
  expiresIn: 60,               // default 300; allowed 1..300 seconds
});
const response = await fetch(outbound);

// At the receiving service, pass the request with its original public URL:
const identity = await verifyAgentRequest(incomingRequest, {
  maxAgeSeconds: 300,
  // trustedIssuers: ["https://your-instance.example"], // replaces default
});
if (!identity.ok) throw new Error(identity.reason);
if (!allowedPassports.has(identity.passport)) throw new Error("Access declined");
```

The signer returns a new Request and preserves its headers and Body. It emits
`Signature-Input`, `Signature`, and dictionary-form `Signature-Agent` with label
`pc`, whose value is the full HTTPS directory URL. The RFC 9421 signature covers
`@authority`, `@method`, `@target-uri`, and `"signature-agent";key="pc"` and binds
integer `created`, `expires`, the thumbprint `keyid`, `alg="ed25519"`, and
`tag="web-bot-auth"` and a required random `nonce`. The receiving verifier accepts other single labels and
component/parameter ordering, requiring those base components, any present token/intent components, and six
parameters. It deliberately accepts only this strict canonical serialization
profile: no additional signatures or unrecognised components, parameters, or legacy
bare-string Signature-Agent. It is not a general RFC 9421 parser.

Success is `{ ok: true, passport, issuer, keyid, signatureAgent, nonce, expires, notPermission }`.
`passport` is the directory selector; `keyid` names the actual signing key, which
may be the grace key. The issuer vouches for that key's association with that
directory. This response supplies no owner identity or verification tier.
`notPermission` is the same text returned by `verifyAgent`. Failures return
`{ ok: false, reason }`; reasons are `malformed`, `invalid_options`,
`untrusted_issuer`, `unsupported_algorithm`, `expired`, `not_yet_valid`, `too_old`,
`directory_unavailable`, `unknown_key`, `bad_signature`, and `replay`.
A directory HTTP 404 means `unknown_key` (including an unknown or stopped agent).
Network failures and 5xx responses mean `directory_unavailable`; both fail closed.

The verifier shares `verifyAgent`'s exact ASCII HTTPS-origin trust rules and trusts
only `https://passcontrol.vertias.eu` by default. It accepts only the per-agent
directory path under an explicitly trusted issuer. Localhost, local names, private
IPv4 ranges and IPv6 literals are additionally refused, even if configured as
trusted. Redirects, non-directory media types, bodies over 64 KiB, and fetch/body
times over 3 seconds fail closed. Every verification revalidates the directory;
ETags save bytes but never extend a revoked key's life. Concurrent reads share a
fetch. The caller must control its trusted issuers' DNS and provide a fetch that
honors redirect policy; this portable SDK does not pin DNS answers or provide a
network-level egress firewall. Verify the original public URL when using a reverse
proxy; do not reconstruct it from untrusted Forwarded headers.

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

`signAgentRequest(request, {passportId, privateKey, issuer, mandate: {id, act,
amount: {value: 4999, currency: "EUR"}, commit: true}})` covers `Agent-Token` and
`PassControl-Act`. Set `Agent-Token` on the input Request. `PassControl-Act` is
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
`eu.vertias.passcontrol.mandate.act.1` type and one
`eu.vertias.passcontrol.constraints.special.1` constraint containing the clauses.
The credential and live mandate expire at the earliest clause deadline. All clauses are mandatory disclosures: the SD-JWT has zero disclosures and a
trailing `~`. `cnf.jwk` names the passport Ed25519 public key. `private_hash` commits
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

Subscription agents can use the MCP `sign_door_request` tool: it mints a door pass,
checks a peek, then returns a fresh signed request. It never sends that request to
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
