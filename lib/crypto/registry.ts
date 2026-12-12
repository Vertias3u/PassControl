export { acceptSignature, latticeSignaturesRefused, LATTICE_REFUSAL, SIGNATURES_PAUSED } from "../../cli/artifact-policy.mjs";
export { parsePassportId } from "../../cli/pq-core.mjs";

export type CryptoPrimitive =
  | "signature"
  | "mac"
  | "hash"
  | "ae"
  | "drbg"
  | "comparison"
  | "key-agreement"
  | "other";

export type CryptoUse = {
  id: string;
  purpose: string;
  algorithm:
    | "Ed25519"
    | "HS256"
    | "HMAC-SHA256"
    | "SHA-256"
    | "AES-256-GCM"
    | "P-256"
    | "CSPRNG"
    | "constant-time-compare"
    | string;
  primitive: CryptoPrimitive;
  library:
    | "@noble/curves"
    | "@noble/hashes"
    | "jose"
    | "node:crypto"
    | "webcrypto"
    | "supabase"
    | "postgres"
    | string;
  quantumSafe: boolean;
  files: readonly string[];
};

function freezeUse(use: CryptoUse): CryptoUse {
  return Object.freeze({
    ...use,
    files: Object.freeze([...use.files]),
  });
}

/** Production modules allowed to access Ed25519 and post-quantum primitives directly, by primitive family. */
export const CRYPTO_PRIMITIVE_ALLOWLIST = Object.freeze({
  ed25519: Object.freeze([
    "cli/ed25519-signing.mjs",
    "cli/ed25519-verification.mjs",
  ] as const),
  pq: Object.freeze([
    "cli/pq-core.mjs",
  ] as const),
} as const);

/** All production modules allowed to access any direct Ed25519 or post-quantum primitive. */
export const CRYPTO_PRIMITIVE_MODULES = Object.freeze([
  ...CRYPTO_PRIMITIVE_ALLOWLIST.ed25519,
  ...CRYPTO_PRIMITIVE_ALLOWLIST.pq,
] as const);

/**
 * Declarative registry of every cryptographic use in PassControl.
 * Guarded by tests/crypto-registry-drift.test.ts and consumed by
 * lib/crypto/generate-cbom.mjs to emit a CycloneDX 1.6 CBOM.
 */
export const CRYPTO_REGISTRY: readonly CryptoUse[] = Object.freeze([
  freezeUse({
    id: "receipt-signing",
    purpose: "Sign proxied call receipts as compact EdDSA JWS artifacts with the deployment instance key.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/jws.ts",
      "lib/crypto/instanceKey.ts",
      "cli/ed25519-signing.mjs",
    ],
  }),
  freezeUse({
    id: "receipt-request-digest",
    purpose: "Compute SHA-256 digests of client request bytes bound into signed call receipts.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: ["lib/receipt.ts"],
  }),
  freezeUse({
    id: "receipt-and-artifact-verification",
    purpose: "Verify EdDSA compact JWS receipts, agent tokens, statements, session seals, CRLs, and mandate credentials across server, SDK, and CLI verifiers using cofactorless (RFC 8032 §5.1.7 strict equation) Ed25519 verification.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/jws.ts",
      "lib/crypto/ed25519.ts",
      "sdk/verify.ts",
      "cli/verify.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "jwks-and-instance-keys",
    purpose: "Derive Ed25519 instance public keys and key IDs for JWKS publication and key rotation.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/instanceKey.ts",
      "lib/crypto/ed25519.ts",
      "cli/instance-key.mjs",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-thumbprint.mjs",
    ],
  }),
  freezeUse({
    id: "jwk-thumbprint-hashing",
    purpose: "Compute RFC 7638 SHA-256 JWK thumbprints for Ed25519 instance kids and HTTP signature key IDs.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: [
      "cli/ed25519-thumbprint.mjs",
      "lib/crypto/ed25519.ts",
      "cli/instance-key.mjs",
      "sdk/agent-request.ts",
    ],
  }),
  freezeUse({
    id: "passport-challenge-and-registration-proofs",
    purpose: "Verify legacy passport ownership proofs and support legacy tooling and secret detection.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
      "lib/crypto/ed25519.ts",
      "lib/auth/passport-proof.ts",
      "lib/auth/passport-secret-detect.ts",
      "sdk/passcontrol.ts",
    ],
  }),
  freezeUse({
    id: "workspace-restore-passport-notes",
    purpose: "Preserve legacy passport IDs as notes on keyless workspace restores while rejecting small-order encodings.",
    algorithm: "Ed25519",
    primitive: "other",
    library: "@noble/curves",
    quantumSafe: false,
    files: ["lib/workspace-import.ts", "cli/ed25519-verification.mjs"],
  }),
  freezeUse({
    id: "visa-minting-and-verification",
    purpose: "Mint, verify, and decode short-lived HS256 work-visa JWTs keyed by VISA_SECRET.",
    algorithm: "HS256",
    primitive: "mac",
    library: "jose",
    quantumSafe: true,
    files: ["lib/auth/visa.ts", "cli/mcp/gateway.mjs"],
  }),
  freezeUse({
    id: "agent-token-signing-and-verification",
    purpose: "Sign and verify EdDSA compact JWS agent-to-agent identity tokens issued under the deployment instance key.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/jws.ts",
      "lib/crypto/instanceKey.ts",
      "sdk/verify.ts",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "delegation-chain-signing-and-verification",
    purpose: "Sign and verify Ed25519 worker delegation chain links.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/ed25519.ts",
      "cli/delegation.mjs",
      "sdk/verify.ts",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "delegation-chain-hashing",
    purpose: "Hash delegation chains and parent links with SHA-256 to bind multi-hop delegation order and audit logs.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: ["lib/delegation/chain.ts", "cli/delegation.mjs", "sdk/verify.ts"],
  }),
  freezeUse({
    id: "http-agent-request-signatures",
    purpose: "Sign and verify RFC 9421 HTTP message signatures on outbound agent requests using Ed25519.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "sdk/agent-request.ts",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "mandate-credential-signing-and-verification",
    purpose: "Sign and verify EdDSA mandate credentials binding approved agent permissions.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/jws.ts",
      "sdk/verify.ts",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "mandate-and-mission-hashing",
    purpose: "Hash canonical mission documents, public mandate clauses, private mandate parts, and signed request headers with SHA-256.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: [
      "sdk/verify.ts",
    ],
  }),
  freezeUse({
    id: "statement-signing-and-verification",
    purpose: "Sign and verify EdDSA compact JWS spend statements issued under the deployment instance key.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/jws.ts",
      "lib/crypto/instanceKey.ts",
      "sdk/verify.ts",
      "cli/verify.mjs",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "statement-and-session-merkle-hashing",
    purpose: "Compute SHA-256 Merkle leaves, roots, inclusion proofs, and statement chain digests for spend statements and session seals.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: [
      "lib/merkle.ts",
      "lib/statement.ts",
      "sdk/verify.ts",
      "cli/verify.mjs",
    ],
  }),
  freezeUse({
    id: "session-seal-signing-and-verification",
    purpose: "Sign and verify EdDSA compact JWS session seals committing over a session's call receipts.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/jws.ts",
      "lib/crypto/instanceKey.ts",
      "sdk/verify.ts",
      "cli/verify.mjs",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "passport-revocation-list-signing-and-verification",
    purpose: "Sign and verify EdDSA compact JWS passport and delegation revocation lists (CRL).",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "lib/crypto/jws.ts",
      "lib/crypto/instanceKey.ts",
      "sdk/verify.ts",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "provider-key-cache-encryption",
    purpose: "Encrypt and decrypt cached provider keys, demo boarding passes, key-import handoffs, and device-login grants with context-bound AES-256-GCM.",
    algorithm: "AES-256-GCM",
    primitive: "ae",
    library: "webcrypto",
    quantumSafe: true,
    files: ["lib/crypto/aesgcm.ts", "lib/demo/shared-pass.ts"],
  }),
  freezeUse({
    id: "supabase-session-jwt-es256",
    purpose: "Inspect and pre-verify Supabase Auth ES256 session JWT headers and MFA assurance claims.",
    algorithm: "ES256",
    primitive: "signature",
    library: "jose",
    quantumSafe: false,
    files: ["middleware.ts", "lib/mfa.ts"],
  }),
  freezeUse({
    id: "supabase-session-jwt-rs256",
    purpose: "Inspect and pre-verify Supabase Auth RS256 session JWT headers and MFA assurance claims.",
    algorithm: "RS256",
    primitive: "signature",
    library: "jose",
    quantumSafe: false,
    files: ["middleware.ts", "lib/mfa.ts"],
  }),
  freezeUse({
    id: "password-recovery-ticket",
    purpose: "Issue and verify short-lived HS256 password recovery session tickets signed with VISA_SECRET.",
    algorithm: "HS256",
    primitive: "mac",
    library: "jose",
    quantumSafe: true,
    files: ["lib/auth/passwordRecovery.ts"],
  }),
  freezeUse({
    id: "derived-auth-hmac",
    purpose: "Derive purpose-specific non-extractable HMAC-SHA256 subkeys from VISA_SECRET and compute keyed passport source fingerprints.",
    algorithm: "HMAC-SHA256",
    primitive: "mac",
    library: "webcrypto",
    quantumSafe: true,
    files: ["lib/crypto/derived-auth-hmac.ts", "lib/passport-source-observation.ts", "app/api/auth/passes/route.ts"],
  }),
  freezeUse({
    id: "content-and-origin-hmac",
    purpose: "Compute keyed HMAC-SHA256 fingerprints for prompt-injection findings, redacted secret placeholders, tripwire origin addresses, and memory-custody entries.",
    algorithm: "HMAC-SHA256",
    primitive: "mac",
    library: "@noble/hashes",
    quantumSafe: true,
    files: [
      "lib/injection-guard.ts",
      "lib/secret-guard.ts",
      "cli/memory-custody.mjs",
    ],
  }),
  freezeUse({
    id: "node-hmac-tokens-and-ratelimit",
    purpose: "Derive local CLI sidecar caller tokens and Cloud beta application rate-limit subjects with Node HMAC-SHA256.",
    algorithm: "HMAC-SHA256",
    primitive: "mac",
    library: "node:crypto",
    quantumSafe: true,
    files: [
      "cli/sidecar-token.mjs",
    ],
  }),
  freezeUse({
    id: "recovery-code-hashing",
    purpose: "Hash normalized MFA recovery codes with SHA-256 via Web Crypto before persistence and verification.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "webcrypto",
    quantumSafe: true,
    files: ["lib/recoveryCodes.ts"],
  }),
  freezeUse({
    id: "credential-and-session-hashing-webcrypto",
    purpose: "Hash control-plane API keys, CLI device-login codes, demo session tokens, and rotated demo keys with SHA-256 via Web Crypto.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "webcrypto",
    quantumSafe: true,
    files: [
      "lib/apikeys.ts",
      "lib/device-codes.ts",
    ],
  }),
  freezeUse({
    id: "request-and-approval-fingerprinting",
    purpose: "Compute SHA-256 fingerprints for request approvals, tool approvals, Telegram prompt text binding, control idempotency, runaway loop detection, and operator action evidence.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "webcrypto",
    quantumSafe: true,
    files: [
      "lib/alerts/approvals.ts",
      "lib/approvals/fingerprint.ts",
      "lib/control/handler.ts",
      "lib/runaway.ts",
      "app/api/v1/tool-approvals/route.ts",
    ],
  }),
  freezeUse({
    id: "direct-key-and-edge-sha256",
    purpose: "Hash Direct Agent Keys, public document ETags, Redis replay-nonce keys, tripwire replay deduplication keys, and memory entry digests with SHA-256.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: [
      "lib/auth/direct-key.ts",
      "lib/public-api.ts",
      "lib/state/redis.ts",
      "cli/memory-custody.mjs",
    ],
  }),
  freezeUse({
    id: "cli-and-server-node-sha256",
    purpose: "Compute SHA-256 digests via node:crypto for beta invite tokens, sandbox session cookies, CLI lowered-key cache, OS key store IDs, sidecar hashes, and tooling scripts.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "node:crypto",
    quantumSafe: true,
    files: [
      "cli/lowered-keys.mjs",
      "cli/passport-key-store.mjs",
      "cli/sidecar.mjs",
      "cli/injection-sidecar.mjs",
      "cli/tripwires.mjs",
      "cli/tripwire-sidecar.mjs",
      "scripts/check-test-skips.mjs",
      "scripts/seed.mjs",
    ],
  }),
  freezeUse({
    id: "constant-time-compare-edge",
    purpose: "Compare cron secrets and signup invite codes in constant time on the Edge runtime.",
    algorithm: "constant-time-compare",
    primitive: "comparison",
    library: "custom",
    quantumSafe: true,
    files: [
      "lib/crypto/constantTime.ts",
      "lib/invite-code.ts",
      "app/api/cron/reconcile/route.ts",
    ],
  }),
  freezeUse({
    id: "constant-time-compare-node",
    purpose: "Compare local CLI sidecar caller keys and stored passport secrets in constant time via node:crypto.",
    algorithm: "constant-time-compare",
    primitive: "comparison",
    library: "node:crypto",
    quantumSafe: true,
    files: ["cli/passport-key-store.mjs", "cli/sidecar-token.mjs"],
  }),
  freezeUse({
    id: "csprng-webcrypto",
    purpose: "Generate cryptographically random tokens, nonces, IVs, CSP nonces, recovery codes, device codes, passkey challenges, and ticket and correlation UUIDs via Web Crypto.",
    algorithm: "CSPRNG",
    primitive: "drbg",
    library: "webcrypto",
    quantumSafe: true,
    files: [
      "app/api/auth/agent-token/route.ts",
      "app/api/auth/challenge/route.ts",
      "app/api/auth/delegated/route.ts",
      "app/api/control/v1/agents/[id]/budget/rebuild/route.ts",
      "app/api/control/v1/workspace/import/route.ts",
      "app/api/v1/[provider]/[...path]/route.ts",
      "app/api/v1/svc/[service]/[...path]/route.ts",
      "app/dashboard/actions.ts",
      "bin/passcontrol.mjs",
      "cli/delegation.mjs",
      "cli/mcp/gateway.mjs",
      "cli/pass-manager.mjs",
      "cli/pq-visa-client.mjs",
      "examples/fleet-admin.mjs",
      "lib/apikeys.ts",
      "lib/auth/direct-key.ts",
      "lib/auth/passwordRecovery.ts",
      "lib/control/respond.ts",
      "lib/crypto/aesgcm.ts",
      "lib/demo/shared-pass.ts",
      "lib/csp.ts",
      "lib/device-codes.ts",
      "lib/injection-guard.ts",
      "lib/owner/domain.ts",
      "lib/profile/manage.ts",
      "lib/recoveryCodes.ts",
      "lib/state/approvals.ts",
      "lib/state/holds.ts",
      "lib/state/pause.ts",
      "lib/state/redis.ts",
      "sdk/agent-request.ts",
      "sdk/passcontrol.ts",
    ],
  }),
  freezeUse({
    id: "csprng-node-crypto",
    purpose: "Generate cryptographically random secrets, salts, IVs, decoy credentials, event keys, and harness UUIDs via node:crypto.",
    algorithm: "CSPRNG",
    primitive: "drbg",
    library: "node:crypto",
    quantumSafe: true,
    files: [
      "cli/client-events-upload.mjs",
      "cli/injection-sidecar.mjs",
      "cli/memory-inventory.mjs",
      "cli/pass-store.mjs",
      "cli/sidecar.mjs",
      "cli/tripwires.mjs",
      "scripts/seed.mjs",
    ],
  }),
  freezeUse({
    id: "pq-instance-root-and-certificates",
    purpose: "Generate SLH-DSA passport root, instance root, and checkpoint keys and sign and verify root anchors, instance certificates, boarding pass certificates, and account-bound ownership proofs.",
    algorithm: "SLH-DSA-SHA2-128s",
    primitive: "signature",
    library: "@noble/post-quantum",
    quantumSafe: true,
    files: [
      "cli/pq-core.mjs", "cli/pq-anchor-verification.mjs", "lib/crypto/pq/index.ts", "lib/crypto/instanceKeysPq.ts",
      "lib/crypto/registry.ts", "lib/auth/passport-proof.ts", "app/api/auth/passes/route.ts",
      "lib/crypto/checkpoint-signer.ts",
      "cli/pass-manager.mjs", "cli/passport-proof.mjs", "lib/workspace-import.ts",
      "components/KeyImportOnramp.tsx", "lib/passport-art.ts", "lib/verify/passport.ts",
      "app/agents/[id]/keys/route.ts", "app/agents/[id]/passes/[pid]/route.ts",
    ],
  }),
  freezeUse({
    id: "pq-operational-key-generation",
    purpose: "Derive ML-DSA-44 operational and boarding pass keys and sign and verify pure-mode signatures, including instance artifacts, boarding pass proofs of possession, challenges, and request-bound visa sender proofs.",
    algorithm: "ML-DSA-44",
    primitive: "signature",
    library: "@noble/post-quantum",
    quantumSafe: true,
    files: [
      "cli/pq-core.mjs", "lib/crypto/pq/index.ts", "lib/crypto/instanceKeysPq.ts",
      "lib/crypto/instance-artifact-signer.ts", "lib/crypto/registry/instance-artifacts.ts",
      "lib/crypto/instance-agent-token.ts", "lib/receipt-verification.ts", "lib/session-seal.ts",
      "cli/receipt-claims.mjs", "cli/pq-artifact-verification.mjs", "cli/mandate-credential.mjs",
      "app/api/auth/passes/route.ts", "app/api/control/v1/agents/[id]/passes/revoke/route.ts",
      "app/dashboard/agents/[id]/passport-actions.ts",
      "cli/pass-manager.mjs", "cli/pq-visa-client.mjs",
      "app/api/auth/challenge/route.ts", "lib/auth/visa.ts", "lib/gateway/authenticate.ts",
      "app/agents/[id]/revocations/route.ts",
    ],
  }),
  freezeUse({
    id: "pq-anchor-ed25519-cosignature",
    purpose: "Co-sign the post-quantum root anchor with the current Ed25519 instance key so it can be tied to the published JWKS before any Ed25519 break.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "cli/pq-root.mjs",
      "cli/ed25519-signing.mjs",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "pq-core-legacy-verification",
    purpose: "Verify legacy Ed25519 signatures through algorithm-bound key dispatch using cofactorless (RFC 8032 §5.1.7 strict equation) verification.",
    algorithm: "Ed25519",
    primitive: "signature",
    library: "@noble/curves",
    quantumSafe: false,
    files: [
      "cli/pq-core.mjs",
      "lib/crypto/pq/index.ts",
      "cli/ed25519-verification.mjs",
    ],
  }),
  freezeUse({
    id: "boarding-pass-delegation-and-door-signatures",
    purpose: "Sign and verify delegation links, token mint and exchange proofs, and RFC 9421 request signatures with a registered boarding pass.",
    algorithm: "ML-DSA-44",
    primitive: "signature",
    library: "@noble/post-quantum",
    quantumSafe: true,
    files: [
      "cli/pq-core.mjs", "cli/delegation.mjs", "cli/pq-visa-client.mjs",
      "lib/auth/boarding-pass.ts", "lib/delegation/chain.ts", "app/api/auth/agent-token/route.ts",
      "app/api/auth/delegated/route.ts", "sdk/agent-request.ts",
    ],
  }),
  freezeUse({
    id: "boarding-pass-artifact-certificate-verification",
    purpose: "Validate a pass root certificate and its time window when verifying signed delegation links and RFC 9421 requests.",
    algorithm: "SLH-DSA-SHA2-128s",
    primitive: "signature",
    library: "@noble/post-quantum",
    quantumSafe: true,
    files: ["cli/pq-core.mjs", "cli/delegation.mjs", "sdk/agent-request.ts"],
  }),
  freezeUse({
    id: "pq-core-thumbprints-and-pass-pop",
    purpose: "Compute AKP thumbprints and hash pass proof-of-possession inputs, local pass cache identities, and visas for sender proofs.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: [
      "cli/pq-core.mjs", "cli/pass-manager.mjs", "cli/pq-visa-client.mjs",
      "lib/crypto/pq/index.ts",
      "app/api/auth/challenge/route.ts", "lib/auth/visa.ts", "lib/gateway/authenticate.ts",
      "lib/crypto/instanceKeysPq.ts",
      "cli/ed25519-thumbprint.mjs",
    ],
  }),
  freezeUse({
    id: "slh-emergency-signatures",
    purpose: "Verify emergency passport root proofs and sign artifacts with a separate root-certified SLH-DSA operational key.",
    algorithm: "SLH-DSA-SHA2-128s",
    primitive: "signature",
    library: "@noble/post-quantum",
    quantumSafe: true,
    files: [
      "cli/pq-core.mjs", "cli/delegation.mjs",
      "lib/crypto/instance-artifact-signer.ts", "lib/crypto/instanceKeysPq.ts",
      "lib/auth/boarding-pass.ts", "app/api/auth/agent-token/route.ts", "app/api/auth/challenge/route.ts",
      "app/api/auth/delegated/route.ts", "app/api/auth/passes/route.ts", "lib/receipt.ts",
    ],
  }),
  freezeUse({
    id: "pq-hourly-checkpoint-signature",
    purpose: "Sign hourly receipt checkpoints with the certified checkpoint key.",
    algorithm: "SLH-DSA-SHA2-128s",
    primitive: "signature",
    library: "node:crypto",
    quantumSafe: true,
    files: ["lib/crypto/checkpoint-signer.ts", "lib/checkpoints/build.ts"],
  }),
  freezeUse({
    id: "pq-hourly-checkpoint-chain",
    purpose: "Link adjacent checkpoints by hashing the previous compact JWS and commit to the current hour's receipt leaves.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "node:crypto",
    quantumSafe: true,
    files: ["lib/checkpoints/build.ts", "lib/merkle.ts"],
  }),
  freezeUse({
    id: "pq-hourly-checkpoint-verification",
    purpose: "Verify the checkpoint JWS under the certified SLH-DSA checkpoint key and its signed validity window.",
    algorithm: "SLH-DSA-SHA2-128s",
    primitive: "signature",
    library: "@noble/post-quantum",
    quantumSafe: true,
    files: ["cli/checkpoint-verification.mjs"],
  }),
  freezeUse({
    id: "pq-hourly-checkpoint-proof",
    purpose: "Verify indexed receipt inclusion and compare the SHA-256 digest of the predecessor's compact checkpoint JWS.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: ["cli/indexed-merkle.mjs", "cli/checkpoint-verification.mjs"],
  }),
  freezeUse({
    id: "pq-archive-seal-signature",
    purpose: "Sign the one-time Ed25519 archive commitment offline and verify it directly under the pinned SLH-DSA instance root.",
    algorithm: "SLH-DSA-SHA2-128s",
    primitive: "signature",
    library: "@noble/post-quantum",
    quantumSafe: true,
    files: ["cli/pq-root.mjs", "cli/archive-verification.mjs"],
  }),
  freezeUse({
    id: "pq-archive-merkle-proof",
    purpose: "Commit to the exact compact JWS bytes of stored Ed25519 artifacts and verify each indexed SHA-256 inclusion path.",
    algorithm: "SHA-256",
    primitive: "hash",
    library: "@noble/hashes",
    quantumSafe: true,
    files: ["cli/archive-verification.mjs", "cli/indexed-merkle.mjs"],
  }),
]);
