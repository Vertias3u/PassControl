import { verifyReceipt } from 'passcontrol/verify';
import { readFile } from 'node:fs/promises';
import { createReceiptVerifier } from './verify.mjs';
try {
  const [file, issuer, sub, agid, authKind, missionId, missionHash] = process.argv.slice(2);
  if (!file || !issuer || !sub || !agid || !authKind || Boolean(missionId) !== Boolean(missionHash)) {
    throw new Error('Usage: node run.mjs receipt.txt trusted-https-origin expected-sub expected-agid passport|passport_proof_per_request|direct_key [mission-id mission-hash]');
  }
  const pin = process.env.PASSCONTROL_VERIFY_ROOT_THUMBPRINT;
  const verifier = createReceiptVerifier({ issuer, verifyReceipt, pinnedRoots: pin ? { [issuer]: pin } : undefined });
  const result = await verifier.verify((await readFile(file, 'utf8')).trim(), {
    sub, agid, authKind, ...(missionId ? { mission: { id: missionId, hash: missionHash } } : {}),
  });
  console.log('Verified identity and recorded outcome:', result.claims.res);
  // CLI inspects an artifact; use accept() + a database transaction for ingestion.
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
