export {
  ALGS, MAX_PASS_CERTIFICATE_CHARS, ROOT_ALG, SIZE_BUDGETS, acceptInstanceKey, budgetFor, certifyInstanceKey, createPassCertificate,
  decodeCanonical, decodeSpki, deriveKeyPair, encodeSpki, formatPassportId, instanceKeyFromSeed, jwkThumbprint, jwkToPublicKey,
  parsePassId, parsePassportId, passIdFor, passPop, publicKeyToJwk, sign,
  verifyInstanceCert, verifyPassCertificate, verifyPassPop, verifySignature,
} from "../../../cli/pq-core.mjs";
export type {
  AkpJwk, Alg, BudgetName, InstanceCertClaims, InstanceCertOptions, InstanceJwk, InstanceKeyUse,
  InstanceRootJwk, KeyPair, OkpJwk, PassCertClaims, PassCertOptions, PassportAlg, PqAlg, PublicJwk, PublicKey, RootJwk,
  SecretKey, VerificationResult,
} from "../../../cli/pq-core.mjs";

import { budgetFor, INSTANCE_ALG, ROOT_ALG } from "@/cli/pq-core.mjs";
import { latticeSignaturesRefused } from "@/cli/artifact-policy.mjs";

export function activeSignatureBudget(name: Parameters<typeof budgetFor>[0]) {
  return budgetFor(name, latticeSignaturesRefused() ? ROOT_ALG : INSTANCE_ALG);
}
