// PassControl SDK — single entry point.
//
// Two clients and a verifier, one import:
//   • PassControl  (data plane)    — hides visa minting; re-point your OpenAI/
//                                     Anthropic SDK at the gateway, don't rewrite.
//   • ControlClient (control plane) — typed wrapper over /api/control/v1 (pc_ key)
//                                     to manage the fleet.
//   • verifyReceipt (verification)  — check a signed call receipt against the
//                                     issuer's published JWKS. This one is for
//                                     people OUTSIDE your deployment: it needs
//                                     no key, no account, and no callback here.
//
// npm consumers load this entry point through the `passcontrol/sdk` export;
// the dashboard consumes the same source through its local path alias.
//
// The npm package includes the SDK and its portable signing dependencies.

export { createPassManager } from "../cli/pass-manager.mjs";
export type { ActiveBoardingPass } from "../cli/pass-manager.mjs";
export { PassControl } from "./passcontrol.js";
export type { PassControlOptions, PassControlDelegationOptions, DelegateOptions, ProviderId, PassStore, StoredPass } from "./passcontrol.js";
// Signed delegation (Bet D): sign a link for a worker, and check a worker's receipt
// against the chain that authorised it.
export {
  createDelegationLink,
  checkDelegationChain,
  verifyReceiptDelegation,
  generateWorkerKey,
  delegationChainHash,
  DELEGATION_TYP,
} from "../cli/delegation.mjs";

export { ControlClient, ControlApiError } from "./control.js";
export type { ControlClientOptions, WriteOpts } from "./control.js";

export {
  verifyReceipt,
  verifyCheckpoint,
  verifyCheckpointChain,
  verifyIndexedMerkleProof,
  CHECKPOINT_TYP,
  verifyDelegationChainFromDirectory,
  verifyAgentToken,
  verifyStatement,
  verifyInclusion,
  evaluateMandateCredential,
  matchesIssuer,
  RECEIPT_TYP,
  AGENT_TOKEN_TYP,
  STATEMENT_TYP,
  SUPPORTED_VER,
  STATEMENT_SUPPORTED_VER,
} from "./verify.js";
export type {
  ReceiptClaims,
  ReceiptVerifyResult,
  ReceiptFinality,
  ArchiveEvidence,
  ArchiveInclusion,
  CheckpointCache,
  CheckpointClaims,
  CheckpointEvidence,
  CheckpointInclusion,
  AgentTokenClaims,
  StatementClaims,
  StatementAgentSubtotal,
  InclusionProofStep,
  VerifyOptions,
  VerifyAgentTokenOptions,
  VerifyResult,
  VerifyFailure,
  PublicJwk,
  EvaluateMandateOptions,
  EvaluateMandateResult,
  MandateUnchecked,
} from "./verify.js";

export { createAgentTokenProof, signAgentRequest, MemorySeenNonce, MANDATE_REQUEST_TAG, MANDATE_INTENT_HEADER, mandateIntentValue } from "./agent-request.js";
export type { SignAgentRequestOptions, SeenNonce, MandateIntent } from "./agent-request.js";
