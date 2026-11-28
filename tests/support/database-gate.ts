/** All database availability probes must pass through this gate before registration. */
export function databaseGate(opts: {
  reachable: boolean;
  target: string;
  ci?: boolean;
  release?: boolean;
}): boolean {
  if (opts.reachable) return true;
  const strict = (opts.ci ?? Boolean(process.env.CI && process.env.CI !== "false")) ||
    (opts.release ?? process.env.PASSCONTROL_RELEASE_GATE === "1");
  const message = `Database ${opts.target} is unreachable or its required schema is missing. ` +
    "Start the migrated local stack; CI uses npm run test:db in the rls job.";
  if (strict) throw new Error(`Database gate FAILED: ${message}`);
  console.warn(`\nSKIPPED DATABASE SECURITY TESTS: ${message} ` +
    "This local run is NOT release evidence. PASSCONTROL_RELEASE_GATE=1 makes this fail.\n");
  return false;
}
