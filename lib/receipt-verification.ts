import { RECEIPT_TYP } from "./crypto/jws";
import { verifyInstanceArtifact, type InstanceArtifactTrust } from "./crypto/registry/instance-artifacts";
import { LEGACY_RECEIPT_VERSIONS, PQ_RECEIPT_VER, validPqReceiptClaims } from "./receipt-claims";

export function verifyInstanceReceipt(jws: string, trust: InstanceArtifactTrust, expectedIssuer?: string) {
  const verified = verifyInstanceArtifact(jws, trust, {
    typ: RECEIPT_TYP, version: "ver", legacy: LEGACY_RECEIPT_VERSIONS, pq: PQ_RECEIPT_VER, expectedIssuer,
  });
  return verified && (verified.claims.ver !== PQ_RECEIPT_VER || validPqReceiptClaims(verified.claims))
    ? verified : null;
}
