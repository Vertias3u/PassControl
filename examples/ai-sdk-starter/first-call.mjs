import { configFromEnv, firstCall } from './starter.mjs';

try {
  const config = configFromEnv(process.env);
  const result = await firstCall(config);
  if (result.status === 'allowed') {
    console.log('Allowed by PassControl:', result.text);
  } else {
    console.error(`${result.status === 'refused' ? 'Refused by PassControl' : 'Call failed'}${result.http ? ' · HTTP ' + result.http : ''}${result.code ? ' · ' + result.code : ''}`);
    if (result.message) console.error(result.message);
    if (result.retryAfter != null) console.error(`Retry after: ${result.retryAfter}s`);
    process.exitCode = result.status === 'refused' ? 2 : 1;
  }
  console.log(result.receiptId ? `Receipt ID: ${result.receiptId} (see Control Tower → Activity)` : 'No receipt ID returned.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
