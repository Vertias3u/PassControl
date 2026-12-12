import { readFile } from 'node:fs/promises';
import { verifyReceipt } from 'passcontrol/verify';

try {
  const [file, issuer = 'https://passcontrol.vertias.eu'] = process.argv.slice(2);
  if (!file) throw new Error('Usage: npm run verify -- receipt.txt [trusted-issuer-origin]');
  const trusted = new URL(issuer);
  if (trusted.origin !== issuer || trusted.protocol !== 'https:') throw new Error('Use a trusted HTTPS issuer origin.');
  const receipt = (await readFile(file, 'utf8')).trim();
  const result = await verifyReceipt(receipt, {
    trustedIssuers: [issuer],
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
  });
  if (!result.ok) throw new Error(`Signature not verified: ${result.reason}`);
  console.log('Receipt signature verified against', issuer);
  console.log('Recorded outcome:', result.claims.res?.status);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
