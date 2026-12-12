#!/usr/bin/env node
// Gate on the artifact that actually ships. Two independent checks:
//
//   1. The file list matches an allowlist — nothing sneaks into the tarball.
//   2. The declared dependencies and the scanned imports agree *in both
//      directions*.
//
// The second direction is the one worth having. A dependency nothing imports is
// invisible to every other check: 0.5.0 shipped `shadcn` — a scaffolding CLI no
// file references — and with it undici and five advisories. 0.5.1 shipped `next`,
// `react` and the whole dashboard for the same reason. Neither is a missing
// import, so nothing would ever fail; the package just quietly installs 563 MB.
//
// This runs against dist-cli, built by scripts/build-cli-package.mjs. Pointing it
// at the repo root instead would verify a tarball nobody publishes — the same
// mistake as `npm audit` passing in CI while a fresh install is red.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { importedPackages } from "./build-cli-package.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = path.resolve(process.argv[2] ?? path.join(repoRoot, "dist-cli"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

if (!fs.existsSync(path.join(packageDir, "package.json"))) {
  console.error(`No package to check at ${packageDir}. Run \`npm run build:cli\` first.`);
  process.exit(1);
}

const publicTrustArtifacts = [
  "public/.well-known/passcontrol-pq-root.json",
  "public/.well-known/passcontrol-archive-seal.json",
  "public/.well-known/passcontrol-archive-leaves.csv",
];
const allowed = new Set([
  ...publicTrustArtifacts.filter(file => fs.existsSync(path.join(repoRoot, file))),
  "LICENSE",
  "README.md",
  "package.json",
  "bin/passcontrol.mjs",
  "cli/config.mjs",
  "cli/integration-defaults.mjs",
  "cli/integration-defaults.d.mts",
  // `configure claude-code` writes Claude Code's settings through it, and
  // bin/passcontrol.mjs imports it at startup: Node built-ins only.
  "cli/claude-code.mjs",
  // `configure codex` writes a Codex profile through it; Node built-ins only.
  "cli/codex.mjs",
  // Tier 1 passport custody is part of the executable's startup graph. It uses
  // only OS-shipped commands and Node built-ins; omitting it makes every
  // installed CLI fail before dispatch rather than merely disabling migration.
  "cli/passport-key-store.mjs",
  "cli/passport-proof.mjs",
  "cli/passport-proof.d.mts",
  "cli/challenge-errors.mjs",
  "cli/challenge-errors.d.mts",
  "cli/pass-manager.mjs",
  "cli/pass-manager.d.mts",
  "cli/pass-store.mjs",
  "cli/pq-visa-client.mjs",
  "cli/pq-visa-client.d.mts",
  // Imported by the workspace recovery commands. Keeping it explicit here
  // makes the package gate cover the same helper the executable loads.
  "cli/workspace-import-report.mjs",
  // Verification is deliberately shipped in the CLI: `passcontrol verify` is the
  // one command a stranger runs against someone else's deployment, so it must
  // work from a bare `npm i -g passcontrol` with no config and no account.
  "cli/instance-key.mjs",
  "cli/cloud-root.json",
  "cli/artifact-jwks.mjs",
  "cli/artifact-jwks.d.mts",
  "cli/artifact-policy.mjs",
  "cli/artifact-policy.d.mts",
  "cli/pq-anchor-verification.mjs",
  "cli/pq-artifact-verification.mjs",
  "cli/pq-artifact-verification.d.mts",
  "cli/receipt-claims.mjs",
  "cli/receipt-claims.d.mts",
  "cli/pq-root.mjs",
  "cli/pq-root.d.mts",
  "cli/pq-core.mjs",
  "cli/pq-core.d.mts",
  // The version capability matrix is imported by both the standalone verifier
  // and compiled SDK verifier; omitting it makes receipt verification fail only
  // after installation.
  "cli/door-act.mjs",
  "cli/door-act.d.mts",
  "cli/mcp/door-signing.mjs",
  "cli/mcp/door-signing.d.mts",
  "cli/protocols.mjs",
  "cli/protocols.d.mts",
  // Signed delegation (Bet D): the compiled SDK imports it for delegate(),
  // fromDelegation() and verifyReceiptDelegation(), so a missing file breaks the
  // SDK only after installation, exactly as protocols.mjs would.
  "cli/delegation.mjs",
  "cli/delegation.d.mts",
  "cli/ed25519-signing.mjs",
  "cli/ed25519-signing.d.mts",
  "cli/ed25519-thumbprint.mjs",
  "cli/ed25519-thumbprint.d.mts",
  "cli/ed25519-verification.mjs",
  "cli/ed25519-verification.d.mts",
  // Receipt checkpoints use portable modules for the CLI and the published SDK.
  "cli/checkpoint-verification.mjs",
  "cli/checkpoint-verification.d.mts",
  "cli/archive-verification.mjs",
  "cli/archive-verification.d.mts",
  "cli/indexed-merkle.mjs",
  "cli/indexed-merkle.d.mts",
  "cli/verify.mjs",
  // `passcontrol login` — the first command a Cloud user runs. bin/passcontrol.mjs
  // imports it unconditionally, so a missing file is not a degraded login, it is
  // an install that cannot start. It carries no dependency of its own: the
  // clipboard is a `spawn` of pbcopy/clip/wl-copy, deliberately not a package.
  "cli/login.mjs",
  "cli/mandate-credential.mjs",
  "cli/mandate-credential.d.mts",
  "cli/mandate-currencies.mjs",
  "cli/mandate-currencies.d.mts",
  "cli/logout.mjs",
  // One identity per coding tool (candidate 4): bin/passcontrol.mjs imports it
  // unconditionally, and cli/config.mjs reads `--profile` through it at load.
  "cli/profiles.mjs",
  // The terminal browser and its dependency-free session/status helpers are in
  // the executable's unconditional import graph.
  "cli/menu.mjs",
  "cli/menu-session.mjs",
  "cli/selftest.mjs",
  // The readiness budget for `passcontrol setup`/`start`. bin/passcontrol.mjs
  // imports it at load, so a missing file is a CLI that cannot start — and the
  // command it serves is the first one a new self-hoster ever runs.
  "cli/gateway-wait.mjs",
  // The local stack's addresses per --port-offset. bin/passcontrol.mjs imports
  // it at load, so a missing file is a CLI that cannot start.
  "cli/local-stack.mjs",
  "cli/gateway-probe.mjs",
  // The injection guard's scanner, shared with the gateway, and the sidecar's scan of
  // PostToolBatch tool output. cli/sidecar.mjs and cli/watch*.mjs import them at load,
  // so a missing file is a sidecar and a `watch` that cannot start.
  "cli/injection-scan.mjs",
  "cli/tripwire-scan.mjs",
  // Idea 12: planting decoys (configure tripwires) and the sidecar's digest-only checks.
  "cli/tripwires.mjs",
  "cli/tripwire-sidecar.mjs",
  "cli/injection-sidecar.mjs",
  // Phase 2's hold: which tools a tainted agent waits on. The tool gate imports it.
  "cli/injection-hold.mjs",
  "cli/memory-custody.d.mts",
  "cli/memory-custody.mjs",
  "cli/memory-custody-sidecar.d.mts",
  "cli/memory-custody-sidecar.mjs",
  "cli/memory-inventory.d.mts",
  "cli/memory-inventory.mjs",
  "cli/memory-review.d.mts",
  "cli/memory-review.mjs",
  // Their types, for the gateway's TypeScript. `cli` is packed whole, so a types file
  // missing here makes `release:cli` refuse the tarball as unexpected.
  "cli/injection-scan.d.mts",
  "cli/tripwire-scan.d.mts",
  "cli/tripwires.d.mts",
  "cli/tripwire-sidecar.d.mts",
  "cli/injection-hold.d.mts",
  // The sidecar's receipt-id journal. cli/sidecar.mjs imports it at load, so a
  // missing file is a sidecar that cannot start.
  "cli/journal.mjs",
  // The session a relayed call declared, for its journal line. cli/sidecar.mjs
  // imports it at load, so a missing file is a sidecar that cannot start.
  "cli/declared-session.mjs",
  // How an agent's limits read to a person. cli/mcp/server.mjs imports it at load,
  // so a missing file is an MCP server that cannot start.
  "cli/budget-format.mjs",
  // The agent's opt-in note (1.6.0). cli/subscription-gate.mjs imports it at load,
  // so a missing file is a sidecar that cannot start.
  "cli/agent-note.mjs",
  // Subscription mode for Codex (1.6.0): `configure codex --subscription` and the
  // `codex-hook` relay. bin/passcontrol.mjs imports it at load, so a missing file is
  // a CLI that cannot start.
  "cli/codex-hooks.mjs",
  // `passcontrol statusline`. bin/passcontrol.mjs imports it at load, so a missing
  // file is a CLI that cannot start.
  "cli/statusline.mjs",
  "cli/mcp/gateway.mjs",
  "cli/mcp/integration.mjs",
  "cli/mcp/README.md",
  "cli/mcp/server.mjs",
  "cli/presets.mjs",
  // The sidecar's destination policy. Ships because the sidecar refuses to load
  // without it, and because it is the file that decides which hosts a proxied
  // agent may reach — the reviewable half of "PassControl is not an open proxy".
  "cli/proxy-policy.mjs",
  "cli/sidecar.mjs",
  // The sidecar's caller key (review C-03). The sidecar and bin/passcontrol.mjs import
  // it at load, so a missing file is a CLI that cannot start.
  "cli/sidecar-token.mjs",
  // bin/passcontrol.mjs imports this on every run, so a missing file is not a
  // degraded update notice — it is an install that cannot start at all.
  "cli/update-check.mjs",
  // One-command write keys (review C-01), and the stored key lowered once per install.
  // bin/passcontrol.mjs imports both at load.
  "cli/write-approval.mjs",
  "cli/lowered-keys.mjs",
  "cli/update.mjs",
  "cli/visa-client.mjs",
  // `passcontrol watch` (F6). bin/passcontrol.mjs imports watch.mjs at the top and
  // the sidecar imports watch-feed.mjs, so leaving either out is an install that
  // cannot start, not a missing board.
  "cli/watch-feed.mjs",
  "cli/watch.mjs",
  // Subscription mode: the sidecar imports the stop
  // gate and the telemetry receiver at load, and the sidecar, the board and the
  // status line all import the usage window. Leaving one out is a CLI that cannot start.
  "cli/subscription-gate.mjs",
  "cli/otlp-logs.mjs",
  "cli/usage-window.mjs",
  "cli/client-events-upload.mjs",
  // Phase 2: the sidecar imports the tool gate, which imports the rule language.
  "cli/tool-gate.mjs",
  "cli/tool-rules.mjs",
  // Its types, for the gateway's TypeScript (the `cli/protocols.d.mts` pattern).
  "cli/tool-rules.d.mts",
  "cli/mission-tools.mjs",
  "cli/mission-tools.d.mts",
  // Linear trailing-slash trim (no end-anchored regex): config, statusline,
  // update and verify import it, and so do middleware and the SDK verifier.
  "cli/text-suffix.mjs",
  "cli/text-suffix.d.mts",
  "sdk/README.md",
  "sdk/control.d.ts",
  "sdk/control.js",
  // Internal, and unreachable through the exports map — but it carries the
  // bare-origin rule both credential-bearing clients import, so it must be in
  // the tarball or the published SDK cannot load at all.
  "sdk/gateway.d.ts",
  "sdk/gateway.js",
  "sdk/index.d.ts",
  "sdk/index.js",
  "sdk/passcontrol.d.ts",
  "sdk/passcontrol.js",
  "sdk/verify.d.ts",
  "sdk/agent-request.js",
  "sdk/agent-request.d.ts",
  "sdk/door.js",
  "sdk/door.d.ts",
  "sdk/verify.js",
  "sdk/check-mandate.mjs",
  "sdk/check-mandate.d.mts",
]);

const [pack] = JSON.parse(execFileSync(npm, ["pack", "--dry-run", "--json"], { cwd: packageDir, encoding: "utf8" }));
const files = pack.files.map(({ path: file }) => file).sort();

const problems = [];
const unexpected = files.filter((file) => !allowed.has(file));
const missing = [...allowed].filter((file) => !files.includes(file));
if (unexpected.length) problems.push(`Unexpected npm package files:\n${unexpected.map((f) => `  - ${f}`).join("\n")}`);
if (missing.length) problems.push(`Missing npm package files:\n${missing.map((f) => `  - ${f}`).join("\n")}`);

// npm renders the packaged README, not the full repository tree. A relative
// link to docs/ or examples/ can therefore pass every file/dependency check and
// still send the first installer to a 404. Relative targets are allowed only
// when the referenced file or directory is actually present in the artifact.
const markdownLink = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/gu;
for (const markdownFile of files.filter((file) => file.endsWith(".md"))) {
  const markdown = fs.readFileSync(path.join(packageDir, markdownFile), "utf8");
  for (const [, target] of markdown.matchAll(markdownLink)) {
    if (target.startsWith("#") || target.startsWith("//") || /^[a-z][a-z0-9+.-]*:/iu.test(target)) continue;
    const clean = target.replace(/^\.\//u, "").split(/[?#]/u, 1)[0];
    const resolved = path.resolve(packageDir, path.dirname(markdownFile), clean);
    const withinPackage = resolved === packageDir || resolved.startsWith(`${packageDir}${path.sep}`);
    if (!withinPackage || !fs.existsSync(resolved)) {
      problems.push(`Broken relative link in npm artifact: ${markdownFile} -> ${target}`);
    }
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
const declared = Object.keys(manifest.dependencies ?? {}).sort();
const imported = importedPackages(files, packageDir);

const undeclared = imported.filter((name) => !declared.includes(name));
const unused = declared.filter((name) => !imported.includes(name));
if (undeclared.length) {
  problems.push(`Imported but not declared (the package would crash on use):\n${undeclared.map((n) => `  - ${n}`).join("\n")}`);
}
if (unused.length) {
  problems.push(`Declared but never imported (every installer downloads these for nothing):\n${unused.map((n) => `  - ${n}`).join("\n")}`);
}

// The dashboard's runtime has no business in a CLI tarball, and these are the
// packages that dragged the advisories in. Named explicitly so the failure says
// what went wrong rather than just "unused".
const APP_ONLY = ["next", "react", "react-dom", "@sentry/nextjs", "sharp", "postcss", "shadcn"];
const leaked = APP_ONLY.filter((name) => declared.includes(name));
if (leaked.length) {
  problems.push(`Dashboard-only packages in the CLI manifest:\n${leaked.map((n) => `  - ${n}`).join("\n")}`);
}

if (manifest.scripts) {
  problems.push("The published manifest must declare no scripts — the root's prepublishOnly guard would block its own publish.");
}
if (manifest.type !== "module" || manifest.exports?.["./sdk"]?.import !== "./sdk/index.js" || manifest.exports?.["./sdk"]?.types !== "./sdk/index.d.ts") {
  problems.push("The generated manifest must expose the compiled ESM SDK and its declarations at passcontrol/sdk.");
}

// These modules cross the compiled SDK and portable CLI boundary. Loading the
// packaged paths catches missing relative imports that a dependency scan cannot.
try {
  const sdk = await import(pathToFileURL(path.join(packageDir, "sdk/index.js")).href);
  const verifier = await import(pathToFileURL(path.join(packageDir, "sdk/verify.js")).href);
  const door = await import(pathToFileURL(path.join(packageDir, "cli/mcp/door-signing.mjs")).href);
  if ([sdk.createPassManager, sdk.createAgentTokenProof, sdk.signAgentRequest, sdk.checkDelegationChain,
       sdk.verifyDelegationChainFromDirectory, verifier.verifyAgentRequest, door.createDoorSigningPath].some(value => typeof value !== "function")) {
    problems.push("Packaged boarding-pass signing or verification entry point is missing.");
  }
  if ([sdk.verifyCheckpoint, verifier.verifyCheckpointChain, verifier.verifyIndexedMerkleProof]
    .some(value => typeof value !== "function")) {
    problems.push("Packaged checkpoint verification entry point is missing.");
  }
} catch (error) {
  problems.push(`Packaged boarding-pass modules could not load: ${error.message}`);
}

if (problems.length) {
  console.error(problems.join("\n\n"));
  process.exit(1);
}

console.log(`✓ npm package verified — ${files.length} files, ${declared.length} dependencies (${declared.join(", ")})`);
