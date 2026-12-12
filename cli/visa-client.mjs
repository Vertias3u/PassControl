import { bareGatewayOrigin } from "./config.mjs";
import { createPqVisaClient } from "./pq-visa-client.mjs";
import { createFilePassStore } from "./pass-store.mjs";

export function createVisaClient({
  gateway,
  passportId,
  passportSecret,
  // What this machine claims about where its passport key is kept, or null.
  // Built by cli/passport-key-store.mjs from the resolution that produced the
  // secret above; see lib/passport-key-storage.ts for why it travels inside the
  // signed bytes rather than beside them.
  keyStorage = null,
  fetch: fetchImpl = (...args) => globalThis.fetch(...args),
  now,
  randomUUID,
  refreshSkewSeconds,
  passStore,
  missingVisaMessage,
}) {
  const origin = bareGatewayOrigin(gateway);
  return createPqVisaClient({
    origin, passportId, passportSecret, keyStorage, fetch: fetchImpl, now,
    randomUUID, refreshSkewSeconds, missingVisaMessage,
    passStore: passStore ?? createFilePassStore(),
  });
}
