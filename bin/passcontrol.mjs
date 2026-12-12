#!/usr/bin/env node
import { signPassportProof } from "../cli/passport-proof.mjs";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { cachedPassRemaining, generatePassport, passCacheKey, requirePqPassportId, validatePassportRoot } from "../cli/pass-manager.mjs";
import { createFilePassStore } from "../cli/pass-store.mjs";
import { createVisaClient } from "../cli/visa-client.mjs";
import { availableGroups, browse, printStatic, updateRecents } from "../cli/menu.mjs";
import {
  agentStateArgv,
  collectMenuRemoteStatus,
  integrationPreviewArgv,
  killSwitchArgv,
  logsArgv,
  verificationArgv,
} from "../cli/menu-session.mjs";
import {
  CLOUD_GATEWAY,
  CONFIG_FILE,
  OPENAI_SHAPE_PROVIDERS,
  PACKAGE_VERSION as CLI_VERSION,
  PROVIDERS,
  WORKSPACE_IMPORT_MAX_VERSION,
  accent,
  alarm,
  amber,
  assertConfigLoaded,
  bareGatewayOrigin,
  config,
  configInjectedKeys,
  configPathLabel,
  defaultModelForProvider,
  fail,
  formatLabel,
  formatProxyError,
  globalConfigPath,
  mergeConfigFile,
  localActivationPatch,
  mergeConfigFileAtomic,
  muted,
  heading,
  ok,
  redact,
  requireControlApiKey,
  requireControlGateway,
  operatorEnv,
  probeGatewayOrigin,
  requirePassportGateway,
  requirePassport,
  shellQuotingHint,
  step,
  warn,
  writeConfigFile,
} from "../cli/config.mjs";
import {
  CLAUDE_CODE_ADD_COMMAND,
  isMcpIntegration,
  mcpClientConfigPath,
  mcpServerEntry,
  mcpServersDocument,
  writeMcpClientConfig,
} from "../cli/mcp/integration.mjs";
import {
  GUI_PRESET_LABELS,
  INTEGRATIONS,
  integrationChoices,
  isGuiPreset,
  isIntegration,
  isServicePreset,
  SERVICE_ENV,
  supportsWrite,
} from "../cli/presets.mjs";
import { plantTripwires, removeTripwires, tripwirePlacementChoices } from "../cli/tripwires.mjs";
import { importCompletionMessage, noAgentCreateMessage, passportReattachmentLines, terminalSafe } from "../cli/workspace-import-report.mjs";
import { announcesAfter, checkForUpdate, fetchLatest, REGISTRY_URL } from "../cli/update-check.mjs";
import {
  clearMarker,
  detectInstall,
  dirtyBlockers,
  expectedProjectId,
  finishLines,
  formatPlan,
  isPublicRepoUrl,
  migrationBase,
  planUpdate,
  readMarker,
  stackFromConfig,
  writeMarker,
} from "../cli/update.mjs";
import { isLocalGatewayOrigin, probeGatewayVersion, probeTimeoutMs } from "../cli/gateway-probe.mjs";
import { dashboardOriginForOffset, portHolders, stackPortConflictMessage } from "../cli/local-stack.mjs";
import { startSidecar } from "../cli/sidecar.mjs";
import { listProfiles, profilePath, readProfile, TOOL_PROFILE_PORTS, writeProfile } from "../cli/profiles.mjs";
import {
  apiToolHooks,
  claudeCodeEnv,
  claudeCodeSettingsPath,
  removeClaudeCodeSettings,
  removeClaudeCodeSubscription,
  subscriptionEnv,
  subscriptionHooks,
  writeClaudeCodeSettings,
  writeClaudeCodeSubscription,
} from "../cli/claude-code.mjs";
import {
  notInPathText,
  readStatusInput,
  sidecarFromBaseUrl,
  statusPanelText,
  statuslineText,
  statuslineWithWindow,
} from "../cli/statusline.mjs";
import { runWatch } from "../cli/watch.mjs";
import { CODEX_PROFILE, codexProfilePath, codexProfileToml, removeCodexProfile, writeCodexProfile } from "../cli/codex.mjs";
import {
  codexHookCommand,
  codexHookEntries,
  codexHooksPath,
  probeCodexHookCommand,
  removeCodexHooks,
  runCodexHook,
  writeCodexHooks,
} from "../cli/codex-hooks.mjs";
import { waitForGateway as awaitGateway } from "../cli/gateway-wait.mjs";
import { loginCommand } from "../cli/login.mjs";
import { commandLabel, heldWriteKey, obtainWriteKey, releaseWriteKey } from "../cli/write-approval.mjs";
import { loweredKeysFile, lowerStoredKeyOnce } from "../cli/lowered-keys.mjs";
import { isSidecarKey, sidecarKey } from "../cli/sidecar-token.mjs";
import { logoutCommand } from "../cli/logout.mjs";
import { proveItWorks } from "../cli/selftest.mjs";
import {
  checkIssuerPublishesKey,
  generateInstanceKey,
  instanceKidFromSeed,
  retiredKeyEntry,
} from "../cli/instance-key.mjs";
import { describeGatewayEnding, FAILURE_REASONS, verifyAgentToken, verifyReceipt, verifySession, verifyStatement } from "../cli/verify.mjs";
import { instanceRootOrigin, loopbackInstanceOrigin, JWKS_BYTES, JWKS_PATH } from "../cli/artifact-jwks.mjs";
import { compareProtocolSets } from "../cli/protocols.mjs";
import { memoryReviewCommand } from "../cli/memory-review.mjs";
import { defaultAllowedModelForProvider } from "../cli/integration-defaults.mjs";
import {
  configHoldsPassport,
  PASSPORT_KEY_STORAGE_OS,
  createPassportCredentialStore,
  importPassportKey,
  keyStorageDeclaration,
  migratePassportKey,
  saveNewPassportKey,
  resolveConfiguredPassportKey,
} from "../cli/passport-key-store.mjs";

const CLI_ENTRY = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = path.resolve(path.dirname(CLI_ENTRY), "..");
const DEMO_API_KEY = "pc_demolocaltrydemolocaltrydemolocaltry0000";
const DASHBOARD_STATE_FILE = "local-dashboard.json";
const APP_STATE_FILE = "app.json";
const PUBLIC_REPO_URL = "https://github.com/Vertias3u/PassControl.git";
// The hosted demo. `try` cannot simply DEFAULT here: its second step arms and
// disarms the tenant kill switch, so concurrent visitors would collide on shared
// demo-tenant state and an aborted run would leave the public demo killed. It is
// offered as a browser link instead — the one zero-install way to see the
// pipeline when there is no local stack yet.
// One literal, in cli/config.mjs. The demo and the Cloud gateway are the same
// origin, and keeping two copies is how they stop being the same origin.
const HOSTED_DEMO_URL = CLOUD_GATEWAY;
const LOCAL_DASHBOARD_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const LOCAL_DASHBOARD_ORIGIN = "http://localhost:3000";
const LOCAL_STACK_PORTS = [54321, 54322, 54324, 54327, 8079];
// The local stack (Supabase + Redis + dashboard) lives in a PassControl repo
// checkout — NOT in the installed CLI package (which ships only bin/ + cli/).
// `appRoot` is that checkout: the surrounding repo when run via `npm run cli --`,
// or a cloned/configured checkout when the CLI is installed globally. Resolved
// lazily by ensureAppRoot() before any stack command runs.
let appRoot = null;

function parseArgv(argv) {
  const opts = {};
  const rest = [];
  const optKey = (key) => key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  function setOption(name, value) {
    const key = optKey(name);
    if ((key === "requirePostQuantum" || key === "trustOnFirstUse") && value !== true)
      throw new Error(`--${name} takes no value.`);
    if (key === "rootThumbprint" && (typeof value !== "string" || !value.trim()))
      throw new Error("--root-thumbprint expects a thumbprint.");
    opts[key] = value;
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--") || arg === "--") {
      rest.push(arg);
      continue;
    }

    const eq = arg.indexOf("=");
    if (eq !== -1) {
      setOption(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }

    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      setOption(name, next);
      i++;
    } else {
      setOption(name, true);
    }
  }
  return { opts, rest };
}

function cliPrefix() {
  return process.env.npm_lifecycle_event === "cli" ? "npm run cli --" : "passcontrol";
}

function cliCommand(args = "") {
  return args ? `${cliPrefix()} ${args}` : cliPrefix();
}

function usage() {
  const cmd = cliPrefix();
  return `${heading(`PassControl ${CLI_VERSION}`)}
Governed identity and credentials for AI agents.

${heading("Usage:")}
  ${cmd}                         browse the commands (shows status when not a terminal)
  ${cmd} settings                browse the commands
  ${cmd} <command> [options]

${heading("Quick start")}
  Cloud. No Docker, no database — this CLI is the only thing you install.
  ${cmd} login [--project] [--reuse <id>]  sign in; optionally rotate an existing agent passport
  ${cmd} call "hi"                mint a visa and make a governed model call
  ${cmd} mcp                      passport identity for Claude Desktop, Cursor, Claude Code
  ${cmd} sidecar [--port 8788] [--allow-connect host[,host]] [--ollama-port 11435] [--no-journal] [--no-report-calls]
                                 passport identity for any tool that takes an api_key
  ${cmd} sidecar --profile <name> | --profiles a,b
                                 run a coding tool's own sidecar (or several, one process)

${heading("Operate")}
  ${cmd} status [--no-network] [--json]
                                 show active config and instance state
  ${cmd} version [--json]         CLI, gateway and database schema versions
  ${cmd} update [--check] [--yes]  update this CLI and the local self-host app (code, dependencies, migrations)
  ${cmd} doctor [--deep] [--fix]  diagnose setup and repair a stopped dashboard
  ${cmd} selftest                 prove the current passport with a governed demo call
  ${cmd} open                     open the Control Tower in a browser
  ${cmd} logout [--revoke-agent]  revoke this machine's key and clear its credentials
  ${cmd} init [--global]          configure by hand, without a browser
  ${cmd} passport import --global --gateway <origin> --id <passport-id> [--replace]
                                 securely import a post-quantum passport

${heading("Manage")}
  ${cmd} agent list [--json]      list agents
  ${cmd} profile list [--json]    show the profiles: one identity per coding tool
  ${cmd} agent create <name> [--write]
                                 create an agent passport (--write saves it here)
  ${cmd} agent rotate <id> [--grace <seconds>]
                                 rotate locally and reveal the new secret once
  ${cmd} agent suspend <id>       suspend an agent
  ${cmd} agent resume <id>        resume an agent
  ${cmd} agent revoke <id>        permanently revoke an agent
  ${cmd} agent delegations <id> [--json]
                                 list the delegations its workers have used
  ${cmd} agent revoke-delegation <id> <jti>|--all
                                 permanently revoke one delegation, or all before now
  ${cmd} spend [--json]           show fleet and per-agent spend
  ${cmd} audit [--limit 20] [--json]
                                 show operator audit history
  ${cmd} logs [--limit 20] [--json]
                                 show governed call logs
  ${cmd} statements [--limit 20] [--json]
                                 show the chain of signed spend statements
  ${cmd} sessions [--agent ID] [--limit 20] [--json]
                                 list Claude Code / Codex sessions (declared by the client)
  ${cmd} seal <session> --agent ID [--out FILE]
                                 sign one session; save the seal and its receipts
  ${cmd} statusline [--port 8788]   one line for Claude Code's status line (configure claude-code --statusline)
  ${cmd} statusline --panel [--session <id>]   the longer view the Claude Code plugin's /passcontrol shows
  ${cmd} watch [--port 8788]      a live board of each call the sidecar relays (read-only)
  ${cmd} memory review [--port 8788] [--codex]
                                 show the memory entries waiting at customs, with their text from this machine
  ${cmd} kill on|off              toggle the tenant kill switch
  ${cmd} export [--out FILE]      save a workspace configuration snapshot
  ${cmd} import <file> [--confirm IMPORT]
                                 restore agents from a snapshot (never overwrites)

${heading("Integrate")}
  ${cmd} env [integration]        print settings without writing anything
  ${cmd} configure <integration> [--write] [--force] [--dedicated]
                                 preview or write integration config
  ${cmd} configure claude-code --write
                                 route model calls; tools ask the sidecar first
  ${cmd} configure claude-code --subscription [--write|--remove]
                                 a Pro/Max login: stops, calls, usage window
  ${cmd} configure codex --subscription [--write|--remove]
                                 a ChatGPT plan in Codex: stops and tool rules
  ${cmd} configure claude-code --write --agent-note
                                 tell the agent its own limits, only when they change
  ${cmd} configure tripwires --agent <id> [--places ${tripwirePlacementChoices()}] [--dry-run] [--remove]
                                 plant decoy keys for one agent outside any repo (rerun rotates)
  integrations: ${integrationChoices()}

${heading("Trust")}
  ${cmd} key status               show passport key storage and strict mode
  ${cmd} key migrate --to os      move a file key into the OS credential store
  New keys use the OS store by default (file fallback with a warning).
  PASSCONTROL_KEY_STORAGE=file   explicitly save new keys in a file (CI/containers)
  PASSCONTROL_KEY_STRICT=1       require OS storage; refuse file keys and fallback
  ${cmd} keygen instance          create the receipt-signing key
  ${cmd} keygen instance --retire <seed>
                                 print the public entry that keeps a rotated-out
                                 key's receipts verifiable
  ${cmd} keygen instance-pq --issuer <origin> [--existing-root <thumbprint>] [--write-env <path>] [--yes-print-secret]
      create the self-hosted PQ hierarchy and print public installation SQL
  ${cmd} keygen instance-root [--yes-print-secret]
                                 create an offline post-quantum instance root
  ${cmd} keygen instance-key --use instance|checkpoint [--emergency] [--yes-print-secret]
                                 create an operational or checkpoint signing key
  ${cmd} instance certify --issuer <url> --key <public-jwk-file>
                                 --use instance|checkpoint [--emergency] [--nbf <unix-seconds>] [--out <file>]
                                 sign an instance key certificate with the offline root
  ${cmd} instance seal-archive --issuer <origin> --root <hash> --leaf-count <n>
                                 --cutover <unix-seconds> --ed25519-kids <kid[,kid]> --out <file>
                                 sign the frozen archive with the offline instance root
  ${cmd} instance verify-cert <file> --root-thumbprint <thumbprint> --root-key <public-jwk-file>
                                 [--issuer <url>] [--use instance|checkpoint] [--emergency] [--at <unix-seconds>]
                                 verify a certificate against the pinned root
  ${cmd} instance anchor --issuer <url> [--out <file>] [--check-issuer]
                                 sign the instance root anchor with both keys
  ${cmd} instance verify-anchor <file> [--jwks <url-or-file> | --offline]
                                 verify an instance root anchor against the
                                 keys its issuer publishes
  ${cmd} checkpoints build --issuer <origin> [--json]
                                 seal the latest completed hour on your instance
  ${cmd} verify receipt <jws> --issuer <origin>
                                 verify a signed call receipt
  ${cmd} verify token <jwt> --audience <aud> --issuer <origin>
                                 verify an agent-to-agent token
    Verification options: --root-thumbprint <thumbprint> | --trust-on-first-use
                          --require-post-quantum [--archive-proof <file>] [--cutover <unix-seconds>]

${heading("Self-host — run your own gateway")}
  Clones the app and runs Docker + Supabase + Redis here. You operate it, and
  your instance signs its own receipts — they verify against your JWKS, not ours.
  ${cmd} setup [--no-open] [--port-offset N] [--app-dir DIR] [--forget-active-credentials]
                                 clone the app, start Docker + Supabase + Redis
  ${cmd} start [--dashboard-only] [--forget-active-credentials]
                                 start the whole local stack (clones the app if missing)
  ${cmd} stop [--dashboard-only]  stop the whole local stack (dashboard + Supabase + Redis)
  ${cmd} restart [--forget-active-credentials]
                                 restart the CLI-managed local dashboard
  ${cmd} local-logs [--follow]    show local dashboard logs
  ${cmd} reset --local --confirm RESET
                                 destroy and recreate the local stack
  ${cmd} unlink                   forget the remembered app checkout

${heading("Config:")}
  Env vars win, then nearest .passcontrol, then ~/.config/passcontrol/config.
  Only the self-host commands (setup/start/reset) ever clone anything. Installed
  globally, they resolve a cloned app checkout in this order:
    --app-dir DIR → PASSCONTROL_APP_ROOT → surrounding checkout → remembered
    checkout in ~/.config/passcontrol/app.json (survives npm uninstall; clear
    it with \`${cmd} unlink\`).
`;
}

function agentUsage() {
  const cmd = cliPrefix();
  return `${heading("Manage agent passports")}

${heading("Usage:")}
  ${cmd} agent list
  ${cmd} agent create <name> [--provider <provider>] [--scope <model-pattern>]
                          [--write [--project] [--force]]
  ${cmd} agent rotate <id> [--grace <seconds>]
  ${cmd} agent suspend <id>
  ${cmd} agent resume <id>
  ${cmd} agent revoke <id>
  ${cmd} agent delegations <id> [--json]
  ${cmd} agent revoke-delegation <id> <jti>|--all

${heading("Examples")}
  ${cmd} agent create prod-summarizer --provider anthropic --scope 'claude-*'
  ${cmd} agent create this-box --write        # save the passport here, never print it
  ${cmd} agent rotate <id> --grace 3600
  ${cmd} agent suspend <id>

Create and rotate generate the post-quantum passport root key on this machine. Only the
public key crosses the control API. The private key is shown once; store it
before leaving the command. Rotation can keep the earlier post-quantum
passport active during the grace period.
Revocation is permanent; suspension is reversible.
`;
}

function assertProvider(provider) {
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`Unknown provider "${provider}". Use one of: ${PROVIDERS.join(", ")}.`);
  }
}

function activeModel(provider, opts = {}) {
  if (opts.model) return opts.model;
  if (process.env.MODEL) return process.env.MODEL;
  if (provider === config.provider) return config.model;
  return defaultModelForProvider(provider);
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function gatewayStatus(noNetwork = false, gateway = config.gateway) {
  if (noNetwork) return { label: "not checked", ok: null };
  const origin = probeGatewayOrigin({ gateway });
  if (!origin) return { label: "invalid configuration", ok: false };
  return probeGatewayVersion(origin);
}

// Wide enough for "System health:", the longest label status prints.
const STATUS_LABEL_WIDTH = 15;

async function printCockpit({ noNetwork = false, json = false } = {}) {
  const gateway = await gatewayStatus(noNetwork);
  const local = managedDashboardTarget();
  const localGateway = await gatewayStatus(noNetwork, local.url);
  const passportSecret = config.passportSecret;
  const passportStorage = config.passportStorage;
  const passportConfigured = Boolean(config.passportId && passportSecret);
  const adminConfigured = Boolean(config.apiKey);
  const dashboard = dashboardStatusLabel(localGateway, noNetwork, local);
  const app = appRootLabel();
  const configFile = configPathLabel(config.sources);
  // This is deliberately credential-gated. Status remains useful to an agent
  // install with no Control key, but it must never probe a tenant endpoint
  // anonymously or make that normal setup state look like a failure.
  const systemHealth = noNetwork ? { state: "not-checked" } : await fetchSystemHealth();

  if (json) {
    console.log(JSON.stringify({
      version: CLI_VERSION,
      gateway: { url: config.gateway, state: gateway.label, healthy: gateway.ok },
      dashboard: { url: local.url, state: dashboard, healthy: localGateway.ok },
      app: { state: app },
      config: {
        source: configFile,
        profile: config.profile,
        provider: config.provider,
        model: config.model,
        passport_configured: passportConfigured,
        passport_key_storage_tier: passportStorage.tier,
        passport_key_storage_source: passportStorage.source,
        passport_key_storage_fallback: passportStorage.fallback,
        control_api_key_configured: adminConfigured,
      },
      system_health: systemHealthForJson(systemHealth),
    }, null, 2));
    return;
  }

  console.log(`${heading("PassControl")}\n`);
  console.log(formatLabel("Gateway", `${gateway.label}  ${config.gateway}`, STATUS_LABEL_WIDTH));
  console.log(formatLabel("Dashboard", `${dashboard}  ${local.url}`, STATUS_LABEL_WIDTH));
  console.log(formatLabel("App", app, STATUS_LABEL_WIDTH));
  console.log(formatLabel("Config", configFile, STATUS_LABEL_WIDTH));
  console.log(formatLabel("Provider", config.provider, STATUS_LABEL_WIDTH));
  console.log(formatLabel("Model", config.model, STATUS_LABEL_WIDTH));
  console.log(formatLabel("Passport", passportConfigured ? redact(config.passportId) : "missing", STATUS_LABEL_WIDTH));
  console.log(formatLabel("Key storage", passportStorage.message, STATUS_LABEL_WIDTH));
  console.log(formatLabel("Admin key", adminConfigured ? redact(config.apiKey, 6) : "missing", STATUS_LABEL_WIDTH));
  console.log(formatLabel("System health", systemHealthLabel(systemHealth), STATUS_LABEL_WIDTH));
  console.log(`${formatLabel("Sidecar", `foreground command (\`${cliCommand("sidecar")}\`)`, STATUS_LABEL_WIDTH)}\n`);
  const next = [];
  if (config.sources.length === 0) {
    next.push(["init", "configure this project"]);
  }
  if (gateway.ok === false) {
    next.push(["start", "start the local control plane"]);
    next.push(["doctor", "diagnose why the gateway is unavailable"]);
  } else if (!passportConfigured) {
    next.push(["agent create <name>", "issue a governed agent passport"]);
    next.push(["open", "finish setup in the Control Tower"]);
  } else {
    next.push(['call "hi"', "test a governed model call"]);
    next.push(["agent list", "inspect the configured fleet"]);
    next.push(["open", "open the Control Tower"]);
  }

  console.log(heading("Next:"));
  for (const [command, description] of next.slice(0, 3)) {
    console.log(`  ${cliCommand(command).padEnd(34)} ${description}`);
  }
}

function safeHealthText(value, fallback = "unavailable") {
  if (typeof value !== "string") return fallback;
  // Keep a compromised/misconfigured server from writing terminal control
  // sequences or an unbounded line into an operator's terminal.
  const clean = value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 240);
  return clean || fallback;
}

async function fetchSystemHealth() {
  if (!config.apiKey) return { state: "skipped" };
  try {
    const health = await api("GET", "/system");
    if (!health || typeof health !== "object") return { state: "unavailable", reason: "invalid response" };
    return { state: "available", health };
  } catch (error) {
    const message = error instanceof Error ? error.message : "request failed";
    return { state: message.startsWith("403 ") ? "restricted" : "unavailable", reason: message };
  }
}

function healthCompatibility(health) {
  return compareProtocolSets(health && typeof health === "object" ? health.protocols : undefined);
}

function shortBuildCommit(value) {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
    ? value.slice(0, 12).toLowerCase()
    : "unknown";
}

function systemBuildSummary(health) {
  const build = health?.build && typeof health.build === "object" ? health.build : {};
  const migrations = health?.migrations && typeof health.migrations === "object" ? health.migrations : {};
  return {
    version: safeHealthText(build.version, "unknown"),
    channel: safeHealthText(build.channel, "unknown"),
    commit: shortBuildCommit(build.commit),
    migrationState: safeHealthText(migrations.state, "unknown"),
    migrationHead: safeHealthText(migrations.expected_head, "unknown"),
    appliedMigrationHead: migrations.applied_head == null
      ? "not recorded"
      : safeHealthText(migrations.applied_head, "unknown"),
  };
}

function systemHealthLabel(result) {
  if (result.state === "skipped") return "skipped (operator read key required)";
  if (result.state === "not-checked") return "not checked (--no-network)";
  if (result.state === "restricted") return "restricted (control key cannot read system health)";
  if (result.state !== "available") return `unavailable (${safeHealthText(result.reason)})`;
  const build = systemBuildSummary(result.health);
  const observed = safeHealthText(result.health.generated_at, "unknown");
  return `${safeHealthText(result.health.overall, "reported")} · observed ${observed} · v${build.version} ${build.channel} ${build.commit} · migrations ${build.migrationState} (${build.appliedMigrationHead} → ${build.migrationHead}) · protocols ${healthCompatibility(result.health).state}`;
}

function systemHealthForJson(result) {
  if (result.state !== "available") return { state: result.state };
  return {
    state: "available",
    overall: safeHealthText(result.health.overall, "reported"),
    observed_at: safeHealthText(result.health.generated_at, "unknown"),
    protocol_compatibility: healthCompatibility(result.health).state,
    build: systemBuildSummary(result.health),
  };
}

function printSystemHealthDiagnostic(result) {
  if (result.state === "skipped") {
    step("System health skipped: an operator read key is required.");
    return;
  }
  if (result.state === "restricted") {
    fail("System health diagnostic restricted (403): this key's owner is not an allowlisted MFA-enrolled system operator.");
    return;
  }
  if (result.state !== "available") {
    fail(`System health diagnostic failed: ${safeHealthText(result.reason)}`);
    return;
  }
  const compatibility = healthCompatibility(result.health);
  const build = systemBuildSummary(result.health);
  const observed = safeHealthText(result.health.generated_at, "unknown");
  ok(`System health ${safeHealthText(result.health.overall, "reported")} · observed ${observed} · v${build.version} ${build.channel} ${build.commit} · migrations ${build.migrationState} (${build.appliedMigrationHead} → ${build.migrationHead}) · protocol compatibility ${compatibility.state}`);
  for (const check of Array.isArray(result.health.checks) ? result.health.checks : []) {
    if (!check || typeof check !== "object") continue;
    const label = safeHealthText(check.label, "System check");
    const state = safeHealthText(check.state, "unknown");
    const summary = safeHealthText(check.summary, "No summary provided.");
    console.log(`  ${label}: ${state} — ${summary}`);
    if (typeof check.action === "string" && check.action.trim()) step(`Remediation: ${safeHealthText(check.action)}`);
  }
}

function appConfigDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "passcontrol");
}

function dashboardStatePath(env = process.env) {
  return path.join(appConfigDir(env), DASHBOARD_STATE_FILE);
}

function dashboardLogPath(env = process.env) {
  return path.join(appConfigDir(env), "local-dashboard.log");
}

function appRootStatePath(env = process.env) {
  return path.join(appConfigDir(env), APP_STATE_FILE);
}

// A directory is a usable stack checkout if it has the bootstrap script, the
// Redis compose file, and a package.json (with the dev:stack/dev:docker scripts).
function isRepoCheckout(dir) {
  return Boolean(
    dir &&
      fs.existsSync(path.join(dir, "scripts", "dev-stack.sh")) &&
      fs.existsSync(path.join(dir, "docker", "compose.yml")) &&
      fs.existsSync(path.join(dir, "package.json"))
  );
}

function readSavedAppRoot() {
  try {
    const saved = JSON.parse(fs.readFileSync(appRootStatePath(), "utf8")).path;
    return typeof saved === "string" ? saved : null;
  } catch {
    return null;
  }
}

function saveAppRoot(dir) {
  const statePath = appRootStatePath();
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(statePath, `${JSON.stringify({ path: dir, savedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
}

function forgetAppRoot() {
  const saved = readSavedAppRoot();
  fs.rmSync(appRootStatePath(), { force: true });
  return saved;
}

// Precedence: explicit env override → the surrounding checkout (npm run cli --) →
// a previously cloned/saved checkout. (An explicit --app-dir outranks all three;
// ensureAppRoot applies it before consulting this.) Returns null when the CLI is
// installed globally and no stack has been set up yet. `source` exists so status
// can say where the path came from — a saved root that outlives the checkout it
// points at is invisible otherwise, which reads as the CLI ignoring the user.
function resolveAppRootSource() {
  const envRoot = process.env.PASSCONTROL_APP_ROOT?.trim();
  if (envRoot) {
    const abs = path.resolve(envRoot);
    if (!isRepoCheckout(abs)) {
      throw new Error(`PASSCONTROL_APP_ROOT=${envRoot} is not a PassControl checkout (missing scripts/dev-stack.sh).`);
    }
    return { path: abs, source: "PASSCONTROL_APP_ROOT" };
  }
  if (process.env.PASSCONTROL_FORCE_INSTALLED !== "1" && isRepoCheckout(PACKAGE_ROOT)) {
    return { path: PACKAGE_ROOT, source: "surrounding checkout" };
  }
  const saved = readSavedAppRoot();
  if (saved && isRepoCheckout(saved)) {
    return { path: path.resolve(saved), source: `saved — \`${cliCommand("unlink")}\` to clear` };
  }
  return null;
}

function resolveAppRoot() {
  return resolveAppRootSource()?.path ?? null;
}

function defaultAppDir() {
  return path.join(os.homedir(), "passcontrol");
}

function appRootLabel() {
  try {
    const resolved = resolveAppRootSource();
    if (!resolved) return `not set up (run \`${cliCommand("setup")}\`)`;
    return `${resolved.path}  (${resolved.source})`;
  } catch (error) {
    return error.message;
  }
}

function commandExists(command) {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function checkDockerInstalled() {
  return commandExists("docker")
    ? { ok: true, message: "Docker CLI: installed." }
    : {
        ok: false,
        message: "Docker CLI: not installed. Fix: install Docker Desktop from https://docs.docker.com/desktop/.",
      };
}

// Every docker call the CLI makes needs a bound, not just the daemon probe. A
// wedged Docker Desktop leaves its CLI socket present and answers nothing, so an
// unbounded `docker ps` waits forever — which is how `doctor --deep` hung
// indefinitely on the very check that exists to REPORT a wedged engine. The
// value is the cold-start allowance argued for in checkDockerDaemon below;
// sharing it keeps one number rather than three that drift.
const DOCKER_TIMEOUT_MS = 15_000;

function checkDockerDaemon() {
  if (!commandExists("docker")) {
    return {
      ok: false,
      message: "Docker daemon: unavailable. Fix: install Docker Desktop, start it, and wait for the engine to become ready.",
    };
  }
  try {
    // Docker Desktop can leave its CLI socket present while the engine is
    // wedged. A diagnostic command must report that state, not hang every
    // onboarding/release check indefinitely — hence a bound.
    //
    // The bound is generous because the failure it must not cause is worse than
    // the one it prevents. At 2s this reported "not running" about a daemon that
    // was merely COLD: it failed the public repo's local-smoke CI job on a runner
    // where Docker was available throughout, and it would tell a first-time user
    // on a slow laptop to go start something already running. A wedged engine
    // still gets caught; it just takes fifteen seconds to say so.
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: DOCKER_TIMEOUT_MS });
    return { ok: true, message: "Docker daemon: running." };
  } catch (error) {
    // A timeout and a stopped daemon need different things from the reader, so
    // they must not share a sentence. `execFileSync` surfaces the timeout kill as
    // ETIMEDOUT, or as the signal it used when the platform reports no code.
    const timedOut = error?.code === "ETIMEDOUT" || error?.signal === "SIGTERM";
    return {
      ok: false,
      message: timedOut
        ? "Docker daemon: did not respond within 15s. The engine may still be starting — wait and re-run. If it persists, Docker is wedged: restart Docker Desktop."
        : "Docker daemon: not running. Fix: start Docker Desktop and wait for the engine to become ready.",
    };
  }
}

function checkSupabaseInstalled() {
  return commandExists("supabase")
    ? { ok: true, message: "Supabase CLI: installed." }
    : {
        ok: false,
        message: "Supabase CLI: not installed. Fix: install it from https://supabase.com/docs/guides/local-development/cli/getting-started.",
      };
}

function checkNodeVersion() {
  const version = process.versions.node;
  const major = Number(version.split(".")[0]);
  return major >= 26
    ? { ok: true, message: `Node.js: v${version} (supported).` }
    : {
        ok: false,
        message: `Node.js: v${version} is unsupported. Fix: install Node.js 26 or newer from https://nodejs.org/.`,
      };
}

async function promptLine(question, fallback) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim();
    return answer || fallback;
  } finally {
    rl.close();
  }
}

async function readHiddenLine(question, { output = process.stdout, cancelled = "Passport import cancelled." } = {}) {
  if (!process.stdin.isTTY) {
    let value = "";
    for await (const chunk of process.stdin) value += chunk;
    return value.replace(/\r?\n$/u, "").trim();
  }
  if (typeof process.stdin.setRawMode !== "function") {
    throw new Error("This terminal cannot hide secret input. Redirect the secret on stdin from a private file or secret manager.");
  }
  process.stdin.setRawMode(true);
  output.write(question);
  process.stdin.resume();
  return await new Promise((resolve, reject) => {
    let value = "";
    const finish = (error = null) => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      output.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const byte of Buffer.from(chunk)) {
        if (byte === 3) return finish(new Error(cancelled));
        if (byte === 10 || byte === 13) return finish();
        if (byte === 8 || byte === 127) value = value.slice(0, -1);
        else value += String.fromCharCode(byte);
      }
    };
    process.stdin.on("data", onData);
  });
}

/**
 * Yes/no prompt. Enter means YES unless `{ default: false }` is passed.
 *
 * The option exists for one caller — `passcontrol login` asking before it
 * replaces a passport secret. That answer is unrecoverable, so the reply an
 * operator gives by reflex has to be the one that changes nothing. Every other
 * caller keeps the enter-means-yes behaviour it was written against.
 */
async function confirmYes(question, { default: fallback = true } = {}) {
  const answer = (await promptLine(question, "")).toLowerCase();
  if (answer === "") return fallback;
  return answer === "y" || answer === "yes";
}

const GATEWAY_BOUND_CONFIG_KEYS = [
  "PASSCONTROL_GATEWAY",
  "PASSPORT_ID",
  "PASSPORT_SECRET",
  "PASSPORT_KEY_STORAGE",
  "PASSCONTROL_API_KEY",
];

function sameOrigin(left, right) {
  try {
    return bareGatewayOrigin(left) === bareGatewayOrigin(right);
  } catch {
    return false;
  }
}

/** Decide a local-mode transition before starting any service. The decision is
 * committed only after the local PassControl endpoint is healthy. */
async function prepareLocalActivation(target, opts = {}) {
  const shellOverride = GATEWAY_BOUND_CONFIG_KEYS.find((key) => operatorEnv(key) !== undefined);
  if (shellOverride) {
    throw new Error(
      `${shellOverride} comes from the operator environment, so a global self-host configuration cannot replace it. Unset it before running this command.`
    );
  }

  const project = config.sources.find((source) =>
    source.type === "project" && GATEWAY_BOUND_CONFIG_KEYS.some((key) => Object.hasOwn(source.values, key))
  );
  if (project) {
    throw new Error(
      `${project.path} overrides gateway-bound configuration. PassControl will not rewrite a project file during a machine-wide self-host switch. Remove those lines or run the command outside that project.`
    );
  }

  const global = config.sources.find((source) => source.type === "global");
  const values = global?.values ?? {};
  const switching = !sameOrigin(config.gateway, target.url);
  const passportId = String(values.PASSPORT_ID ?? "").trim();
  const storageMarker = String(values.PASSPORT_KEY_STORAGE ?? "").trim();
  const hasCredentials = switching && Boolean(
    passportId ||
    String(values.PASSPORT_SECRET ?? "").trim() ||
    storageMarker ||
    String(values.PASSCONTROL_API_KEY ?? "").trim()
  );

  if (hasCredentials && opts.forgetActiveCredentials !== true) {
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive) {
      throw new Error(
        "Switching this machine to self-host would forget gateway-bound credentials. Re-run interactively to confirm, or pass --forget-active-credentials. --yes never authorises credential deletion."
      );
    }
    warn(`The current credentials are bound to ${config.gateway}.`);
    warn("Forgetting them locally does not revoke the remote control key or Passport agent.");
    const confirmed = await confirmYes(
      `Forget the local credentials and switch this machine to ${target.url}? [y/N] `,
      { default: false }
    );
    if (!confirmed) throw new Error("Self-host switch cancelled; no services or credentials were changed.");
  }

  return {
    target,
    switching,
    hasCredentials,
    passportId,
    storageMarker,
    previousGateway: config.gateway,
    globalPath: globalConfigPath(),
    globalValues: values,
  };
}

function restoreFileAtomically(file, contents) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.restore-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, contents, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function forgetCachedPassport(gateway, passportId) {
  try {
    requirePqPassportId(passportId);
  } catch (error) {
    if (error.status === 426) warn(error.message);
    return;
  }
  try {
    await createFilePassStore().clear(passCacheKey(bareGatewayOrigin(gateway), passportId));
  } catch {
    warn("Could not remove the cached boarding pass.");
  }
}

async function commitLocalActivation(prepared) {
  const patch = localActivationPatch({
    switching: prepared.switching,
    globalValues: prepared.globalValues,
    targetUrl: prepared.target.url,
  });
  if (!patch) return;
  const existed = fs.existsSync(prepared.globalPath);
  const previous = existed ? fs.readFileSync(prepared.globalPath, "utf8") : null;
  mergeConfigFileAtomic(prepared.globalPath, patch);
  if (!prepared.switching) {
    // A fresh machine: nothing to forget, only the gateway to record so that
    // `login` targets this stack instead of Cloud.
    ok(`active gateway set to ${prepared.target.url}`);
    return;
  }

  if (prepared.storageMarker === PASSPORT_KEY_STORAGE_OS && prepared.passportId) {
    const removed = createPassportCredentialStore().delete(prepared.passportId);
    if (!removed.ok) {
      if (previous === null) fs.rmSync(prepared.globalPath, { force: true });
      else restoreFileAtomically(prepared.globalPath, previous);
      throw new Error(
        `${removed.message}. The gateway switch was rolled back because the old Passport key could not be removed from the OS credential store.`
      );
    }
  }

  if (prepared.passportId) {
    await forgetCachedPassport(prepared.previousGateway, prepared.passportId);
  }
  ok(`active gateway set to ${prepared.target.url}`);
  if (prepared.hasCredentials) {
    warn(`Credentials for ${prepared.previousGateway} were forgotten locally, not revoked remotely.`);
    if (prepared.passportId) warn(`Remote Passport ID that may still need cleanup: ${prepared.passportId}`);
    warn("Return to the previous gateway with an authorised machine to revoke any remaining remote identity.");
  }
}

// Resolve the stack checkout, cloning the public repo on demand when the CLI is
// installed globally. `clone: false` never clones — it errors with a pointer to
// `passcontrol setup` (used by reset/doctor, where there's nothing yet to act on).
async function ensureAppRoot({ clone = false, appDir, yes = false } = {}) {
  // An explicit --app-dir is the strongest signal there is and must outrank a
  // saved checkout. It used to lose: resolveAppRoot() ran first, so a stale
  // ~/.config/passcontrol/app.json (which survives `npm uninstall -g`) meant
  // `setup --app-dir NEW` silently kept using the old directory, with no error
  // and no way to repoint short of deleting an undocumented state file.
  // parseArgv yields `true` for a valueless --app-dir; path.resolve(true) would
  // throw a raw TypeError that reads as a crash rather than a usage mistake.
  if (appDir !== undefined && typeof appDir !== "string") {
    throw new Error(`--app-dir needs a directory path, e.g. \`${cliCommand("setup --app-dir ~/passcontrol")}\`.`);
  }
  const explicit = appDir ? path.resolve(appDir) : null;
  if (explicit && isRepoCheckout(explicit)) {
    saveAppRoot(explicit);
    appRoot = explicit;
    return appRoot;
  }
  if (appRoot) return appRoot;
  if (!explicit) {
    const resolved = resolveAppRoot();
    if (resolved) {
      appRoot = resolved;
      return appRoot;
    }
  }
  if (!clone) {
    throw new Error(
      explicit
        ? `--app-dir ${appDir} is not a PassControl checkout (missing scripts/dev-stack.sh).`
        : `No PassControl app checkout found. Run \`${cliCommand("setup")}\` to clone and start it, or set PASSCONTROL_APP_ROOT to an existing checkout.`
    );
  }

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive && !yes) {
    throw new Error(
      `No PassControl app checkout found. Re-run \`${cliCommand("setup")}\` in an interactive terminal, or pass --yes (with optional --app-dir <path>) to clone ${PUBLIC_REPO_URL} non-interactively.`
    );
  }

  const target =
    explicit ??
    path.resolve(interactive ? await promptLine(`Where should the PassControl app be cloned? [${defaultAppDir()}] `, defaultAppDir()) : defaultAppDir());
  if (fs.existsSync(target) && fs.readdirSync(target).length) {
    if (isRepoCheckout(target)) {
      saveAppRoot(target);
      appRoot = target;
      ok(`Using existing PassControl checkout at ${target}`);
      return appRoot;
    }
    throw new Error(`${target} already exists and is not empty. Choose an empty path with --app-dir.`);
  }

  if (!commandExists("git")) {
    throw new Error("git is required to fetch the PassControl app. Install it from https://git-scm.com/downloads, then retry.");
  }
  if (interactive && !yes) {
    const proceed = await confirmYes(`Clone ${PUBLIC_REPO_URL} into ${target} and install dependencies? [Y/n] `);
    if (!proceed) throw new Error("Aborted — nothing was cloned.");
  }

  step(`Cloning ${PUBLIC_REPO_URL} → ${target}…`);
  await runCommand("git", ["clone", "--depth", "1", PUBLIC_REPO_URL, target], { cwd: process.cwd() });
  step("Installing dependencies (npm install)…");
  await runCommand(process.platform === "win32" ? "npm.cmd" : "npm", ["install"], { cwd: target });
  saveAppRoot(target);
  appRoot = target;
  ok(`PassControl app ready at ${target}`);
  return appRoot;
}

// The Supabase project id setup baked into supabase/config.toml. Read it back
// rather than re-deriving it from the directory name and a --port-offset: the
// offset is a setup-time flag nobody passes again on `start`, and config.toml is
// what the Supabase CLI itself will use.
function localSupabaseProjectId() {
  const configPath = path.join(appRoot, "supabase", "config.toml");
  const configText = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  return configText.match(/^project_id\s*=\s*"([^"]+)"\s*$/m)?.[1] ?? path.basename(appRoot);
}

function localComposeProjectName() {
  return `passcontrol_${localSupabaseProjectId().replace(/[^A-Za-z0-9]/g, "_").toLowerCase()}`;
}

// Same container filter scripts/dev-stack.sh uses to find the DB to migrate.
function localSupabaseIsRunning() {
  try {
    return Boolean(
      execFileSync(
        "docker",
        ["ps", "-q", "--filter", `label=com.supabase.cli.project=${localSupabaseProjectId()}`, "--filter", "name=supabase_db"],
        { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS }
      ).trim()
    );
  } catch {
    return false;
  }
}

// The port the dashboard will actually reach Redis on, read from the env file
// rather than assumed. `setup --port-offset N` moves SRH, and bringing compose
// up on the compose default while the app reads the offset port gives you a
// Redis that is up and unreachable — every nonce, budget reservation and
// kill-switch read failing against a container that looks healthy in `docker ps`.
function localRedisPort() {
  const compose = fs.readFileSync(path.join(appRoot, "docker", "compose.yml"), "utf8");
  const fallback = Number(compose.match(/PASSCONTROL_SRH_PORT:-(\d+)/)?.[1] ?? 8079);
  try {
    const envText = fs.readFileSync(path.join(appRoot, ".env.docker"), "utf8");
    const port = Number(new URL(envText.match(/^UPSTASH_REDIS_REST_URL=(.*)$/m)?.[1]?.trim()).port);
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch {
    // An unreadable or malformed env file is reported by the caller's own
    // configuration check; fall back rather than failing here.
  }
  return fallback;
}

// The other half of `passcontrol start`. `stop` takes the dashboard, Supabase and
// Redis down together; a start that raised only the dashboard left that pair
// asymmetric, and the result is worse than a plain failure — the Control Tower
// comes back up and every page on it errors, because the Postgres it reads and
// the Redis holding the kill switch are both still stopped. Nothing on screen
// names the cause.
//
// Deliberately NOT `npm run dev:stack`. That script also rewrites .env.docker,
// applies every migration and seeds a dev user: first-run work that belongs to
// `setup`, and that would turn a routine restart into a schema event. `start`
// raises exactly what `stop` lowered, and nothing else.
async function startLocalServices() {
  for (const check of [checkDockerInstalled(), checkDockerDaemon(), checkSupabaseInstalled()]) {
    if (!check.ok) throw new Error(check.message);
  }

  if (localSupabaseIsRunning()) {
    ok("Supabase already running");
  } else {
    step("Starting Supabase (Postgres, Vault, Auth)…");
    // -x studio mirrors scripts/dev-stack.sh: Studio's image is flaky enough
    // here to fail its health check and roll the whole stack back, and nothing
    // depends on it — PassControl ships its own dashboard.
    await runLocalCommand("supabase", ["start", "-x", "studio"]);
    ok("Supabase running");
  }

  const redisPort = localRedisPort();
  if (await portIsListening(redisPort)) {
    ok(`Redis already running on port ${redisPort}`);
  } else {
    step("Starting Redis…");
    await runLocalCommand("docker", ["compose", "-f", "docker/compose.yml", "up", "-d"], {
      ...process.env,
      COMPOSE_PROJECT_NAME: localComposeProjectName(),
      PASSCONTROL_SRH_PORT: String(redisPort),
    });
    ok(`Redis running on port ${redisPort}`);
  }
}

function parseLocalDashboard(value, label = "PASSCONTROL_GATEWAY") {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid ${label} URL.`);
  }

  if (url.protocol !== "http:" || !LOCAL_DASHBOARD_HOSTS.has(url.hostname)) {
    throw new Error(
      `passcontrol only manages local HTTP gateways on localhost, 127.0.0.1 or [::1].`
    );
  }
  if (!url.port) {
    throw new Error(
      `${label} is a local URL without an explicit port. Use ${LOCAL_DASHBOARD_ORIGIN}, or specify the port of the local dashboard you intend PassControl to manage.`
    );
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid local dashboard port in ${label}.`);
  }
  return { url: url.toString().replace(/\/$/, ""), port };
}

function canonicalLocalDashboard() {
  return parseLocalDashboard(LOCAL_DASHBOARD_ORIGIN, "the canonical local dashboard");
}

/** Resolve the local process target independently from the active Cloud/API
 * gateway. A running state file wins, then an explicit valid local gateway;
 * remote active config falls back to the canonical local dashboard. */
function managedDashboardTarget({ forceCanonical = false } = {}) {
  if (!forceCanonical) {
    const state = readDashboardState();
    if (state?.gateway) {
      try {
        return { ...parseLocalDashboard(state.gateway, "saved dashboard state"), state };
      } catch {
        removeDashboardState();
      }
    }
    let parsed = null;
    try {
      parsed = new URL(config.gateway);
    } catch {
      // The active gateway is reported separately; local management still has
      // a deterministic target.
    }
    if (parsed?.protocol === "http:" && LOCAL_DASHBOARD_HOSTS.has(parsed.hostname)) {
      // Deliberately outside the URL parse catch: a local URL without a port is
      // a configuration error, not a reason to silently choose another port.
      return parseLocalDashboard(config.gateway);
    }
  }
  return canonicalLocalDashboard();
}

function readDashboardState() {
  const statePath = dashboardStatePath();
  try {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!Number.isInteger(state.pid) || state.pid < 1) throw new Error("bad pid");
    return state;
  } catch {
    return null;
  }
}

function removeDashboardState() {
  fs.rmSync(dashboardStatePath(), { force: true });
}

/**
 * The command line of a live process, or null when it cannot be read.
 *
 * `ps -o command=` on macOS and Linux; on Windows, the CIM process record via
 * PowerShell (present on every supported Windows). Bounded, never throws.
 */
function processCommandLine(pid) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`],
        { encoding: "utf8", timeout: 10_000, windowsHide: true }
      );
      return out.trim() || null;
    }
    const out = execFileSync("ps", ["-o", "command=", "-p", String(Number(pid))], { encoding: "utf8", timeout: 5_000 });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Whether the recorded PID is still the supervisor this CLI spawned (C7).
 *
 * A live PID alone is not proof: after a crash or reboot the state file
 * survives and the OS reuses the number, and `stop` then signalled the new
 * owner's whole process group — or, on Windows, `taskkill /T` its tree. The
 * state records the script the supervisor runs; the PID is ours only while its
 * command line still names it. Older state files without `script` fall back to
 * the launcher's file name.
 *
 * "unknown" (the command line could not be read) is not "ours": status still
 * reports it, but nothing is killed on an unverified PID.
 */
function managedDashboardIdentity(state) {
  const command = processCommandLine(state.pid);
  if (command === null) return "unknown";
  const expected = typeof state.script === "string" && state.script ? state.script : "dev-docker.mjs";
  return command.includes(expected) ? "ours" : "other";
}

function runningManagedDashboard() {
  const state = readDashboardState();
  if (!state) return null;
  try {
    process.kill(state.pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") removeDashboardState();
    return null;
  }
  const identity = managedDashboardIdentity(state);
  if (identity === "other") {
    // The PID now belongs to something else. The dashboard we started is gone.
    removeDashboardState();
    return null;
  }
  return { ...state, verified: identity === "ours" };
}

function dashboardStatusLabel(gateway, noNetwork, target = managedDashboardTarget()) {
  if (noNetwork) return "local server not checked";
  const managed = runningManagedDashboard();
  if (managed) return gateway.ok ? `CLI-managed (PID ${managed.pid})` : `CLI-managed, unhealthy (PID ${managed.pid})`;
  return gateway.ok ? `online at ${target.url} (not managed by CLI)` : `stopped (${target.url})`;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function portIsListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (listening) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(listening);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

async function waitForPortRelease(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!await portIsListening(port)) return true;
    await pause(100);
  }
  return !await portIsListening(port);
}

/**
 * Adapter over cli/gateway-wait.mjs — that module owns the decision, this
 * supplies the three real probes. `port` and `pid` are optional because one
 * caller (an already-running dashboard we did not spawn) knows the pid but the
 * budget logic is the same either way.
 */
async function waitForGateway({ gateway = LOCAL_DASHBOARD_ORIGIN, port = null, pid = null } = {}) {
  return awaitGateway({
    probeGateway: async () => (await gatewayStatus(false, gateway)).ok,
    probePort: port ? () => portIsListening(port) : null,
    processAlive: pid
      ? () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        }
      : null,
    onCompiling: () =>
      step("server is up and compiling — first run only, this can take a couple of minutes…"),
  });
}

function ownSupabaseDatabaseIsRunning(offset = 0) {
  try {
    const root = appRoot ?? resolveAppRoot();
    if (!root) return false;
    const project = `${path.basename(root)}${offset ? `-${offset}` : ""}`;
    return Boolean(
      execFileSync("docker", ["ps", "-q", "--filter", `name=^/supabase_db_${project}$`], { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS }).trim()
    );
  } catch {
    return false;
  }
}

/** Which containers hold `ports`, so a refusal can name the stack to stop. Empty when Docker cannot say. */
function dockerPortHolders(ports) {
  try {
    const listing = execFileSync("docker", ["ps", "--format", "{{.Names}}\t{{.Ports}}"], { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS });
    return portHolders(listing, ports);
  } catch {
    return [];
  }
}

async function assertLocalStackPortsAvailable(offset = 0, { rerun = cliCommand("setup") } = {}) {
  if (ownSupabaseDatabaseIsRunning(offset)) return;
  const busy = [];
  for (const port of LOCAL_STACK_PORTS.map((port) => port + offset)) {
    if (await portIsListening(port)) busy.push(port);
  }
  if (busy.length) {
    throw new Error(stackPortConflictMessage({ busy, holders: dockerPortHolders(busy), rerun }));
  }
}

async function checkLocalStackPorts(offset = 0) {
  // Named in the line, so an install made with --port-offset can see which
  // ports were actually checked.
  const label = offset ? `Local stack ports (offset ${offset})` : "Local stack ports";
  try {
    await assertLocalStackPortsAvailable(offset);
    return { ok: true, message: `${label}: available.` };
  } catch (error) {
    return {
      ok: false,
      message: `${label}: unavailable. Fix: stop the conflicting project or rerun setup with --port-offset N. Details: ${error.message}`,
    };
  }
}

/**
 * The port offset `setup` baked into this checkout's supabase/config.toml, or 0
 * when it was never set up. Read back, as `update` does (stackFromConfig),
 * because the offset is a setup-time flag nobody passes again: checking at 0
 * reported a working --port-offset install as "ports unavailable".
 */
function installedStackOffset() {
  try {
    const root = appRoot ?? resolveAppRoot();
    if (!root) return 0;
    const configPath = path.join(root, "supabase", "config.toml");
    if (!fs.existsSync(configPath)) return 0;
    return stackFromConfig(fs.readFileSync(configPath, "utf8"))?.offset ?? 0;
  } catch {
    return 0;
  }
}

async function runLocalPrerequisiteChecks({ offset = 0, report = false, enforce = false, includeNode = true } = {}) {
  const results = [
    checkDockerInstalled(),
    checkDockerDaemon(),
    checkSupabaseInstalled(),
    ...(includeNode ? [checkNodeVersion()] : []),
    await checkLocalStackPorts(offset),
  ];

  if (report) {
    step("Local prerequisites");
    for (const result of results) (result.ok ? ok : fail)(result.message);
  }

  if (enforce) {
    // Every failure, not just the first. These checks are independent, and each
    // one a first-time user hits is its own install-and-come-back detour; finding
    // them one run at a time turns a single setup into three sittings. `results`
    // already holds them all — only the reporting was lossy.
    const failures = results.filter((result) => !result.ok);
    if (failures.length > 0) {
      // `fail()` marks the first line; the rest carry their own marker so a
      // four-item list does not read as one failure with three stray sentences.
      throw new Error(failures.map((failure) => failure.message).join("\n\u2717 "));
    }
  }
  return results;
}

// `passcontrol start` — one command for "start PassControl", the mirror of what
// `stop` already does. The configuration check and the services come BEFORE the
// gateway health check on purpose: "the dashboard is answering" is not the same
// claim as "PassControl is up", and returning early on it is how you end up with
// a Control Tower talking to a stopped database.
async function startDashboard(opts = {}) {
  await ensureAppRoot({ clone: true, appDir: opts.appDir, yes: opts.yes });
  const dashboard = opts.dashboardTarget ?? managedDashboardTarget({ forceCanonical: opts.forceCanonical === true });

  const envFile = path.join(appRoot, ".env.docker");
  if (!fs.existsSync(envFile)) {
    throw new Error(`Local stack is not configured. Run \`${cliCommand("setup")}\` in ${appRoot} first.`);
  }

  if (opts.dashboardOnly) step("Leaving Supabase and Redis alone (--dashboard-only).");
  else await startLocalServices();

  if ((await gatewayStatus(false, dashboard.url)).ok) {
    ok(`dashboard already online at ${dashboard.url}`);
    return dashboard;
  }

  const running = runningManagedDashboard();
  if (running) {
    step(`dashboard is still starting (PID ${running.pid}); waiting for ${dashboard.url}…`);
    if (await waitForGateway({ gateway: dashboard.url, port: dashboard.port, pid: running.pid })) {
      ok(`dashboard online at ${dashboard.url}`);
      return dashboard;
    }
    throw new Error(`CLI-managed dashboard (PID ${running.pid}) did not become ready. See ${running.logPath}.`);
  }

  const statePath = dashboardStatePath();
  const logPath = dashboardLogPath();
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(logPath, "a", 0o600);
  // `node scripts/dev-docker.mjs` rather than `npm run dev:docker`: identical
  // work (that is all the npm script is now), minus npm/cmd wrappers. Next's CLI
  // still forks its HTTP worker, so this pid is deliberately the SUPERVISOR.
  // Unix stops its process group; Windows uses taskkill /T for the whole tree.
  //
  // `detached` is set on BOTH platforms, and the two reasons are different.
  // Unix needs it for the process group `stopDashboard` signals with kill(-pid).
  // Windows needs it for something else entirely: it is what lets the child
  // outlive us at all. This read `process.platform !== "win32"` — detached only
  // on Unix, on the reasoning that Windows takes its tree from taskkill and so
  // has no use for a process group. True, and it answered the wrong question.
  //
  // `child.unref()` below only lets the PARENT exit; it does not let the child
  // survive. So on Windows `passcontrol start` raised the dashboard, waited for
  // it, truthfully printed "dashboard online" — waitForGateway requires a live
  // pid and an answering gateway on the same poll — and then killed it by
  // returning. `setup` did the same, which is worse: a first-run self-hoster is
  // handed a URL that stops working as they read it, with an empty log and no
  // error anywhere. Reported and reproduced on Windows 11, 2026-09-13.
  const devServer = path.join(appRoot, "scripts", "dev-docker.mjs");
  if (!fs.existsSync(devServer)) {
    throw new Error(`${devServer} is missing — this checkout is incomplete or predates the local-stack launcher. Re-clone, or run \`npm run dev:docker\` from ${appRoot} by hand.`);
  }
  const child = spawn(process.execPath, [devServer], {
    cwd: appRoot,
    detached: true,
    env: { ...process.env, PORT: String(dashboard.port) },
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  child.unref();
  fs.writeFileSync(
    statePath,
    // `script` is the identity check's anchor — see managedDashboardIdentity.
    `${JSON.stringify({ pid: child.pid, script: devServer, gateway: dashboard.url, port: dashboard.port, logPath, startedAt: new Date().toISOString() })}\n`,
    { mode: 0o600 }
  );

  step(`starting local dashboard at ${dashboard.url}…`);
  if (!await waitForGateway({ gateway: dashboard.url, port: dashboard.port, pid: child.pid })) {
    removeDashboardState();
    throw new Error(`Dashboard did not become ready. See ${logPath}.`);
  }
  ok(`dashboard online at ${dashboard.url}`);
  return dashboard;
}

/**
 * Take down pid and everything below it on Windows. Reports, never throws.
 *
 * `taskkill /T` WITHOUT `/F` asks politely, and asking needs somewhere to ask:
 * a `DETACHED_PROCESS` child has no console and no window, so Windows answers
 * "This process can only be terminated forcefully (with /F option)" and taskkill
 * exits NON-ZERO. `execFileSync` turns a non-zero exit into a throw.
 *
 * That throw is why `passcontrol stop --dashboard-only` refused on Windows the
 * moment the dashboard started being spawned detached: the catch around it only
 * rescued `ESRCH`, a POSIX errno a failing taskkill cannot produce, so it
 * rethrew and abandoned the stop eight lines above the `/F` escalation the
 * function already had. The two-stage design was right; the throw jumped stage
 * two. Reported from a Windows 11 box, 2026-09-13.
 *
 * So a non-zero exit is an ANSWER here, not an exception — it is how Windows
 * says "use /F" — and the caller decides what to do about it. Whether the
 * dashboard is actually down is settled by the port, not by this.
 */
function windowsTaskkillTree(pid, { force }) {
  const args = ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
  try {
    execFileSync("taskkill.exe", args, { encoding: "utf8", timeout: 10_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function stopDashboard() {
  const state = runningManagedDashboard();
  if (!state) {
    ok("No CLI-managed local dashboard is running.");
    return;
  }
  if (!state.verified) {
    // Refuse rather than guess: signalling a process group we cannot identify
    // is exactly the failure this check exists to prevent.
    throw new Error(
      `Could not confirm that PID ${state.pid} is the dashboard this CLI started, so it was not stopped. ` +
        `Stop it yourself if it is, then delete ${dashboardStatePath()}.`
    );
  }

  if (process.platform === "win32") {
    // Politely first — it lets Next flush if anything is listening for it — but
    // escalate the instant taskkill says it cannot, rather than waiting out a
    // port that a refused kill is never going to release. The port check below
    // is still the authority, and still escalates on its own.
    if (!windowsTaskkillTree(state.pid, { force: false })) {
      windowsTaskkillTree(state.pid, { force: true });
    }
  } else {
    try {
      process.kill(-state.pid, "SIGTERM");
    } catch (error) {
      if (error.code === "ESRCH") {
        removeDashboardState();
        ok("No CLI-managed local dashboard is running.");
        return;
      }
      throw error;
    }
  }

  if (!await waitForPortRelease(state.port)) {
    if (process.platform === "win32") windowsTaskkillTree(state.pid, { force: true });
    else process.kill(-state.pid, "SIGKILL");
    if (!await waitForPortRelease(state.port)) {
      throw new Error(`Dashboard (PID ${state.pid}) did not release port ${state.port}.`);
    }
  }
  removeDashboardState();
  ok(`stopped CLI-managed dashboard (PID ${state.pid})`);
}

// `passcontrol stop` — one command for "stop PassControl". Previously this halted
// only the CLI-managed dashboard, so a developer still had to remember
// `supabase stop` and a `docker compose` invocation in the right directory to
// actually free the ports and the RAM.
//
// Deliberately NON-DESTRUCTIVE: it stops containers but never removes volumes, so
// the Vault, passports, and audit log survive. Wiping local data stays with
// `passcontrol reset --local --confirm RESET`, which asks before it deletes.
async function stopCommand(opts = {}) {
  await stopDashboard();

  if (opts.dashboardOnly) {
    step("Left Supabase and Redis running (--dashboard-only).");
    return;
  }

  let root;
  try {
    root = resolveAppRoot();
  } catch (error) {
    // A bad PASSCONTROL_APP_ROOT shouldn't turn "stop" into a failure — the
    // dashboard is already down, which is most of what was asked for.
    step(error.message);
    return;
  }
  if (!root) {
    step(`No local stack checkout found — nothing else to stop (\`${cliCommand("setup")}\` creates one).`);
    return;
  }
  // Helpers below (localComposeProjectName) read the module-level appRoot, which
  // is only populated by ensureAppRoot() on the setup path. Stop never clones, so
  // publish the resolved checkout here.
  appRoot = root;

  // Each service is stopped independently and tolerantly: a stack that is already
  // down, or half down, must still end with everything down and exit 0.
  await stopLocalService("Supabase", "supabase", ["stop"], root);
  await stopLocalService(
    "Redis",
    "docker",
    ["compose", "-f", "docker/compose.yml", "down"],
    root,
    { ...process.env, COMPOSE_PROJECT_NAME: localComposeProjectName() }
  );

  ok("PassControl stopped. Local data kept — `passcontrol reset --local` wipes it.");
}

/** Stop one local service, reporting rather than throwing when it is already down. */
async function stopLocalService(label, command, args, cwd, env = process.env) {
  if (!commandExists(command)) {
    step(`${label}: \`${command}\` not found — skipping.`);
    return;
  }
  try {
    await runCommand(command, args, { cwd, env });
    ok(`${label} stopped`);
  } catch {
    step(`${label}: already stopped (or not running).`);
  }
}

async function restartDashboard(opts = {}) {
  const target = opts.dashboardTarget ?? managedDashboardTarget();
  const managed = runningManagedDashboard();
  if (!managed) {
    if ((await gatewayStatus(false, target.url)).ok) {
      throw new Error("Dashboard is online but was not started by passcontrol; stop it manually before restarting.");
    }
    return startDashboard({ ...opts, dashboardTarget: target });
  }
  await stopDashboard();
  return startDashboard({ ...opts, dashboardTarget: target });
}

async function startLocalCommand(opts = {}) {
  const target = managedDashboardTarget();
  const activation = await prepareLocalActivation(target, opts);
  const dashboard = await startDashboard({ ...opts, dashboardTarget: target });
  await commitLocalActivation(activation);
  return dashboard;
}

async function restartLocalCommand(opts = {}) {
  const target = managedDashboardTarget();
  const activation = await prepareLocalActivation(target, opts);
  const dashboard = await restartDashboard({ ...opts, dashboardTarget: target });
  await commitLocalActivation(activation);
  return dashboard;
}

async function localLogsCommand(opts = {}) {
  const logPath = dashboardLogPath();
  if (!fs.existsSync(logPath)) {
    throw new Error(`No local dashboard log found at ${logPath}. Run \`passcontrol start\` first.`);
  }
  if (!opts.follow) {
    process.stdout.write(fs.readFileSync(logPath, "utf8"));
    return;
  }
  if (process.platform === "win32") {
    throw new Error(`Live log following is not available on Windows. Open ${logPath} directly.`);
  }
  await new Promise((resolve, reject) => {
    const child = spawn("tail", ["-n", "100", "-f", logPath], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`tail exited with code ${code}.`)));
  });
}

// Windows will not spawn a `.cmd`/`.bat` without a shell. Since Node 18.20.2 /
// 20.12.2 (the CVE-2024-27980 hardening) it refuses outright with EINVAL rather
// than executing it, which is how `passcontrol setup` died on the very first
// step with nothing but `✗ spawn EINVAL` to go on.
//
// Scoped to batch files ON PURPOSE, not applied to every spawn. `runCommand`
// also carries `docker compose -f docker/compose.yml` and `supabase start`;
// routing those through cmd.exe would re-introduce shell quoting to arguments
// that today are passed as an array and are safe in a path containing spaces.
function batchFileShell(command) {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(command) ? { shell: true } : {};
}

async function runCommand(command, args, { cwd = appRoot, env = process.env } = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: "inherit", ...batchFileShell(command) });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${command} exited with code ${code}.`)));
  });
}

async function runLocalCommand(command, args, env = process.env) {
  await runCommand(command, args, { cwd: appRoot, env });
}

// The saved app root lives outside the npm package, so `npm uninstall -g` leaves
// it behind and a reinstall silently keeps pointing at the old checkout. `unlink`
// is the supported way to forget it — without this, deleting an undocumented
// state file by hand is the only reset.
function unlinkCommand() {
  const statePath = appRootStatePath();
  // Branch on the file, not on readSavedAppRoot(): that returns null for corrupt
  // JSON exactly as it does for a missing file, so keying off it would report
  // "does not exist" about a file that does — and leave the blockage in place.
  if (!fs.existsSync(statePath)) {
    ok(`No saved app checkout to forget (${statePath} does not exist).`);
    return;
  }
  const saved = readSavedAppRoot();

  // Forgetting the path while the stack is up strands it: `stop` resolves the
  // checkout to bring Supabase and Redis down, and can't once the path is gone.
  const running = runningManagedDashboard();
  if (running) {
    warn(`A CLI-managed dashboard (PID ${running.pid}) is still running from ${saved ?? "the saved checkout"}.`);
    warn(`Run \`${cliCommand("stop")}\` first, or stop it from that checkout by hand.`);
  }

  forgetAppRoot();
  ok(saved ? `Forgot the saved app checkout ${saved} (removed ${statePath}).` : `Removed an unreadable app checkout state file (${statePath}).`);
  // `setup --app-dir` runs the Docker/Supabase prerequisite gate before it
  // repoints, so it is not the zero-dependency answer; name the env override too.
  step(`Link another with \`${cliCommand("setup --app-dir <path>")}\` (also starts the local stack),`);
  step("or set PASSCONTROL_APP_ROOT=<path> for a one-off override.");
}

async function resetLocalStack(opts = {}) {
  if (opts.local !== true) {
    throw new Error("Usage: passcontrol reset --local --confirm RESET");
  }
  managedDashboardTarget();
  if (opts.confirm !== "RESET") {
    throw new Error("reset refuses to delete local data without `--confirm RESET`.");
  }
  await ensureAppRoot({ clone: false });

  step("Resetting local PassControl data, Supabase, and Redis…");
  await stopDashboard();
  await runLocalCommand("supabase", ["stop", "--no-backup"]);
  await runLocalCommand("docker", ["compose", "-f", "docker/compose.yml", "down", "-v"], {
    ...process.env,
    COMPOSE_PROJECT_NAME: localComposeProjectName(),
  });
  fs.rmSync(path.join(appRoot, ".env.docker"), { force: true });
  await runLocalCommand(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "dev:stack"]);
  ok("Local stack recreated. Run `passcontrol start` to launch the dashboard.");
}

// ── passcontrol update ───────────────────────────────────────────────────────
//
// The decisions live in cli/update.mjs (pure, tested); this is the half that
// runs git, npm and the stack. Order matters and is the whole design: read
// everything, show the plan, ask once, update the CLI, then hand the app phase
// to the NEW CLI so the version doing the work is the one that knows the steps.

function gitIn(root, args, timeout = 60_000, { raw = false } = {}) {
  const out = execFileSync("git", args, { cwd: root, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
  // `raw` for porcelain output, whose leading space is a status column.
  return raw ? out : out.trim();
}

/** The self-host checkout's state, or why it is left alone. Fetches origin/main. */
function analyzeAppForUpdate({ fetchRemote = true } = {}) {
  let source;
  try {
    source = resolveAppRootSource();
  } catch (error) {
    return { status: "refuse", reason: error.message };
  }
  if (!source) return { status: "none" };
  const root = source.path;
  const marker = readMarker();
  const resume = marker && path.resolve(marker.appRoot) === root ? marker : null;
  const refuse = (reason) => ({ status: "refuse", root, reason, resume });

  if (!fs.existsSync(path.join(root, ".git"))) {
    return refuse(`${root} is not a git checkout (a downloaded archive?), so it cannot be fast-forwarded. Update it by hand, or replace it with a fresh \`${cliCommand("setup")}\` clone.`);
  }
  let origin = "";
  try {
    origin = gitIn(root, ["config", "--get", "remote.origin.url"]);
  } catch {
    // No origin: refused just below.
  }
  if (!isPublicRepoUrl(origin, PUBLIC_REPO_URL)) {
    return refuse(`${root} is not a clone of the public PassControl repo (origin: ${origin || "none"}), so it is its owner's to update.`);
  }
  let branch = "";
  try {
    branch = gitIn(root, ["symbolic-ref", "--short", "HEAD"]);
  } catch {
    // Detached HEAD: refused just below.
  }
  if (branch !== "main") return refuse(`${root} is on ${branch || "a detached HEAD"}, not main.`);
  const blockers = dirtyBlockers(gitIn(root, ["status", "--porcelain", "--untracked-files=no"], 60_000, { raw: true }));
  if (blockers.length) {
    return refuse(`${root} has local changes (${blockers.join(", ")}). Commit or discard them, then rerun.`);
  }
  const configPath = path.join(root, "supabase", "config.toml");
  const stack = fs.existsSync(configPath) ? stackFromConfig(fs.readFileSync(configPath, "utf8")) : null;
  if (!stack) return refuse(`the local stack was never set up in ${root}; run \`${cliCommand("setup")}\` first.`);
  const expected = expectedProjectId(path.basename(root), stack.offset);
  if (stack.projectId !== expected) {
    return refuse(
      `supabase/config.toml names the project "${stack.projectId}", but this directory would now run as "${expected}". ` +
        "Was the checkout moved or renamed? Re-running the stack here would start an EMPTY database, so it is left alone. Move it back, then rerun."
    );
  }
  if (fetchRemote) {
    try {
      gitIn(root, ["fetch", "--quiet", "origin", "main"], 120_000);
    } catch (error) {
      return refuse(`could not fetch the public repo (${String(error.message).split("\n")[0]}).`);
    }
  }
  const head = gitIn(root, ["rev-parse", "HEAD"]);
  const target = gitIn(root, ["rev-parse", "origin/main"]);
  const ahead = Number(gitIn(root, ["rev-list", "--count", "origin/main..HEAD"]));
  if (ahead > 0) return refuse(`${root} has ${ahead} commit(s) that are not in the public repo, so it cannot be fast-forwarded.`);
  const behind = Number(gitIn(root, ["rev-list", "--count", "HEAD..origin/main"]));
  const base = { root, offset: stack.offset, head, target, resume, lockfileDirty: gitIn(root, ["status", "--porcelain", "--untracked-files=no", "--", "package-lock.json"]) !== "" };
  if (behind === 0) return { status: "current", ...base };
  const since = migrationBase({
    head,
    resumeFrom: resume?.from,
    isAncestor: (rev) => {
      try {
        gitIn(root, ["merge-base", "--is-ancestor", rev, head]);
        return true;
      } catch {
        return false;
      }
    },
  });
  const migrations = gitIn(root, ["diff", "--name-only", "--diff-filter=A", since, target, "--", "db/migrations"]).split("\n").filter(Boolean);
  return { status: "behind", behind, from: head.slice(0, 7), to: target.slice(0, 7), migrations, ...base };
}

async function applyAppUpdate(app) {
  appRoot = app.root;
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const dashboard = managedDashboardTarget();
  const managed = runningManagedDashboard();
  // A dashboard the CLI did not start (\`npm run dev\` by hand) would have its
  // dependencies and env rewritten underneath it — the same trap as building
  // while dev runs. Refuse rather than break it.
  if (!managed && await portIsListening(dashboard.port)) {
    throw new Error(
      `Port ${dashboard.port} is served by something this CLI did not start (a dashboard run by hand?). Stop it, then rerun \`${cliCommand("update")}\`. Nothing was changed.`
    );
  }
  // The stack's own ports, before anything changes. Another stack on them
  // (a second checkout at the same offset) only showed up when Supabase failed
  // to start, after the fast-forward and \`npm ci\`, as "npm exited with code 1".
  // A running dashboard of THIS install means its own stack holds them, which
  // assertLocalStackPortsAvailable already allows.
  try {
    await assertLocalStackPortsAvailable(app.offset, { rerun: cliCommand(app.resume ? "update --app-only" : "update") });
  } catch (error) {
    throw new Error(
      `${error.message} ${app.resume ? "The earlier update is still unfinished; nothing more was changed." : "Nothing was changed."}`
    );
  }
  const restart = app.resume?.wasRunning ?? Boolean(managed);
  const from = app.resume?.from ?? app.head;
  writeMarker({ appRoot: app.root, from, to: app.target, wasRunning: restart, startedAt: new Date().toISOString() });
  try {
    if (managed) {
      step("Stopping the dashboard…");
      await stopDashboard();
    }
    if (app.status === "behind") {
      // npm's own rewrite of the lockfile (see dirtyBlockers); \`npm ci\` below
      // installs exactly what the new lockfile says.
      if (app.lockfileDirty) gitIn(app.root, ["checkout", "--", "package-lock.json"]);
      // One summary line, not git's per-file list (277 lines for 1.2.0).
      const changed = gitIn(app.root, ["diff", "--shortstat", "HEAD", "origin/main"]);
      step(`Fast-forwarding ${app.from} → ${app.to}${changed ? ` (${changed})` : ""}…`);
      await runCommand("git", ["merge", "--ff-only", "--quiet", "origin/main"], { cwd: app.root });
    }
    step("Installing dependencies (npm ci)…");
    // Errors still print; deprecation warnings, funding and audit chatter do not.
    await runCommand(npm, ["ci", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: app.root });
    step("Applying migrations and refreshing the local stack…");
    await runCommand(npm, ["run", "--silent", "dev:stack"], {
      cwd: app.root,
      env: {
        ...process.env,
        PASSCONTROL_PORT_OFFSET: String(app.offset),
        PASSCONTROL_SKIP_SEED: "1",
        PASSCONTROL_VIA_CLI: "1",
        // dev-stack.sh keeps Supabase's banner (with its local keys) to a log it
        // prints only on failure, and lists only migrations it applies.
        PASSCONTROL_QUIET: "1",
      },
    });
    if (restart) await startDashboard({ dashboardOnly: true });
  } catch (error) {
    throw new Error(
      `The update stopped part way: ${error.message}\n` +
        `Fix the cause, then run \`${cliCommand("update --app-only")}\` to finish (install, migrations${restart ? ", restart" : ""}). ` +
        "The dashboard is stopped until then."
    );
  }
  clearMarker();
  const closing = finishLines({
    target: app.target,
    root: app.root,
    restarted: restart,
    // The commit THIS run moved from. The marker's `from` can predate an
    // earlier, interrupted update; rolling back there skips a release.
    rollbackTo: app.status === "behind" ? app.head : null,
    startCommand: cliCommand("start"),
  });
  for (const [kind, text] of closing) (kind === "ok" ? ok : step)(text);
}

async function updateCommand(opts = {}) {
  const appOnly = Boolean(opts.appOnly);
  if (appOnly && opts.expectVersion && String(opts.expectVersion) !== CLI_VERSION) {
    throw new Error(
      `Expected the updated CLI ${opts.expectVersion}, but this is ${CLI_VERSION}. The CLI update did not land where this command runs from; nothing in the app was changed.`
    );
  }
  const latest = appOnly ? CLI_VERSION : await fetchLatest(REGISTRY_URL, 10_000);
  const install = detectInstall({
    scriptPath: fs.realpathSync(CLI_ENTRY),
    isSourceCheckout: isRepoCheckout(PACKAGE_ROOT) && process.env.PASSCONTROL_FORCE_INSTALLED !== "1",
    version: latest ?? CLI_VERSION,
  });
  const app = analyzeAppForUpdate();
  const plan = planUpdate({ current: CLI_VERSION, latest, install, app });
  if (opts.json) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  for (const line of formatPlan(plan)) console.log(line);
  if (opts.check) return;
  if (plan.nothingToDo) {
    ok("Nothing to update.");
    return;
  }
  if (!opts.yes) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      throw new Error("Refusing to update without a terminal to confirm. Rerun with --yes, or --check to only see the plan.");
    }
    if (!await confirmYes("\nProceed? [Y/n] ")) {
      step("Nothing was changed.");
      return;
    }
  }
  const appWork = plan.app.status === "behind" || Boolean(plan.app.resume);
  if (plan.cli.needed && plan.cli.command) {
    step(`Updating the CLI: ${plan.cli.command.join(" ")}`);
    try {
      await runCommand(plan.cli.command[0], plan.cli.command.slice(1), { cwd: os.homedir() });
    } catch (error) {
      throw new Error(
        `The CLI update failed (${error.message}). If npm reported EACCES, run it yourself with the permissions your install needs:\n  ${plan.cli.manual}\nNothing else was changed.`
      );
    }
    ok(`CLI updated to ${plan.cli.to}.`);
    if (!appWork) return;
    // Hand the app phase to the NEW CLI and do nothing else here: any lazy import
    // after npm replaced these files would load the new code into the old process.
    const child = spawn(process.execPath, [CLI_ENTRY, "update", "--app-only", "--yes", "--expect-version", String(plan.cli.to)], { stdio: "inherit" });
    process.exitCode = await new Promise((resolve) => child.once("exit", (code) => resolve(code ?? 1)));
    return;
  }
  if (plan.cli.needed) step(`Update the CLI yourself: ${plan.cli.manual}`);
  if (appWork) await applyAppUpdate(plan.app);
}

async function setupLocal(opts = {}) {
  const offset = opts.portOffset === undefined ? 0 : Number(opts.portOffset);
  if (!Number.isInteger(offset) || offset < 0 || offset > 10000) {
    throw new Error("--port-offset must be an integer from 0 to 10000.");
  }
  // The dashboard moves with the offset, like Supabase and Redis: a second
  // install on :3000 would collide with the first one's dashboard. Saved as the
  // gateway by the activation below, so `start`, `stop` and `status` follow it.
  const dashboard = parseLocalDashboard(
    dashboardOriginForOffset(offset),
    offset ? "the offset local dashboard" : "the canonical local dashboard"
  );
  const activation = await prepareLocalActivation(dashboard, opts);
  await runLocalPrerequisiteChecks({ offset, enforce: true });
  await ensureAppRoot({ clone: true, appDir: opts.appDir, yes: opts.yes });
  step("Preparing the local Supabase, Redis, migrations, and dev user…");
  await runLocalCommand(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "dev:stack"], {
    ...process.env,
    PASSCONTROL_PORT_OFFSET: String(offset),
    // Supabase's site URL and the receipt issuer are written from PORT.
    PORT: String(dashboard.port),
    PASSCONTROL_VIA_CLI: "1",
  });
  // dev:stack has just brought Supabase and Redis up (and would have exited
  // non-zero if it hadn't), so skip start's own service pass rather than print
  // two "already running" lines under a banner that just said the stack is up.
  await startDashboard({ ...opts, dashboardOnly: true, dashboardTarget: dashboard });
  await commitLocalActivation(activation);
  if (!opts.noOpen) openUrl(dashboard.url);
  console.log(`\n${formatLabel("Local dashboard", dashboard.url, 19)}`);
  console.log(formatLabel("Login", "the account you created during setup", 19));
  step("Add a non-critical provider key, issue a passport, then run `passcontrol doctor --deep`.");
}

async function initCommand(opts) {
  if (!process.stdin.isTTY) {
    throw new Error("`passcontrol init` needs an interactive terminal. Or copy .passcontrol.example to .passcontrol and edit it.");
  }

  const target = opts.global ? globalConfigPath() : path.join(process.cwd(), CONFIG_FILE);
  let rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (fs.existsSync(target)) {
      const overwrite = await rl.question(`${target} already exists. Overwrite? [y/N]: `);
      if (!/^y(es)?$/i.test(overwrite.trim())) {
        ok("left existing config unchanged");
        return;
      }
    }

    console.log(heading("PassControl init"));
    if (opts.global) {
      console.log("Saving a global profile. Only do this on a machine you trust.\n");
    } else {
      console.log("Saving a project-local .passcontrol file.\n");
    }

    const ask = async (label, fallback = "") => {
      const suffix = fallback ? ` [${fallback}]` : "";
      const answer = await rl.question(`${label}${suffix}: `);
      return answer.trim() || fallback;
    };

    const provider = await ask("Provider", config.provider || "anthropic");
    assertProvider(provider);
    const modelFallback = provider === config.provider ? config.model : defaultModelForProvider(provider);
    const gatewayInput = await ask("Gateway URL", config.gateway);
    const passportIdInput = await ask("Passport ID", config.passportId);
    // Never use a passport secret as ask()'s fallback: fallbacks are rendered
    // inside square brackets, which would print a Keychain-retrieved key. A
    // blank answer preserves the current key silently. For Tier 1 that means
    // preserving only the non-secret marker; the key stays in the OS store.
    if (passportIdInput) requirePqPassportId(passportIdInput);
    rl.close();
    const passportSecretInput = await readHiddenLine(
      "Passport Secret (input hidden; leave blank to keep current): ",
      { cancelled: "Init cancelled." },
    );
    rl = createInterface({ input: process.stdin, output: process.stdout });
    const preserveOsStorage =
      !passportSecretInput && config.passportStorageMarker === PASSPORT_KEY_STORAGE_OS;
    if (!passportSecretInput && config.passportKeyStrict && passportIdInput && !preserveOsStorage) {
      throw new Error("Strict mode requires OS credential storage; the existing file was left untouched. Run passcontrol key migrate --to os first.");
    }
    if (passportIdInput || passportSecretInput) {
      validatePassportRoot(passportIdInput, passportSecretInput || config.passportSecret);
    }
    const values = {
      PASSCONTROL_GATEWAY: gatewayInput,
      PASSPORT_ID: passportIdInput,
      PASSPORT_SECRET: preserveOsStorage
        ? ""
        : passportSecretInput || config.passportSecret,
      PASSPORT_KEY_STORAGE: preserveOsStorage ? PASSPORT_KEY_STORAGE_OS : "",
      PASSCONTROL_API_KEY: await ask("Control API key (optional, input is visible)", config.apiKey),
      PROVIDER: provider,
      MODEL: await ask("Model", modelFallback),
    };

    if (passportSecretInput) {
      saveNewPassportKey({ passportId: passportIdInput, secret: passportSecretInput, warn,
        commitConfig: (key) => writeConfigFile(target, { ...values, ...key }),
      });
    } else {
      writeConfigFile(target, values);
    }
    ok(`saved ${target}`);
  } finally {
    rl.close();
  }
}

function requestFor(provider, model, prompt) {
  if (provider === "anthropic") {
    return {
      path: "v1/messages",
      body: { model, max_tokens: 128, stream: true, messages: [{ role: "user", content: prompt }] },
    };
  }
  if (OPENAI_SHAPE_PROVIDERS.has(provider)) {
    return {
      path: "chat/completions",
      body: { model, stream: true, messages: [{ role: "user", content: prompt }] },
    };
  }
  throw new Error(`Provider ${provider} is not supported by the CLI call command yet.`);
}

function extractDelta(json) {
  return json?.delta?.text ?? json?.choices?.[0]?.delta?.content ?? "";
}

async function streamResponse(res) {
  if (!res.body) {
    console.log(await res.text());
    return;
  }

  process.stdout.write("\nresponse: ");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const m = line.match(/^data:\s*(.*)$/);
      if (!m || m[1] === "[DONE]") continue;
      try {
        process.stdout.write(extractDelta(JSON.parse(m[1])));
      } catch {
        // Keep-alives and provider-specific comments can safely be ignored.
      }
    }
  }
  console.log("");
}

async function callCommand(rest, opts) {
  const provider = String(opts.provider || config.provider);
  assertProvider(provider);
  const model = activeModel(provider, opts);
  const prompt = rest.join(" ") || process.env.PROMPT || "Say hello in exactly 3 words.";
  // Validate the destination before loading credentials or printing it.
  const origin = requirePassportGateway(config);
  if (config.passportId) requirePqPassportId(config.passportId);
  const visas = createVisaClient({ gateway: origin, ...requirePassport(config) });
  step(`${provider}/${model} via ${origin}`);
  step(`prompt: ${prompt}\n`);

  const { path: proxyPath, body } = requestFor(provider, model, prompt);
  const url = `${origin}/api/v1/${provider}/${proxyPath}`;
  const res = await visas.fetchWithVisa((visa) => fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${visa}`,
      "x-passcontrol-proof": visas.createProof(visa, "POST", url),
    },
    body: JSON.stringify(body),
  }));
  if (!res.ok) throw new Error(formatProxyError(res.status, await res.text()));
  await streamResponse(res);
  ok("done - check the dashboard audit log + spend for this call.");
}

/** What api() needs to know about the command running (review C-01). */
const writeContext = { command: "a command", storedKeyChecked: false };

async function api(method, pathPart, body, { timeoutMs } = {}) {
  // Destination first, key second — same order and same reason as the SDK's
  // ControlClient. `config.gateway` is whatever PASSCONTROL_GATEWAY said, and
  // this is the one place a long-lived fleet-wide `pc_` key goes on the wire, so
  // the URL is built from the validated origin rather than from that string.
  const origin = requireControlGateway(config);
  const storedKey = requireControlApiKey(config);
  // Review C-01: the stored key is read-only since login lowers it. A change asks for a
  // one-command key approved in the browser (cli/write-approval.mjs), and keeps using
  // it for the rest of this command.
  const held = heldWriteKey(origin);
  // A key saved by an older login still has write scope: lowered before its first use
  // (owner 2026-11-15). Only a key that came from a config file, never one from the shell.
  if (!held && !writeContext.storedKeyChecked && configInjectedKeys.has("PASSCONTROL_API_KEY")) {
    writeContext.storedKeyChecked = true;
    const lowered = await lowerStoredKeyOnce({ origin, key: storedKey, stateFile: loweredKeysFile(globalConfigPath()) });
    if (lowered.lowered) {
      warn("This machine's saved control key could change things, so it is read-only now (an agent can read that file).");
      step("A command that changes something asks you to approve it in the browser.");
    }
  }
  const apiKey = held ?? storedKey;
  // Unbounded by default, deliberately: a fleet mutation must not be abandoned
  // halfway because a caller guessed a duration. `timeoutMs` is opt-in, for the
  // one kind of caller that is a REPORT — where a gateway that never answers is
  // itself the finding, and hanging turns a diagnostic into a hang.
  const controller = timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(`${origin}/api/control/v1${pathPart}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "idempotency-key": crypto.randomUUID() } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { error: { message: text || "non-JSON response" } };
  }
  if (!res.ok && res.status === 403 && json.error?.code === "insufficient_scope" && !held) {
    await obtainWriteKey(origin, { command: writeContext.command, openUrl });
    return api(method, pathPart, body, { timeoutMs });
  }
  if (!res.ok) {
    const e = json.error ?? {};
    const error = new Error(`${res.status} ${e.code ?? ""} ${e.message ?? ""} (req ${e.request_id ?? "?"})`);
    error.code = e.code;
    throw error;
  }
  return Object.prototype.hasOwnProperty.call(json, "data") ? json.data : json;
}

function controlPath(pathPart, params = {}) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") qs.set(key, String(value));
  }
  const suffix = qs.toString();
  return suffix ? `${pathPart}?${suffix}` : pathPart;
}

function usd(microcents) {
  return `$${(Number(microcents ?? 0) / 100_000_000).toFixed(6)}`;
}

function safeLimit(raw, fallback = 20) {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(100, Math.floor(n)));
}

async function agentCommand(rest, opts) {
  const [sub, ...args] = rest;
  switch (sub) {
    case "list": {
      const agents = await api("GET", "/agents");
      const rows = agents.map((a) => ({
          id: a.id,
          name: a.name,
          status: a.status,
          tokens: a.spent_tokens,
          usd: a.spent_microcents === undefined ? undefined : usd(a.spent_microcents),
        }));
      if (opts.json) console.log(JSON.stringify(rows, null, 2));
      else console.table(rows);
      break;
    }
    case "create": {
      const name = args[0];
      if (!name) throw new Error("Usage: passcontrol agent create <name>");
      const provider = String(opts.provider || config.provider);
      assertProvider(provider);
      const scopeModel = String(opts.scope || defaultAllowedModelForProvider(provider));
      const account = await api("GET", "/account");
      const { passportId, passportSecret } = generatePassport();
      const created = await api("POST", "/agents", {
        name,
        passportPubkey: passportId,
        passportProof: signPassportProof(account.user_id, passportId, passportSecret, requireControlGateway(config)),
        scopes: [{ provider, models: [scopeModel] }],
      });
      ok(`created agent ${created.id} (${created.name})`);

      // --write puts the passport somewhere durable INSTEAD of on the terminal.
      // Ordering matters: the file is written before anything is printed, so a
      // failure to write can still fall through to printing. The reverse — print
      // suppressed, write failed — loses the key permanently.
      if (opts.write) {
        const target = opts.project ? path.join(process.cwd(), CONFIG_FILE) : globalConfigPath();
        // Refuse rather than prompt. This command is run non-interactively (CI,
        // provisioning scripts) at least as often as by hand, and PassControl has
        // no copy of whatever is already in that file — an overwrite is not
        // undoable by us or by anyone.
        const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
        if (configHoldsPassport(existing) && !opts.force) {
          throw new Error(
            `${target} already holds a passport secret, and PassControl has no copy of it.\n` +
              "  Re-run with --force to replace it, or without --write to print the new one instead."
          );
        }
        saveNewPassportKey({ passportId, secret: passportSecret, warn,
          commitConfig: (key) => mergeConfigFile(target, key),
        });
        ok(`wrote the passport to ${target} — it was not printed`);
        break;
      }

      step("Store these - the secret is shown once and is the agent's passport:");
      console.log(`  PASSPORT_ID=${passportId}`);
      console.log(`  PASSPORT_SECRET=pc_slh1_${passportSecret}`);
      // The paste is the fallback, not the lesson. Copying a private key between
      // a browser, a clipboard and a file is how a passport secret once ended up
      // in a Hermes `api_key` field — and for a second machine it is not even
      // necessary: `login` there mints its own passport and copies nothing.
      step("Running this agent on ANOTHER machine? Run `passcontrol login` there instead —");
      step("it creates its own passport locally and no secret is ever copied.");
      step("Otherwise store the secret like a password, or re-run with --write to save it here.");
      break;
    }
    case "suspend":
      if (!args[0]) throw new Error("Usage: passcontrol agent suspend <id>");
      console.log(await api("POST", `/agents/${encodeURIComponent(args[0])}/suspend`));
      break;
    case "resume":
      if (!args[0]) throw new Error("Usage: passcontrol agent resume <id>");
      console.log(await api("POST", `/agents/${encodeURIComponent(args[0])}/resume`));
      break;
    case "revoke":
      if (!args[0]) throw new Error("Usage: passcontrol agent revoke <id>");
      console.log(await api("DELETE", `/agents/${encodeURIComponent(args[0])}`));
      break;
    // Retire this agent's key and install a new one, keeping the agent — its id,
    // budgets, audit history and receipts all stay put.
    //
    // The keypair is generated HERE, on the operator's machine, and only the
    // PUBLIC half is sent. That is the product: the gateway has never held a
    // passport private key and this command must not be the first thing to
    // change that.
    case "rotate": {
      if (!args[0]) {
        throw new Error("Usage: passcontrol agent rotate <id> [--grace <seconds>]");
      }
      const grace = opts.grace === undefined ? undefined : Number(opts.grace);
      if (grace !== undefined && (!Number.isFinite(grace) || grace < 0)) {
        throw new Error("--grace must be a non-negative number of seconds.");
      }
      const account = await api("GET", "/account");
      const { passportId, passportSecret } = generatePassport();
      const result = await api("POST", `/agents/${encodeURIComponent(args[0])}/rotate`, {
        passportPubkey: passportId,
        passportProof: signPassportProof(account.user_id, passportId, passportSecret, requireControlGateway(config)),
        ...(grace === undefined ? {} : { graceSeconds: grace }),
      });

      ok(`rotated agent ${args[0]}`);
      // Printed BEFORE the deadline, and never written to a file. A rotation
      // that silently overwrote .passcontrol would destroy the only copy of the
      // key that is still working — mid-window, which is the outage the window
      // exists to prevent. The operator moves it deliberately.
      step("Store these - the secret is shown once and is the agent's new passport:");
      console.log(`  PASSPORT_ID=${passportId}`);
      console.log(`  PASSPORT_SECRET=pc_slh1_${passportSecret}`);
      const until = result?.previous_valid_until;
      step(
        until
          ? `The old passport's grace period ends at ${until}. Deploy the new passport before then.`
          : "The old key stops working immediately."
      );
      // No --write here, deliberately: see the note above the reveal. What this
      // CAN say is that a machine you control does not need the rotation at all.
      step("Rotating only to set up a new machine? `passcontrol login` there creates its own");
      step("passport instead, and leaves this one working everywhere it already runs.");
      break;
    }
    // An agent's signed delegations to its workers (Bet D). A delegation is made
    // offline, so the gateway knows a link only once a worker has exchanged it; the
    // listing says so, and --all is the tool that reaches the ones never seen.
    case "delegations": {
      if (!args[0]) throw new Error("Usage: passcontrol agent delegations <agent-id> [--json]");
      const rows = await api("GET", `/agents/${encodeURIComponent(args[0])}/delegations`);
      if (opts.json) {
        console.log(JSON.stringify(rows, null, 2));
        break;
      }
      step("Only delegations a worker has used appear here. A delegation is signed offline, so the");
      step("gateway learns of it at its first exchange; `revoke-delegation --all` also reaches unseen ones.");
      if (!Array.isArray(rows) || rows.length === 0) {
        step("No worker has used a delegation from this agent yet.");
        break;
      }
      // Server text reaches a terminal: keep it to printable ASCII.
      const printable = (v) => String(v ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 64);
      const now = Date.now();
      console.table(
        rows.map((d) => ({
          jti: printable(d.jti),
          depth: d.depth,
          status: d.revoked ? "revoked" : Date.parse(d.expires_at) <= now ? "expired" : "active",
          worker: `${printable(d.worker_key).slice(0, 12)}…`,
          cap: usd(d.cap_microcents),
          models: Array.isArray(d.scope)
            ? d.scope.map((s) => `${printable(s?.provider)}:${(Array.isArray(s?.models) ? s.models : []).map(printable).join("|")}`).join(", ")
            : "",
          expires: printable(d.expires_at).slice(0, 19),
          "first used": printable(d.first_exchanged_at).slice(0, 19),
        }))
      );
      break;
    }
    case "revoke-delegation": {
      const usage = "Usage: passcontrol agent revoke-delegation <agent-id> <jti>|--all";
      const [agentId, jti] = args;
      const all = opts.all === true;
      if (!agentId || all === Boolean(jti)) throw new Error(usage);
      const result = await api(
        "POST",
        `/agents/${encodeURIComponent(agentId)}/delegations/revoke`,
        all ? { all: true } : { jti }
      );
      ok(
        all
          ? `revoked every delegation agent ${agentId} issued before now, seen or not`
          : `revoked delegation ${jti} and every delegation under it`
      );
      step("This is permanent. To let a worker go on, the agent delegates to it again.");
      if (result?.immediate === false) {
        step("Recorded, but the gateway's fast copy could not be written: a worker holding a current");
        step("visa can keep calling until that visa expires (5 minutes by default).");
      }
      break;
    }
    default:
      throw new Error(
        "Usage: passcontrol agent list|create <name>|suspend <id>|resume <id>|revoke <id>|rotate <id> [--grace <seconds>]|delegations <id>|revoke-delegation <id> <jti>|--all"
      );
  }
}

async function spendCommand(opts = {}) {
  const data = await api("GET", "/spend");
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  console.log(`fleet: ${data.fleet.spent_tokens} tokens · ${usd(data.fleet.spent_microcents)}`);
  console.table(
    data.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      tokens: agent.spent_tokens,
      usd: usd(agent.spent_microcents),
    }))
  );
}

async function auditCommand(opts) {
  const events = await api("GET", controlPath("/audit", { limit: safeLimit(opts.limit) }));
  if (opts.json) {
    console.log(JSON.stringify(events, null, 2));
    return;
  }
  console.table(
    events.map((event) => ({
      at: event.created_at,
      action: event.action,
      target: event.target_id,
      request: event.request_id,
    }))
  );
}

async function logsCommand(opts) {
  const rows = await api(
    "GET",
    controlPath("/logs", {
      limit: safeLimit(opts.limit),
      agent_id: opts.agentId,
      class: opts.class,
      status: opts.status,
    })
  );
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  console.table(
    rows.map((row) => {
      const input = typeof row.input_tokens === "number" && Number.isFinite(row.input_tokens)
        ? row.input_tokens
        : null;
      const output = typeof row.output_tokens === "number" && Number.isFinite(row.output_tokens)
        ? row.output_tokens
        : null;
      return {
        at: row.created_at,
        agent: row.agent_id,
        provider: row.provider,
        model: row.model,
        status: row.status,
        in: input ?? "-",
        out: output ?? "-",
        total: input === null && output === null ? "-" : (input ?? 0) + (output ?? 0),
        usd: usd(row.cost_microcents),
      };
    })
  );
}

async function killCommand(rest) {
  const mode = rest[0];
  if (mode !== "on" && mode !== "off") throw new Error("Usage: passcontrol kill on|off");
  const data = await api("PUT", "/kill-switch", { armed: mode === "on" });
  ok(`kill switch ${data.armed ? "armed" : "disarmed"} (${data.affected ?? 0} affected)`);
}

async function sidecarCommand(rest, opts) {
  if (rest[0] === "status") {
    step("The sidecar runs as a foreground process.");
    step("If it is running, your agent should point at http://127.0.0.1:8788/api/v1/anthropic or /api/v1/openai.");
    return;
  }

  // Validate before the passport is read and before the listener binds: the
  // sidecar mints on demand for the lifetime of the process, so a bad
  // destination has to be refused at start, not at the first proxied request.
  const gateway = requirePassportGateway(config);
  if (opts.profiles) {
    // Several identities, one process: one listener per profile, each with its own
    // passport, visa and journal (candidate 4). One terminal, one Ctrl-C.
    const names = String(opts.profiles).split(",").map((n) => n.trim()).filter(Boolean);
    for (const name of names) {
      const values = readProfile(name);
      if (!values?.PASSPORT_ID) {
        throw new Error(`Profile ${name} has no passport. Create it with ${cliCommand(`configure ${name} --dedicated --write`)}.`);
      }
      const resolved = resolveConfiguredPassportKey(values);
      if (!resolved.secret) throw new Error(`Profile ${name}: ${resolved.storage.message}`);
      if (resolved.storage.fallback) console.warn(`Key storage fallback: ${resolved.storage.message}.`);
      step(`Profile ${name}:`);
      startSidecar({
        gateway,
        passportId: values.PASSPORT_ID,
        passportSecret: resolved.secret,
        keyStorage: keyStorageDeclaration(resolved.storage),
        port: sidecarPort({ port: values.SIDECAR_PORT }),
        host: String(opts.host ?? process.env.SIDECAR_HOST ?? "127.0.0.1"),
        allowNonLoopback: Boolean(opts.allowNonLoopback),
        allowConnectHosts: [],
        refreshSkewSeconds: Number(opts.refreshSkewSeconds ?? process.env.REFRESH_SKEW_SECONDS ?? 30),
        noJournal: opts.journal === false || Boolean(opts.noJournal),
        reportCalls: !(opts.reportCalls === false || Boolean(opts.noReportCalls)),
      });
    }
    return;
  }
  const { passportId, passportSecret, keyStorage } = requirePassport(config);
  startSidecar({
    gateway,
    passportId,
    passportSecret,
    keyStorage,
    port: sidecarPort(opts),
    ollamaPort: opts.ollamaPort != null ? ollamaPort(opts) : null,
    host: String(opts.host ?? process.env.SIDECAR_HOST ?? "127.0.0.1"),
    // Named on the command line, never inferred. A sidecar reachable off-host
    // mints visas for whoever connects, so widening the bind is a decision the
    // operator states rather than one a config value makes quietly.
    allowNonLoopback: Boolean(opts.allowNonLoopback),
    // Hosts the agent may CONNECT-tunnel to, beyond the gateway itself. Provider
    // hosts are never eligible — see cli/proxy-policy.mjs.
    //
    // `operatorEnv`, not `process.env`, for the same reason `allowNonLoopback`
    // above takes no environment fallback at all: this is an egress control. A
    // `.passcontrol` that travels with a cloned repository was able to add tunnel
    // destinations to a sidecar started with no flags, and say nothing about it.
    allowConnectHosts: String(opts.allowConnect ?? operatorEnv("SIDECAR_ALLOW_CONNECT") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
    refreshSkewSeconds: Number(opts.refreshSkewSeconds ?? process.env.REFRESH_SKEW_SECONDS ?? 30),
    // The receipt-id journal (cli/journal.mjs) is on unless the flag says off.
    // A flag only, like --allow-non-loopback: whether this machine keeps a record
    // is the operator's to state, not a config file's.
    noJournal: opts.journal === false || Boolean(opts.noJournal),
    // Subscription mode: the calls Claude Code reports go to the agent's page. On
    // unless the flag says off, like the journal.
    reportCalls: !(opts.reportCalls === false || Boolean(opts.noReportCalls)),
  });

  if (opts.for) {
    console.log("");
    printAgentPreset(String(opts.for), opts);
  }
}

async function mcpCommand(opts) {
  const gateway = requirePassportGateway(config);
  const { passportId, passportSecret, keyStorage } = requirePassport(config);
  const { startMcpServer } = await import("../cli/mcp/server.mjs");
  await startMcpServer({ gateway, passportId, passportSecret, keyStorage, rootThumbprint: opts.rootThumbprint });
}

function sidecarPort(opts = {}) {
  const port = Number(opts.port ?? process.env.SIDECAR_PORT ?? 8788);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("--port must be an integer from 1 to 65535.");
  }
  return port;
}

/**
 * The agent's budget as one line, read through the running sidecar (cli/statusline.mjs).
 * Never throws: whatever happens, Claude Code gets one line and a clean exit.
 */
async function statuslineCommand(opts) {
  try {
    const port = sidecarPort(opts);
    // `--panel`: the several-line view `/passcontrol` shows in Claude Code (F3).
    // Without --port, the sidecar Claude Code's own ANTHROPIC_BASE_URL names.
    if (opts.panel) {
      const route = opts.port === undefined ? sidecarFromBaseUrl(process.env.ANTHROPIC_BASE_URL) : null;
      if (route?.remote) return notInPathText(route.remote);
      // Subscription mode (cli/subscription-gate.mjs): no ANTHROPIC_BASE_URL, since
      // the calls go to Anthropic directly; `configure claude-code --subscription`
      // names the sidecar the hooks and telemetry use instead.
      const reported = !route && opts.port === undefined ? sidecarFromBaseUrl(process.env.PASSCONTROL_SIDECAR_URL) : null;
      const panelPort = route?.port ?? reported?.port ?? port;
      return await statusPanelText({
        port: panelPort,
        sidecarKey: sidecarKeyForPort(panelPort),
        gateway: config.gateway,
        session: typeof opts.session === "string" ? opts.session : null,
        subscription: Boolean(reported?.port),
      });
    }
    const cacheFile = path.join(path.dirname(globalConfigPath()), `statusline-${port}.json`);
    // On a Pro/Max login Claude Code adds the usage window to its input (cli/usage-window.mjs).
    const input = await readStatusInput();
    const statusKey = sidecarKeyForPort(port);
    return await statuslineWithWindow({ input, port, sidecarKey: statusKey, budgetLine: () => statuslineText({ port, cacheFile, sidecarKey: statusKey }) });
  } catch (error) {
    return `PassControl · ${error instanceof Error && /--port/.test(error.message) ? "bad --port" : "unavailable"}`;
  }
}

/** The command Claude Code's settings run: the installed binary, or this checkout's. */
function statusLineSettingsCommand(port) {
  const args = `statusline --port ${port}`;
  if (process.env.npm_lifecycle_event !== "cli") return `passcontrol ${args}`;
  return `node ${JSON.stringify(CLI_ENTRY)} ${args}`;
}

/** Shown where the sidecar's key would be when this machine has no passport yet. */
const NO_SIDECAR_KEY = "run-passcontrol-login-first";

/**
 * The key the sidecar on `port` asks its callers for (review C-03, cli/sidecar-token.mjs):
 * derived from the passport that sidecar runs with. A dedicated tool profile that serves
 * this port has its own passport (cli/profiles.mjs); otherwise it is this config's.
 */
function sidecarKeyForPort(port) {
  for (const profile of listProfiles()) {
    if (!profile.port || Number(profile.port) !== Number(port)) continue;
    const values = readProfile(profile.name);
    if (!values?.PASSPORT_ID) continue;
    const resolved = resolveConfiguredPassportKey(values);
    if (!resolved.secret) throw new Error(resolved.storage.message);
    if (resolved.storage.fallback) console.warn(`Key storage fallback: ${resolved.storage.message}.`);
    return sidecarKey(resolved.secret);
  }
  if (config.passportKeyStrict && !config.passportSecret && config.passportId) {
    throw new Error(config.passportStorage.message);
  }
  return sidecarKey(config.passportSecret);
}

/** A preview prints the key's first characters only: it lands in terminals and logs. */
function maskSidecarKey(text, key) {
  return isSidecarKey(key) ? String(text).split(key).join(`${key.slice(0, 8)}…`) : String(text);
}

function sidecarApiKey(port) {
  const key = sidecarKeyForPort(port);
  if (key) return key;
  warn("No passport on this machine yet, so there is no sidecar key to print. Run `passcontrol login`, then this again.");
  return NO_SIDECAR_KEY;
}

function sidecarBaseUrl(opts = {}) {
  const provider = String(opts.provider || config.provider);
  assertProvider(provider);
  const host = String(opts.host ?? process.env.SIDECAR_HOST ?? "127.0.0.1");
  const port = sidecarPort(opts);
  return {
    provider,
    model: activeModel(provider, opts),
    // Review C-03: the sidecar's own key, not a placeholder. It opens the sidecar on
    // this machine and nothing else; the sidecar strips it before forwarding.
    get apiKey() {
      return sidecarApiKey(port);
    },
    baseUrl: `http://${host}:${port}/api/v1/${provider}`,
    port,
  };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function printExports(values) {
  for (const [key, value] of values) {
    console.log(`export ${key}=${shellQuote(value)}`);
  }
}

function requireGlobalMcpPassport() {
  assertConfigLoaded();
  const globalSource = config.sources.find((source) => source.type === "global");
  const passportId = String(globalSource?.values?.PASSPORT_ID ?? "").trim();
  const resolved = resolveConfiguredPassportKey(globalSource?.values);
  if (passportId && !resolved.secret) throw new Error(resolved.storage.message);
  if (!passportId) {
    throw new Error(
      "MCP client setup requires a passport in the global PassControl config. Run `passcontrol init --global` first."
    );
  }
}

function passControlMcpEntry() {
  return mcpServerEntry({ cliPath: CLI_ENTRY });
}

function printMcpPreset(integration, opts = {}) {
  // Claude Code's lines only point it at the sidecar, which holds the passport (as in
  // configureMcpClient); the MCP clients below launch `passcontrol mcp`, which needs it.
  if (integration !== "claude-code") requireGlobalMcpPassport();
  if (integration === "claude-code") {
    const { baseUrl, apiKey } = sidecarBaseUrl({ ...opts, provider: "anthropic" });
    console.log("# Route Claude Code's model calls through the sidecar (start it first):");
    printExports(Object.entries(claudeCodeEnv(baseUrl, apiKey)));
    console.log("# Optional: also add PassControl's chat tool to Claude Code:");
    console.log(`# ${CLAUDE_CODE_ADD_COMMAND}`);
    return;
  }

  const label = integration === "cursor" ? "Cursor" : "Claude Desktop";
  console.log(`# ${label} mcpServers config:`);
  console.log(JSON.stringify(mcpServersDocument(passControlMcpEntry()), null, 2));
}

/** The Ollama listener's port: `--ollama-port N`, or 11435 when the flag has no number. */
const DEFAULT_OLLAMA_PORT = 11435;
function ollamaPort(opts = {}) {
  const raw = opts.ollamaPort;
  if (raw == null || raw === true) return DEFAULT_OLLAMA_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`--ollama-port must be a port number (1-65535), not "${raw}".`);
  }
  return port;
}

function printOllamaPreset(opts = {}) {
  const port = ollamaPort(opts);
  const host = String(opts.host ?? process.env.SIDECAR_HOST ?? "127.0.0.1");
  console.log("# Apps that only take OLLAMA_HOST: point them at PassControl's Ollama listener.");
  printExports([["OLLAMA_HOST", `${host}:${port}`]]);
  console.log(`# Start it with: ${cliCommand(`sidecar --ollama-port${port === DEFAULT_OLLAMA_PORT ? "" : ` ${port}`}`)}`);
  console.log("# Calls go to the workspace's `local` model server (Settings → Models on this machine).");
  console.log("# Local models have no price: give the agent a token budget, not a dollar limit.");
}

function printAgentPreset(name = "generic", opts = {}) {
  const preset = name.toLowerCase();
  if (isMcpIntegration(preset)) {
    printMcpPreset(preset, opts);
    return;
  }
  if (preset === "ollama") {
    printOllamaPreset(opts);
    return;
  }
  if (preset === "codex") {
    printCodexPreset(opts);
    return;
  }

  if (isServicePreset(preset)) {
    printServicePreset(preset, opts);
    return;
  }

  const { provider, model, apiKey, baseUrl, port } = sidecarBaseUrl(opts);
  const modelWithProvider = `${provider}/${model}`;
  const sidecarStart = opts.port != null || process.env.SIDECAR_PORT != null
    ? cliCommand(`sidecar --port ${port}`)
    : cliCommand("sidecar");

  console.log(`# Start the bridge first: ${sidecarStart}`);

  // Desktop / GUI clients: there is nothing to export, you type these into a
  // settings form. The API-key field takes the sidecar's own key (review C-03),
  // where your real provider key used to go. It opens the sidecar, nothing else.
  if (isGuiPreset(preset)) {
    console.log(`# ${GUI_PRESET_LABELS[preset]} settings:`);
    console.log(`Base URL: ${baseUrl}`);
    console.log(`API key:  ${apiKey}`);
    console.log(`Model:    ${modelWithProvider}`);
    return;
  }

  switch (preset) {
    case "hermes":
      console.log("# Hermes Agent custom provider (verified against Hermes 0.18.2):");
      console.log("# Merge this model block into ~/.hermes/config.yaml:");
      console.log("model:");
      console.log(`  default: ${JSON.stringify(model)}`);
      console.log("  provider: custom");
      console.log(`  base_url: ${JSON.stringify(`${baseUrl}/v1`)}`);
      console.log(`  api_key: ${JSON.stringify(apiKey)}`);
      console.log("# That key only opens the sidecar on this machine; it is not a provider key. Keep `passcontrol sidecar` running.");
      break;
    case "openhands":
      console.log("# OpenHands / LiteLLM-compatible starting point:");
      printExports([
        ["LLM_BASE_URL", baseUrl],
        ["LLM_API_KEY", apiKey],
        ["LLM_MODEL", modelWithProvider],
      ]);
      break;
    case "litellm":
      console.log("# LiteLLM-compatible starting point:");
      printExports([
        ["LITELLM_BASE_URL", baseUrl],
        ["LITELLM_API_KEY", apiKey],
        ["LITELLM_MODEL", modelWithProvider],
      ]);
      break;
    case "aider":
      console.log("# Aider OpenAI-compatible starting point:");
      printExports([
        ["OPENAI_API_BASE", baseUrl],
        ["OPENAI_API_KEY", apiKey],
        ["AIDER_MODEL", modelWithProvider],
      ]);
      break;
    case "generic":
      console.log("# Generic sidecar settings:");
      printExports([
        ["PASSCONTROL_SIDECAR_BASE_URL", baseUrl],
        ["PASSCONTROL_SIDECAR_API_KEY", apiKey],
        ["PASSCONTROL_MODEL", modelWithProvider],
      ]);
      break;
    default:
      throw new Error(`Usage: passcontrol env <${integrationChoices()}>`);
  }
}

// A service preset has no provider and no model: the client is pointed at the
// governed service route and sends no service token at all — the gateway
// injects the workspace's, and only for calls the agent's rules admit. It does
// send the sidecar's own key (review C-03), which opens the sidecar and nothing else.
function printServicePreset(service, opts = {}) {
  const host = String(opts.host ?? process.env.SIDECAR_HOST ?? "127.0.0.1");
  const port = sidecarPort(opts);
  const sidecarStart = opts.port != null || process.env.SIDECAR_PORT != null
    ? cliCommand(`sidecar --port ${port}`)
    : cliCommand("sidecar");
  console.log(`# Start the bridge first: ${sidecarStart}`);
  const entry = Object.hasOwn(SERVICE_ENV, service) ? SERVICE_ENV[service] : null;
  if (!entry) throw new Error(`Usage: passcontrol env <${integrationChoices()}>`);
  for (const line of entry.about) console.log(line);
  printExports([
    [entry.envVar, `http://${host}:${port}/api/v1/svc/${service}`],
    ["PASSCONTROL_SIDECAR_KEY", sidecarApiKey(port)],
  ]);
  console.log(entry.usage);
}

function aiderConfig(opts = {}) {
  const { provider, model, baseUrl, apiKey } = sidecarBaseUrl(opts);
  return [
    "# Generated by PassControl. This file contains no provider API key.",
    "# The pcs_ key is a local sidecar key, not a provider API key.",
    "# Start `passcontrol sidecar` before running Aider.",
    `model: ${provider}/${model}`,
    `openai-api-base: ${baseUrl}`,
    `openai-api-key: ${apiKey}`,
    "",
  ].join("\n");
}

/**
 * Claude Code's own model calls, through the sidecar (cli/claude-code.mjs). The
 * project's settings by default; `--global` for every session; `--remove` takes
 * PassControl's env keys and tool hook back out. The MCP chat tool stays a separate command
 * Claude Code owns.
 */
function configureClaudeCode(opts = {}) {
  if (opts.subscription) return configureClaudeCodeSubscription(opts);
  const scope = opts.global ? "user" : "project";
  const target = claudeCodeSettingsPath({ scope });
  if (opts.remove) {
    const result = removeClaudeCodeSettings({ target });
    if (result.changed) ok(`removed PassControl from ${target}`);
    else step(`${target} has no PassControl entry; nothing to remove.`);
    return;
  }
  const { baseUrl, port } = sidecarBaseUrl({ ...opts, provider: "anthropic" });
  const sidecarKeyValue = sidecarApiKey(port);
  const note = Boolean(opts.agentNote);
  // The preview prints the key's first characters only: it lands in terminals and logs.
  const preview = { env: claudeCodeEnv(baseUrl, sidecarKeyValue), hooks: apiToolHooks(port, sidecarKeyValue) };
  if (note) preview.hooks = { ...preview.hooks, UserPromptSubmit: [{ hooks: [{ type: "http", url: `http://127.0.0.1:${port}/_passcontrol/hook?note=only`, ...(isSidecarKey(sidecarKeyValue) ? { headers: { Authorization: `Bearer ${sidecarKeyValue}` } } : {}), timeout: 5 }] }] };
  console.log(`Preview: ${target}\n\n${maskSidecarKey(JSON.stringify(preview, null, 2), sidecarKeyValue)}`);
  if (!opts.write) {
    step(`Dry run only. Re-run with \`--write\` to merge these env keys and the tool hook${scope === "project" ? " (or --write --global for every session)" : ""}.`);
  } else {
    const result = writeClaudeCodeSettings({
      target,
      baseUrl,
      sidecarKey: sidecarKeyValue,
      force: Boolean(opts.force),
      statusLineCommand: opts.statusline ? statusLineSettingsCommand(port) : null,
      noteHookPort: note ? port : null,
      toolHookPort: port,
    });
    if (!result.changed) ok(`${target} already routes Claude Code through PassControl`);
    else {
      if (result.backupPath) step(`backed up ${result.backupPath}`);
      ok(`wrote ${target}`);
    }
    ok("Claude Code’s tools now ask the sidecar first for the agent’s tool rules and the injection guard’s hold.");
    if (result.statusLine?.existing) {
      warn(`${target} already has a status line (${result.statusLine.existing}); it was left as it is. To show the budget there, add \`${statusLineSettingsCommand(port)}\` to it yourself.`);
    } else if (result.statusLine?.changed) ok("added the agent's budget to Claude Code's status line");
    if (result.rawKeyFound) {
      warn(`${target} also holds a raw ANTHROPIC_API_KEY. PassControl does not need it there; remove it so no key sits on disk.`);
    }
  }
  if (opts.statusline && !opts.write) {
    step(`With --write, the status line would run: ${statusLineSettingsCommand(port)}`);
  } else if (!opts.statusline) {
    step(`Optional, the agent's budget in Claude Code's status line: ${cliCommand(`configure claude-code --write --statusline${scope === "user" ? " --global" : ""}`)}`);
  }
  if (note) {
    step("The agent's note: on a prompt, Claude Code is told how much of its budget is left and when it runs out at this rate. It is sent only when it changes (a quarter of the budget used, the reset close, the rate turning), so it costs almost no context.");
  } else {
    step(`Optional, tell the agent its own budget, only when it changes: ${cliCommand(`configure claude-code --write --agent-note${scope === "user" ? " --global" : ""}`)}`);
  }
  step(`Start the sidecar before Claude Code: ${cliCommand(port === 8788 ? "sidecar" : `sidecar --port ${port}`)}`);
  step("The agent's Anthropic scope must allow the models Claude Code uses (its main model, and Haiku for small tasks).");
  step(`Optional, the chat tool as well: ${CLAUDE_CODE_ADD_COMMAND}`);
  step(`To undo: ${cliCommand(`configure claude-code --remove${scope === "user" ? " --global" : ""}`)}`);
}

/**
 * Subscription mode (cli/claude-code.mjs): a Claude
 * Pro/Max login keeps talking to Anthropic directly. PassControl is told about each
 * call, asked before each prompt and tool, and shown the usage window. Always the
 * user settings: Claude Code ignores telemetry settings in a project's file.
 */
function configureClaudeCodeSubscription(opts = {}) {
  const target = claudeCodeSettingsPath({ scope: "user" });
  const port = sidecarPort(opts);
  if (opts.remove) {
    const result = removeClaudeCodeSubscription({ target });
    if (result.changed) ok(`removed PassControl's subscription mode from ${target}`);
    else step(`${target} has no PassControl subscription settings; nothing to remove.`);
    return;
  }
  const note = Boolean(opts.agentNote);
  // Review C-03 follow-up: the hooks and the logs export carry the sidecar's key.
  const subscriptionKey = opts.write ? sidecarApiKey(port) : sidecarKeyForPort(port);
  const preview = { env: subscriptionEnv(port, subscriptionKey), hooks: subscriptionHooks(port, { note, key: subscriptionKey }), statusLine: { type: "command", command: statusLineSettingsCommand(port) } };
  console.log(`Preview: ${target}\n\n${maskSidecarKey(JSON.stringify(preview, null, 2), subscriptionKey)}`);
  if (!opts.write) {
    step("Dry run only. Re-run with `--write` to merge these into your Claude Code user settings (anything of yours is kept).");
  } else {
    const result = writeClaudeCodeSubscription({ target, port, sidecarKey: subscriptionKey, statusLineCommand: statusLineSettingsCommand(port), force: Boolean(opts.force), note });
    if (!result.changed) ok(`${target} already has PassControl's subscription mode`);
    else {
      if (result.backupPath) step(`backed up ${result.backupPath}`);
      ok(`wrote ${target}`);
    }
    if (result.statusLine?.existing) {
      warn(`${target} already has a status line (${result.statusLine.existing}); it was left as it is, so the usage window is not shown. To show it, have yours pipe its input to \`${statusLineSettingsCommand(port)}\`.`);
    }
    if (result.hookUrlsBlocked) {
      warn(`${target} sets allowedHttpHookUrls, which does not include http://127.0.0.1:${port}/_passcontrol/hook and its tool hook (…/_passcontrol/hook?t=600): Claude Code will not run them until you add both, for example http://127.0.0.1:${port}/_passcontrol/hook*.`);
    }
    if (result.routed) {
      warn(`${target} also routes Claude Code through the sidecar with PassControl's API key (ANTHROPIC_BASE_URL). Those sessions do not use your subscription. To use the subscription, run ${cliCommand("configure claude-code --remove --global")}.`);
    }
  }
  step(`Start the sidecar before Claude Code: ${cliCommand(port === 8788 ? "sidecar" : `sidecar --port ${port}`)}`);
  step("Your Pro/Max login stays between Claude Code and Anthropic. PassControl never sees it or sits in the path.");
  if (note) {
    step("The agent's note: on a prompt, Claude Code is told this agent's tool rules (and any PassControl budget, which this plan's own calls do not count against). It is sent only when it changes.");
  } else {
    step(`Optional, tell the agent its tool rules, only when they change: ${cliCommand("configure claude-code --subscription --write --agent-note")}`);
  }
  step("If the sidecar is not running, Claude Code still works: stops are not checked and calls are not shown until it is.");
  step(`Watch the calls: ${cliCommand("watch")}`);
  step(
    `The sidecar also uploads each reported call (model, session, tokens, time, API-equivalent cost; never your email or account ids) to the agent's dashboard page, marked as reported, not proxied. To keep them on this machine only: ${cliCommand("sidecar --no-report-calls")}`
  );
  step(`To undo: ${cliCommand("configure claude-code --subscription --remove")}`);
}

/**
 * Codex speaks only OpenAI's Responses API, so its profile always points at the
 * sidecar's OpenAI route. A model is written only when one is named with
 * --model; otherwise Codex keeps the model its own config chose.
 */
function codexSettings(opts = {}) {
  if (opts.provider != null && String(opts.provider).toLowerCase() !== "openai") {
    throw new Error(`Codex goes through PassControl's OpenAI route only, not "${opts.provider}". Drop --provider.`);
  }
  const { baseUrl, port } = sidecarBaseUrl({ ...opts, provider: "openai" });
  const model = typeof opts.model === "string" && opts.model ? opts.model : undefined;
  return { baseUrl, port, model, sidecarKey: sidecarApiKey(port) };
}

function printCodexPreset(opts = {}) {
  const { baseUrl, model, sidecarKey: key } = codexSettings(opts);
  console.log(`# Save as ${codexProfilePath()} (or run: ${cliCommand("configure codex --write")}):`);
  console.log(codexProfileToml({ baseUrl, model, sidecarKey: key }).trimEnd());
}

/**
 * Codex's own model calls, through the sidecar (cli/codex.mjs): a profile file
 * Codex layers over its config when started with `--profile passcontrol`.
 * `--remove` deletes that file, and only when PassControl wrote it.
 */
// ── One identity per coding tool (candidate 4, plans/one-identity-per-tool.md) ──
//
// `configure <tool> --dedicated` gives Claude Code or Codex its OWN agent: its own
// passport, budget, scope and kill switch, served by its own sidecar port, kept in
// a named profile (cli/profiles.mjs). Re-running reuses the profile; it never
// creates a second agent.
async function prepareDedicatedProfile(tool, opts) {
  const port = TOOL_PROFILE_PORTS[tool];
  opts.port = port;
  const existing = readProfile(tool);
  if (existing?.PASSPORT_ID && (existing.PASSPORT_SECRET || existing.PASSPORT_KEY_STORAGE === PASSPORT_KEY_STORAGE_OS)) {
    // Reuse the profile's OS marker too: a blank file secret does not mean a
    // missing identity. Strict mode applies to this identity just as to the active one.
    const resolved = resolveConfiguredPassportKey(existing);
    if (!resolved.secret) throw new Error(resolved.storage.message);
    validatePassportRoot(existing.PASSPORT_ID, resolved.secret);
    opts.port = Number(existing.SIDECAR_PORT || port);
    step(`Using the ${tool} profile's own agent (passport …${existing.PASSPORT_ID.slice(-8)}), sidecar port ${opts.port}.`);
    return;
  }
  const label = tool === "claude-code" ? "Claude Code" : "Codex";
  const provider = tool === "claude-code" ? "anthropic" : "openai";
  const name = `${label} @ ${os.hostname().split(".")[0] || "this machine"}`;
  if (!opts.write) {
    step(`With --write: creates the agent "${name}" with its own passport, saved in the ${tool} profile, served on sidecar port ${port}.`);
    return;
  }
  requireControlApiKey(config);
  // The keypair is made here and only the public half leaves, as in `agent create`.
  // The profile is written FIRST, so a created agent never exists without its key on
  // this machine; if creating it fails, the profile is removed again.
  const account = await api("GET", "/account");
  const { passportId, passportSecret } = generatePassport();
  const passportProof = signPassportProof(account.user_id, passportId, passportSecret, requireControlGateway(config));
  const savedKey = saveNewPassportKey({ passportId, secret: passportSecret, warn,
    commitConfig: (key) => writeProfile(tool, { ...key, SIDECAR_PORT: String(port) }),
  });
  let created;
  try {
    created = await api("POST", "/agents", {
      name,
      passportPubkey: passportId,
      passportProof,
      scopes: [{ provider, models: [defaultAllowedModelForProvider(provider)] }],
    });
  } catch (error) {
    fs.rmSync(profilePath(tool), { force: true });
    if (savedKey.storage === "os") createPassportCredentialStore().delete(passportId);
    throw error;
  }
  ok(`created agent ${created.id} (${created.name}); its passport is in the ${tool} profile and was not printed`);
  opts.configuredAgent = created;
}

function dedicatedSidecarHint(tool) {
  step(`Run its own sidecar: ${cliCommand(`sidecar --profile ${tool}`)}`);
  step(`Both coding tools at once, each as its own agent: ${cliCommand("sidecar --profiles claude-code,codex")}`);
}

function profileCommand(rest, opts) {
  if (rest[0] !== "list") throw new Error("Usage: passcontrol profile list");
  const rows = listProfiles().map((p) => ({ profile: p.name, passport: p.passportId ? `…${p.passportId.slice(-8)}` : "none", port: p.port || "-" }));
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!rows.length) {
    step(`No profiles yet. Give a coding tool its own agent: ${cliCommand("configure claude-code --dedicated --write")}`);
    return;
  }
  for (const r of rows) console.log(`${r.profile.padEnd(20)} passport ${r.passport.padEnd(10)} port ${r.port}`);
}

/**
 * Subscription mode for Codex (cli/codex-hooks.mjs): a ChatGPT login keeps talking
 * to OpenAI directly; PassControl's stops and tool rules reach the session through
 * three hooks in $CODEX_HOME/hooks.json, next to anyone else's.
 */
function configureCodexSubscription(opts = {}) {
  const target = codexHooksPath();
  const port = sidecarPort(opts);
  if (opts.remove) {
    const result = removeCodexHooks({ target });
    if (result.changed) ok(`removed PassControl's hooks from ${target}`);
    else step(`${target} has no PassControl hooks; nothing to remove.`);
    return;
  }
  // node and this file by absolute path (cli/codex-hooks.mjs): PATH must not decide
  // whether a stop reaches Codex. The same string on every run, so trust holds.
  const command = codexHookCommand({ port, entry: fs.realpathSync(CLI_ENTRY) });
  console.log(`Preview: added to ${target} (anything already there is kept)\n\n${JSON.stringify(codexHookEntries(command), null, 2)}`);
  if (!opts.write) {
    step("Dry run only. Re-run with `--write` to add these three hooks.");
  } else {
    const result = writeCodexHooks({ target, command });
    if (!result.changed) ok(`${target} already has PassControl's hooks`);
    else {
      if (result.backupPath) step(`backed up ${result.backupPath}`);
      ok(`wrote ${target}`);
      warn("Not on yet: Codex runs a hook only after you trust it. Open Codex, type /hooks, and trust PassControl's three hooks (any you trusted before stay trusted). Until then they are skipped without a word.");
    }
    const probe = probeCodexHookCommand(command);
    if (probe.ok) ok("the hook command runs on its own, without your shell's PATH");
    else warn(`The hook command did not run cleanly on its own (${probe.why}). Codex would treat that as a failed hook and go ahead. If you move Node or this CLI, run this again.`);
  }
  step(`Start the sidecar before Codex: ${cliCommand(port === 8788 ? "sidecar" : `sidecar --port ${port}`)}`);
  step("Your ChatGPT login stays between Codex and OpenAI. PassControl never sees it or sits in the path.");
  step("For the injection guard, the tool output Codex hands its PostToolUse hook is also checked on this machine; some built-in or hosted tools may not hand theirs over. That hook never blocks a tool or changes what it returned.");
  step("What it does: a suspended agent, or the kill switch, blocks prompts and refuses tools after the cached state refreshes (allow about 15 seconds with the sidecar and gateway reachable). The agent's tool rules refuse what they deny; an \"ask the owner\" rule waits for the owner's answer.");
  step("What it cannot do, plainly:");
  step("  Codex has no strict hook mode. If the sidecar is not running, or a hook fails, Codex goes ahead (with a warning when the sidecar is down).");
  step("  Tool rules on paths (Read, Write, Edit) and web domains (WebFetch) name Claude Code's tools, which Codex does not have, so they do not apply here. Command rules (Bash) and MCP tool rules do.");
  step("  An \"ask\" rule cannot ask in Codex, so it refuses instead.");
  step("  Codex's calls are not shown on the agent's page, and a single Codex session cannot be stopped from the dashboard: suspend the agent instead.");
  step(`To undo: ${cliCommand("configure codex --subscription --remove")}`);
}

function configureCodex(opts = {}) {
  if (opts.subscription) return configureCodexSubscription(opts);
  const target = codexProfilePath();
  if (opts.remove) {
    const result = removeCodexProfile({ target });
    if (result.changed) ok(`removed ${target}`);
    else step(`${target} is not a profile PassControl wrote; nothing to remove.`);
    return;
  }
  const { baseUrl, port, model, sidecarKey: key } = codexSettings(opts);
  // The preview shows the key's first characters only: it lands in terminals and logs.
  console.log(`Preview: ${target}\n\n${codexProfileToml({ baseUrl, model, sidecarKey: `${key.slice(0, 8)}…` })}`);
  if (!opts.write) {
    step("Dry run only. Re-run with `--write` to create this profile. Codex's config.toml is not touched.");
  } else {
    const result = writeCodexProfile({ target, baseUrl, model, sidecarKey: key, force: Boolean(opts.force) });
    if (!result.changed) ok(`${target} already routes Codex through PassControl`);
    else {
      if (result.backupPath) step(`backed up ${result.backupPath}`);
      ok(`wrote ${target}`);
    }
    step("If Codex has an OpenAI API key of its own, plain `codex` may use it; `codex logout` removes it. PassControl does not inspect Codex login files.");
  }
  step(`Start the sidecar first: ${cliCommand(port === 8788 ? "sidecar" : `sidecar --port ${port}`)}`);
  step(`Then run Codex with the profile: codex --profile ${CODEX_PROFILE}  (plain \`codex\` still goes straight to OpenAI)`);
  step("The agent's OpenAI scope must allow the model Codex uses (set with -m, or `model` in Codex's config).");
  step(`To undo: ${cliCommand("configure codex --remove")}`);
}

function configureMcpClient(integration, opts = {}) {
  // Claude Code's settings only point it at the sidecar, which holds the passport
  // itself; requiring one here also stopped `--remove` once the config was gone.
  if (integration === "claude-code") {
    configureClaudeCode(opts);
    return;
  }
  requireGlobalMcpPassport();

  const target = mcpClientConfigPath(integration);
  const entry = passControlMcpEntry();
  const preview = JSON.stringify(mcpServersDocument(entry), null, 2);
  console.log(`Preview: ${target}\n\n${preview}`);
  if (!opts.write) {
    step("Dry run only. Re-run with `--write` to merge this entry.");
    return;
  }

  const result = writeMcpClientConfig({ target, entry, force: Boolean(opts.force) });
  if (!result.changed) {
    ok(`${target} already contains this PassControl MCP entry`);
    return;
  }
  if (result.backupPath) step(`backed up ${result.backupPath}`);
  ok(`wrote ${target}`);
}

// ── Tripwire decoys (idea 12) ───────────────────────────────────────────────
//
// `configure tripwires` plants decoy Direct Agent Keys for ONE agent outside any repo,
// registers only their digests with the gateway, and keeps a digest manifest the sidecar
// reads. Re-running rotates; --remove retires them and deletes the files this wrote. The
// placements and their order come from cli/tripwires.mjs, never typed here.
async function tripwiresCommand(opts = {}) {
  const agentId = typeof opts.agent === "string" ? opts.agent : "";
  if (!/^[0-9a-f-]{36}$/i.test(agentId)) {
    throw new Error(`Usage: passcontrol configure tripwires --agent <agent-id> [--places ${tripwirePlacementChoices()}] [--dry-run] [--remove]`);
  }
  if (opts.remove) {
    const r = await removeTripwires({ agentId, retire: () => api("DELETE", `/agents/${agentId}/tripwires`) });
    ok(`retired this agent's decoys at the gateway (they stay armed 30 days in case a copy is still out there)`);
    for (const file of r.removed) step(`removed ${file}`);
    for (const file of r.kept) warn(`kept ${file}: it no longer holds the decoy this tool wrote`);
    return;
  }
  const origin = requireControlGateway(config);
  const placements = typeof opts.places === "string" ? opts.places.split(",").map((p) => p.trim()).filter(Boolean) : undefined;
  const r = await plantTripwires({
    agentId,
    origin,
    placements,
    dryRun: Boolean(opts.dryRun),
    register: (decoys, replace, retireDigests) =>
      api("POST", `/agents/${agentId}/tripwires`, replace ? { decoys, replace, retire_digests: retireDigests } : { decoys, replace }),
  });
  for (const p of r.planted) step(`${r.dryRun ? "would plant" : "planted"} ${p.placement}: ${p.path}`);
  if (r.dryRun) return;
  ok(r.rotated ? "rotated this agent's tripwire decoys" : "planted tripwire decoys for this agent");
  // Plain about what this is and is not (research/idea-12-tripwire/VERDICT.md).
  step("A decoy presented to PassControl suspends the agent it names at once. A decoy seen in an agent's");
  step("traffic is an alert. Silence proves nothing: an agent can avoid, encode or exfiltrate a decoy unobserved.");
  step("Your own scanners may flag these files; that is expected. Do not copy them into a repository.");
}

async function printConfiguredAgent(integration, opts) {
  if (!opts.write || opts.remove) return;
  let agent = opts.configuredAgent;
  try {
    const origin = requireControlGateway(config);
    if (!agent && config.apiKey) {
      const passportId = opts.dedicated ? readProfile(integration)?.PASSPORT_ID : config.passportId;
      if (!passportId) return;
      const response = await fetch(`${origin}/api/control/v1/agents`, {
        headers: { authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) return;
      const payload = await response.json();
      const agents = payload?.data ?? payload;
      agent = Array.isArray(agents) ? agents.find((row) => row?.passport_pubkey === passportId) : null;
    }
    if (agent?.id && agent?.name) {
      step(`Configured agent: ${agent.name}`);
      step(`Dashboard: ${origin}/dashboard/agents/${encodeURIComponent(agent.id)}`);
    }
  } catch {
    // A best-effort identity hint must not turn a successful local write into failure.
  }
}

async function configureCommand(rest, opts = {}) {
  const integration = String(rest[0] ?? "").toLowerCase();
  if (integration === "tripwires") return tripwiresCommand(opts);
  if (!integration) {
    throw new Error(
      `Usage: passcontrol configure <${integrationChoices()}> [--write] [--force]`
    );
  }
  if (!isIntegration(integration)) {
    throw new Error(
      `Unknown integration "${integration}". Use one of: ${integrationChoices()}.`
    );
  }
  if (opts.dedicated && (integration === "claude-code" || integration === "codex")) {
    await prepareDedicatedProfile(integration, opts);
  }
  if (integration === "codex") {
    configureCodex(opts);
    await printConfiguredAgent(integration, opts);
    if (opts.dedicated) dedicatedSidecarHint(integration);
    return;
  }
  if (isMcpIntegration(integration)) {
    configureMcpClient(integration, opts);
    if (integration === "claude-code") await printConfiguredAgent(integration, opts);
    if (opts.dedicated && integration === "claude-code") dedicatedSidecarHint(integration);
    return;
  }
  if (!supportsWrite(integration)) {
    if (opts.write) throw new Error(`${integration} configuration is UI- or project-schema-specific; no file was written. Use the preview below.`);
    printAgentPreset(integration, opts);
    step("This integration is configured manually from the settings shown above. Aider is the current file-writing integration.");
    return;
  }

  const target = path.join(process.cwd(), ".aider.conf.yml");
  const content = aiderConfig(opts);
  console.log(`Preview: .aider.conf.yml\n\n${maskSidecarKey(content, sidecarKeyForPort(sidecarPort(opts)))}`);
  if (!opts.write) {
    step("Dry run only. Re-run with `--write` to create this file.");
    return;
  }
  if (fs.existsSync(target)) throw new Error(`${target} already exists; refusing to overwrite it.`);
  fs.writeFileSync(target, content, { mode: 0o600 });
  ok(`wrote ${target}`);
}

// ── Which build is which ─────────────────────────────────────────────────────
//
// Version drift between the CLI, the gateway and the database is the support
// question that hides behind every other support question, and until now the
// CLI could only answer a third of it. `passcontrol version` printed its own
// number and stopped.
//
// The three rows come from three different places on purpose, and each degrades
// on its own:
//
//   CLI      — the installed package. Always available.
//   Server   — GET /api/version on the configured gateway. Unauthenticated,
//              because the release version is already on the site footer.
//   Schema   — the migration block of /api/control/v1/system, which is behind
//              the operator gate. How far behind a database is doubles as a
//              list of the fixes it does not have, so it stays authenticated;
//              on a self-host the operator is the person running this, and on
//              Cloud a tenant correctly cannot read the instance's lag.

/** The gateway's own build, or null. Never throws: this is a report, not a gate. */
async function serverVersion() {
  // Same origin rule as every other outbound path in this file, even though no
  // credential travels here — see probeGatewayOrigin.
  const origin = probeGatewayOrigin();
  if (!origin) return { version: null, detail: "the configured gateway is not a bare origin" };
  try {
    const res = await fetchWithTimeout(`${origin}/api/version`, {}, probeTimeoutMs(origin));
    // A gateway that predates this endpoint is a real PassControl gateway, and
    // saying "unreachable" about one that answered would send an operator to
    // debug their network instead of deploying.
    if (res.status === 404) return { version: null, detail: "running a build older than /api/version" };
    if (!res.ok) return { version: null, detail: `the gateway answered ${res.status}` };
    const body = await res.json();
    const version = typeof body?.version === "string" ? body.version : null;
    return { version, detail: version ? null : "the gateway did not report a version" };
  } catch {
    return { version: null, detail: "unreachable" };
  }
}

/**
 * The migration block, or why it could not be read.
 *
 * Every branch is a distinct, actionable answer. "not checked" is not the same
 * as "forbidden", and neither is the same as a gateway that is simply down —
 * collapsing them is how an operator ends up debugging the wrong thing.
 */
async function schemaState() {
  if (!config.apiKey) return { state: "unchecked", detail: "no control API key configured" };
  try {
    // Bounded: `doctor` exists to explain an unavailable gateway, so this line
    // must never be the reason the report does not print.
    const snapshot = await api("GET", "/system", undefined, { timeoutMs: 2500 });
    const migrations = snapshot?.data?.migrations ?? snapshot?.migrations ?? null;
    if (!migrations) return { state: "unchecked", detail: "the gateway returned no migration block" };
    return { state: migrations.state ?? "unknown", migrations };
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/system_forbidden|system_not_configured|system_totp_required|system_allowlist_invalid/.test(message)) {
      return { state: "unchecked", detail: "this control key is not an operator of that instance" };
    }
    // A bare "fetch failed" reads as a bug in the CLI rather than as a gateway
    // that is not running, which is what it almost always means.
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|aborted/i.test(message)) {
      return { state: "unchecked", detail: "the gateway is unreachable" };
    }
    // Never echo the upstream error body into this report: it is remote text,
    // and "401 invalid_api_key no (req ?)" tells an operator less than the
    // sentence it is standing in for.
    if (/invalid_api_key|\b401\b/.test(message)) {
      return { state: "unchecked", detail: "the control API key was rejected" };
    }
    if (/\b404\b/.test(message)) {
      return { state: "unchecked", detail: "this gateway is too old to report its schema" };
    }
    return { state: "unchecked", detail: "the gateway did not answer the system check" };
  }
}

const SCHEMA_WORD = {
  current: "compatible",
  behind: "the database is missing migrations this build expects",
  ahead: "the database is newer than this build — was the app rolled back?",
  incompatible: "the applied migrations do not match this build",
  unknown: "could not be determined",
};

async function versionCommand({ json = false } = {}) {
  const [server, schema] = await Promise.all([serverVersion(), schemaState()]);
  const migrations = schema.migrations ?? null;
  const serverLabel =
    server.version === null
      ? `not reported (${server.detail})`
      : `${server.version}${server.version === CLI_VERSION ? "  ✓" : "  ✗ different build from this CLI"}`;

  if (json) {
    console.log(JSON.stringify({
      cli: CLI_VERSION,
      server: server.version,
      server_detail: server.detail,
      server_matches_cli: server.version === null ? null : server.version === CLI_VERSION,
      schema: migrations
        ? {
            state: schema.state,
            applied_head: migrations.applied_head ?? null,
            expected_head: migrations.expected_head ?? null,
            missing_count: migrations.missing_count ?? 0,
            extra_count: migrations.extra_count ?? 0,
          }
        : { state: schema.state, detail: schema.detail ?? null },
    }, null, 2));
    return;
  }

  console.log(`${heading("PassControl")}\n`);
  console.log(formatLabel("CLI", CLI_VERSION, 18));
  console.log(formatLabel("Server", serverLabel, 18));
  if (migrations) {
    console.log(formatLabel("Database schema", migrations.applied_head ?? "none recorded", 18));
    console.log(formatLabel("Expected schema", migrations.expected_head ?? "unknown", 18));
    console.log(formatLabel("Status", `${schema.state} — ${SCHEMA_WORD[schema.state] ?? "see the dashboard"}`, 18));
    if (migrations.action) step(migrations.action);
  } else {
    console.log(formatLabel("Database schema", `not checked (${schema.detail})`, 18));
  }
}

function proveConfiguredPassport() {
  const origin = requirePassportGateway(config);
  if (config.passportId) requirePqPassportId(config.passportId);
  return proveItWorks({
    origin,
    ...requirePassport(config),
    apiKey: config.apiKey,
    fetchImpl: fetch,
  });
}

async function doctorCommand(opts = {}) {
  const gateway = await gatewayStatus(false);
  console.log(`${heading("PassControl doctor")}\n`);
  (gateway.ok ? ok : fail)(`Gateway ${gateway.label}: ${config.gateway}`);
  const node = checkNodeVersion();
  (node.ok ? ok : fail)(node.message);
  let passportReady = false;
  if (!config.passportId) {
    fail("Passport missing");
  } else {
    try {
      const { alg } = requirePqPassportId(config.passportId);
      step(`Passport algorithm: ${alg}`);
      if (config.passportSecret) {
        validatePassportRoot(config.passportId, config.passportSecret);
        passportReady = true;
        ok("Passport configured");
      } else {
        fail("Passport root key unavailable");
      }
      const origin = probeGatewayOrigin();
      if (origin) {
        const remaining = await cachedPassRemaining({
          origin, passportId: config.passportId, store: createFilePassStore(),
        });
        if (remaining === null) step("No usable boarding pass cached");
        else if (remaining === 0) step("Cached boarding pass expired (0m remaining)");
        else ok(`Boarding pass cached (${Math.floor(remaining / 3600)}h ${Math.floor(remaining / 60) % 60}m remaining)`);
      }
    } catch (error) {
      fail(error.message);
      if (opts.deep) process.exitCode = 1;
    }
  }
  (config.apiKey ? ok : step)(`Control API key ${config.apiKey ? "configured" : "missing (needed only for agent/kill commands)"}`);
  step(`Config source: ${configPathLabel(config.sources)}`);
  // The check that answers "why did this work yesterday". A database behind the
  // build it serves is not visible from any other line in this report.
  const schema = await schemaState();
  if (schema.migrations) {
    (schema.state === "current" ? ok : fail)(
      `Database migrations ${schema.state} — ${SCHEMA_WORD[schema.state] ?? "see the dashboard"}`
    );
  } else {
    step(`Database migrations not checked (${schema.detail})`);
  }

  if (opts.fix) {
    console.log("");
    let dashboard;
    try {
      dashboard = managedDashboardTarget();
    } catch {
      step("--fix manages only a local dashboard; remote gateways are not changed.");
    }
    if (dashboard) {
      const root = resolveAppRoot();
      if (gateway.ok) {
        ok("Local dashboard is already healthy; no repair needed.");
      } else if (!root) {
        fail(`No PassControl app checkout found. Run \`${cliCommand("setup")}\` to clone and start the local stack.`);
        process.exitCode = 1;
      } else if (!fs.existsSync(path.join(root, ".env.docker"))) {
        fail(`Local stack is not configured. Run \`${cliCommand("setup")}\` in ${root}.`);
        process.exitCode = 1;
      } else {
        appRoot = root;
        await startDashboard();
      }
    }
  }

  if (!opts.deep) return;

  console.log("");
  step("Deep checks");
  // One authenticated request for this command. Its failure is a failed
  // diagnostic, not a CLI crash: remaining local checks are still useful.
  printSystemHealthDiagnostic(await fetchSystemHealth());
  // Docker, Supabase and the stack's ports matter only where a stack runs. A CLI
  // pointed at a remote gateway (Cloud) with no app checkout here has none, and
  // a failing "Local stack ports" line would send that user hunting for one.
  const probeOrigin = probeGatewayOrigin();
  const remoteGateway = probeOrigin !== null && !isLocalGatewayOrigin(probeOrigin);
  let localApp = null;
  try {
    localApp = resolveAppRoot();
  } catch {
    localApp = null;
  }
  if (remoteGateway && !localApp) {
    step(
      `Local prerequisites skipped: this CLI uses a remote gateway (${probeOrigin}). Docker and the ` +
        "local stack are needed only to self-host on this machine."
    );
  } else {
    await runLocalPrerequisiteChecks({ offset: installedStackOffset(), report: true, includeNode: false });
  }
  if (passportReady && node.ok) {
    // The whole chain, not just the mint. "Visa mint works" proves the passport
    // authenticates and says nothing about scope, budget, the proxy or receipts —
    // so the most useful diagnostic in the tool was the one thing `login` already
    // did better. Shared implementation (cli/selftest.mjs) rather than a second
    // copy, because two copies of a five-leg check drift.
    const proof = await proveConfiguredPassport();
    if (proof.receipt === "verified") ok("End to end: governed call made, receipt verified");
    else if (proof.call) step("Governed call works; its receipt was not verified (see above)");
    else if (proof.visa) step("Passport authenticates; no governed call was possible here");
    else if (proof.reason === "blocked_suspended") { fail("Agent suspended — see its Control Tower page above"); process.exitCode = 1; }
    else { fail("Passport could not authenticate — see the reason above"); process.exitCode = 1; }
  } else {
    step("Skipping the end-to-end check: a usable passport and supported Node.js are required.");
  }

  if (config.apiKey) {
    try {
      const kill = await api("GET", "/kill-switch");
      ok(`Control API works (kill switch ${kill.armed ? "armed" : "off"})`);
    } catch (error) {
      fail(`Control API check failed: ${error.message}`);
      process.exitCode = 1;
    }
  } else {
    step("Skipping control API check: no PASSCONTROL_API_KEY configured.");
  }

  await checkInstanceSigningKey({ remoteOrigin: remoteGateway ? probeOrigin : null });
}

// Receipts and agent tokens are signed by a key the DEPLOYMENT owns. A missing
// key is loud (nothing is signed), but a PASSCONTROL_ISSUER pointing somewhere
// that does not serve this deployment's JWKS fails silently: every receipt then
// carries an `iss` whose key set cannot verify it. Check it explicitly.
async function checkInstanceSigningKey({ remoteOrigin = null } = {}) {
  const seed = process.env.INSTANCE_SIGNING_KEY;
  const issuer = process.env.PASSCONTROL_ISSUER;

  // The key belongs to the deployment. A remote gateway signs with its own, so
  // its absence from this shell disables nothing.
  if (!seed && remoteOrigin) {
    step(`Receipts are signed by the gateway (${remoteOrigin}); its public keys are at ${remoteOrigin}/.well-known/jwks.json.`);
    return;
  }

  if (!seed) {
    step(
      "Instance signing key not set in this shell — receipts and agent tokens are disabled " +
        `(run \`${cliCommand("keygen instance")}\` to create one).`
    );
    return;
  }

  let kid;
  try {
    kid = instanceKidFromSeed(seed);
  } catch {
    fail("INSTANCE_SIGNING_KEY is set but is not a valid 32-byte base64url seed.");
    return;
  }
  ok(`Instance signing key configured (kid ${kid})`);

  if (!issuer) {
    fail("PASSCONTROL_ISSUER is not set — receipts would be signed with no verifiable issuer.");
    return;
  }

  const result = await checkIssuerPublishesKey({ issuer, kid });
  (result.ok ? ok : fail)(`Issuer check: ${result.reason}`);
}

// `passcontrol verify` needs no config, no passport, and no API key — it is the
// one command a stranger runs against someone else's deployment.
async function verifyCommand(rest, opts) {
  const what = rest[0];
  const artifact = rest[1];
  const issuer = String(opts.issuer || process.env.PASSCONTROL_ISSUER || "");

  if ((what !== "token" && what !== "receipt" && what !== "statement" && what !== "session") || !artifact) {
    throw new Error(
      "Usage: passcontrol verify token <jwt> --audience <aud> --issuer <origin>\n" +
        "       passcontrol verify receipt <jws> --issuer <origin>\n" +
        "       passcontrol verify statement <jws> --issuer <origin>\n" +
        "       passcontrol verify session <seal.json> [--journal <file>[,<file>]] --issuer <origin>\n" +
        "       Trust options: --root-thumbprint <pin> | --trust-on-first-use, --require-post-quantum, --archive-proof <file>, --cutover <unix-seconds>"
    );
  }
  if (!issuer) {
    throw new Error(
      "Set --issuer <origin> (or PASSCONTROL_ISSUER). A verifier that trusts " +
        "whatever issuer the artifact names is not verifying anything."
    );
  }

  const cutover = opts.cutover === undefined ? undefined : Number(opts.cutover);
  if (opts.cutover !== undefined && (typeof opts.cutover !== "string" || !/^\d+$/.test(opts.cutover) ||
    !Number.isSafeInteger(cutover))) throw new Error("--cutover expects Unix seconds.");
  const pinOrigin = opts.rootThumbprint === undefined ? null : instanceRootOrigin(issuer);
  if (opts.rootThumbprint !== undefined && !pinOrigin)
    throw new Error("--issuer must be a canonical HTTPS origin or an HTTP loopback origin when using --root-thumbprint.");
  let archive;
  if (opts.archiveProof !== undefined) {
    if (what !== "receipt" || typeof opts.archiveProof !== "string" || !opts.archiveProof)
      throw new Error("--archive-proof expects a receipt evidence file.");
    try {
      if (fs.statSync(opts.archiveProof).size > JWKS_BYTES) throw new Error("oversized");
      archive = JSON.parse(fs.readFileSync(opts.archiveProof, "utf8"));
      if (!archive || typeof archive !== "object" || Array.isArray(archive)) throw new Error("expected object");
    } catch {
      throw new Error("Could not read the archive evidence file.");
    }
  }
  const verifyOptions = {
    issuer,
    pinnedRoots: pinOrigin ? { [pinOrigin]: opts.rootThumbprint } : undefined,
    trustOnFirstUse: opts.trustOnFirstUse === true,
    requirePostQuantum: opts.requirePostQuantum === true,
    archive,
    cutover,
  };

  if (what === "session") {
    await verifySessionCommand(artifact, opts, verifyOptions);
    return;
  }

  const result =
    what === "token"
      ? await verifyAgentToken(artifact, { ...verifyOptions, audience: String(opts.audience || "") })
      : what === "statement"
        ? await verifyStatement(artifact, verifyOptions)
        : await verifyReceipt(artifact, verifyOptions);

  if (!result.ok) {
    fail(`Not valid: ${FAILURE_REASONS[result.reason] ?? result.reason}`);
    process.exitCode = 1;
    return;
  }

  const c = result.claims;
  ok(what === "token" ? "Token is valid." : what === "statement" ? "Statement is valid." : "Receipt is valid.");
  step(`Issuer:   ${c.iss}`);
  if (what === "statement") {
    // What this signature does and does not settle. The totals below are what
    // the issuer CLAIMED and committed to — verifying the signature proves they
    // cannot change it now, not that it was right when they computed it.
    // Recomputing `root` needs every receipt in the window, which you do not have.
    step(`Workspace: ${c.sub}`);
    step(`Statement: #${c.seq}${c.pst ? "" : " (first in this chain)"}`);
    step(
      `Window:    ${new Date(c.per?.from * 1000).toISOString()} → ${new Date(c.per?.to * 1000).toISOString()}`
    );
    step(`Covers:    ${c.n} of ${c.nr} logged calls · ${c.cost} µ¢`);
    if (c.nr > c.n) {
      step(`           ${c.nr - c.n} call(s) carried no receipt and are NOT covered by the root.`);
    }
    if (c.unp) step(`           ${c.unp} call(s) could not be priced — that cost is unknown, not zero.`);
    if (c.unk) step(`           ${c.unk} call(s) have no recorded cost and no recorded reason.`);
    step(`Root:      ${c.root ?? "none — this window covered no receipts"}`);
    step(`Follows:   ${c.pst ?? "nothing — this is the head of the chain"}`);
    step("");
    step("This proves the issuer committed to that set of receipts at that time and");
    step("cannot change it now. It does not independently confirm the totals: that");
    step("would need every receipt in the window.");
    return;
  }
  if ("finality" in result) {
    step({ pq_final: "Post-quantum final.", pending: "Sealing within the hour.", unverified: "Checkpoint finality unverified." }[result.finality]);
  }
  if (what === "receipt" && c.auth?.kind === "gateway_ending") {
    step(describeGatewayEnding(c.end));
  } else {
    step(`Passport: ${c.sub}`);
  }
  if (what === "token") {
    step(`Audience: ${c.aud}`);
    step(`Expires:  ${new Date(c.exp * 1000).toISOString()}`);
  } else {
    step(`Call:     ${c.mth} ${c.path} → ${c.prov}${c.mdl ? `/${c.mdl}` : ""}`);
    step(`Verdict:  ${c.res?.status} (HTTP ${c.res?.http})`);
    step(`Usage:    ${c.use?.in ?? 0} in / ${c.use?.out ?? 0} out · ${c.cost ?? 0} µ¢`);
    if (c.req) step(`Request:  ${c.req.alg} ${c.req.dig} (${c.req.len} bytes)`);
    // Lineage is DECLARED by the client: any local process can send those
    // headers. Say so on the same line, so nobody reads it as passport-proven.
    // Printable ASCII only: a signed value is still not a terminal's to obey.
    const shown = (v) => String(v).replace(/[^\x20-\x7e]/g, "?").slice(0, 128);
    if (c.ctx?.ses) {
      const who = c.ctx.agt
        ? `sub-agent ${shown(c.ctx.agt)}${c.ctx.par ? `, spawned by ${shown(c.ctx.par)}` : ""}`
        : "main agent";
      step(`Session:  ${shown(c.ctx.ses)} · ${who}`);
      step(`          declared by the client (${shown(c.ctx.cli ?? "unknown")}), not verified`);
    }
    const inj = c.inj;
    if (typeof inj === "object" && inj !== null && !Array.isArray(inj) &&
        typeof inj.d === "string" && inj.d && Number.isSafeInteger(inj.n) && inj.n >= 1 && Array.isArray(inj.f)) {
      step(`Injection: ${inj.n} block(s) of tool output carried injection tells (${shown(inj.d)})`);
      step(`           kinds: ${inj.f.slice(0, 16).map(shown).join(", ")}`);
    }
  }
  if (c.own) {
    step(
      `Owner:    ${c.own.sub} (${c.own.tier === "unverified" ? "self-declared, unverified" : c.own.tier})`
    );
  }
}

// ── Session seals (sprint Q7) ───────────────────────────────────────────────

const SESSION_ARG_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const shown = (v) => String(v ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 128);

/** The journal files the sidecar wrote (cli/journal.mjs): one JSON object per line. */
function readJournals(spec) {
  const entries = [];
  for (const file of String(spec).split(",").map((f) => f.trim()).filter(Boolean)) {
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // An unreadable line is passed through as-is, so the verifier reports the
        // journal as malformed instead of this command quietly skipping a call.
        entries.push(line);
      }
    }
  }
  return entries;
}

async function verifySessionCommand(file, opts, verifyOptions) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(String(file), "utf8"));
  } catch (e) {
    fail(`Could not read ${shown(file)}: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  // Accepts the control API's response as saved ({ data: { seal, bundle } }) or
  // just { seal, bundle }, which is what `passcontrol seal` writes.
  const doc = parsed?.data && typeof parsed.data === "object" ? parsed.data : parsed;
  const journal = opts.journal && opts.journal !== true ? readJournals(opts.journal) : undefined;
  const r = await verifySession({ seal: doc?.seal, bundle: doc?.bundle, journal }, verifyOptions);

  if (!r.checks.signature) {
    fail(`Not valid: ${FAILURE_REASONS[r.reason] ?? r.reason}`);
    process.exitCode = 1;
    return;
  }
  const c = r.claims;
  (r.ok ? ok : fail)(r.ok ? "Session seal is valid." : "Session seal did not pass every check.");
  step(`Issuer:   ${shown(c.iss)}`);
  step(`Agent:    ${shown(c.sub)}`);
  step(`Session:  ${shown(c.ses?.id)} · declared by the client (${shown(c.ses?.src)}), not verified`);
  step(`Window:   ${new Date(c.per?.from * 1000).toISOString()} → ${new Date(c.per?.to * 1000).toISOString()}`);
  step(`Covers:   ${c.n} of ${c.nr} logged calls · ${c.cost} µ¢`);
  if (c.unp) step(`          ${c.unp} call(s) could not be priced: that cost is unknown, not zero.`);
  if (c.unk) step(`          ${c.unk} call(s) have no recorded cost and no recorded reason.`);
  for (const node of Array.isArray(c.tree) ? c.tree : []) {
    const who = node.agt ? `sub-agent ${shown(node.agt)}${node.par ? ` (spawned by ${shown(node.par)})` : ""}` : "main agent";
    step(`          ${who}: ${node.n} call(s), ${node.cost} µ¢${node.refused ? `, ${node.refused} refused` : ""}`);
  }
  step("");

  ok("Signature matches the issuer's published key");
  if (r.checks.bundle) ok(`Bundle: the root and every total recompute from its ${doc.bundle.length} receipt(s)`);
  else fail(`Bundle: these do not match the receipts it came with: ${r.mismatched.join(", ") || r.reason}`);
  if (r.checks.receipts === null) step("Receipts: not checked");
  else if (r.checks.receipts) ok("Receipts: every one verifies and belongs to this agent, session and window");
  else {
    fail(`Receipts: ${r.rejected.length} not accepted`);
    for (const x of r.rejected) step(`          #${x.index} ${shown(x.id ?? "?")}: ${FAILURE_REASONS[x.reason] ?? x.reason}`);
  }

  if (r.checks.journal === null) {
    step("No journal given. Without your own record this proves no more than a statement does:");
    step("          that the issuer committed to these receipts, not that it left none out.");
    step("          Pass --journal with the file your sidecar printed when it started.");
  } else if (r.reason === "malformed_journal") {
    fail("Journal: could not be read as a list of receipt ids.");
  } else if (r.checks.journal) {
    ok("Journal: every call your sidecar recorded is in the seal");
  } else {
    fail(`Journal: ${r.missing.length} call(s) your sidecar recorded are missing from the seal:`);
    for (const id of r.missing) step(`          ${shown(id)}`);
    step("          Missing means not in this seal. The gateway's log write can fail on its own,");
    step("          so a missing call can be a lost record as easily as one left out.");
  }
  if (r.otherSessions) {
    step(`Your journal also holds ${r.otherSessions} call(s) from other sessions of the same sidecar run; not checked against this seal.`);
  }
  if (r.unjournaled.length) {
    step(`In the seal but not in your journal (reported, not a failure): ${r.unjournaled.length}`);
    for (const x of r.unjournaled) {
      step(`          ${shown(x.id)}${x.why === "failover_predecessor" ? " (an earlier attempt of a failed-over call)" : ""}`);
    }
  }
  if (!r.ok) process.exitCode = 1;
}

async function sealCommand(rest, opts) {
  const session = rest[0];
  if (!session || !SESSION_ARG_RE.test(session)) {
    throw new Error("Usage: passcontrol seal <session> --agent <agent-id> [--out FILE]");
  }
  if (!opts.agent || opts.agent === true) {
    throw new Error("Name the agent: passcontrol seal <session> --agent <agent-id> (see `passcontrol sessions`).");
  }
  let data;
  try {
    data = await api("POST", `/sessions/${encodeURIComponent(session)}/seal`, { agent_id: String(opts.agent) });
  } catch (e) {
    // api() leads with the status, then the error code. The route's own 404 carries
    // `not_found`; a gateway without the route (self-host: sealing is a hosted
    // capability, the format and verifier are not) answers with no code at all.
    const message = String(e?.message || "");
    if (/^404 not_found\b/.test(message)) {
      throw new Error(`No session ${session} for agent ${opts.agent} on this gateway (see \`passcontrol sessions\`).`);
    }
    if (/^404\b/.test(message)) {
      throw new Error(
        "This gateway does not seal sessions. Sealing is a hosted capability; checking a seal works anywhere:\n" +
          "  passcontrol verify session <seal.json> --journal <file> --issuer <origin>"
      );
    }
    throw e;
  }
  const file = String(opts.out && opts.out !== true ? opts.out : `session-${session}.seal.json`);
  // It is spend and call volume: owner-only, like the journal it is checked against.
  fs.writeFileSync(file, JSON.stringify({ seal: data.seal, bundle: data.bundle }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  ok(`Sealed ${data.bundle?.length ?? 0} receipt(s) → ${file}`);
  // The issuer the seal names, not the gateway just called: the two can differ (a
  // self-host behind a proxy), and the issuer is the one a verifier must trust.
  // Read without verifying, only to print a suggestion; `verify session` checks it.
  let issuer = requireControlGateway(config);
  try {
    const claims = JSON.parse(Buffer.from(String(data.seal).split(".")[1] ?? "", "base64url").toString("utf8"));
    if (typeof claims?.iss === "string") issuer = shown(claims.iss);
  } catch {
    // Not a JWS: verify session will say so. Keep the gateway as the suggestion.
  }
  step(`Check it: passcontrol verify session ${file} --journal <your sidecar journal> --issuer ${issuer}`);
}

async function sessionsCommand(opts) {
  let rows;
  try {
    rows = await api(
      "GET",
      controlPath("/sessions", { agent_id: opts.agent === true ? undefined : opts.agent, limit: safeLimit(opts.limit) })
    );
  } catch (e) {
    if (/^404\b/.test(String(e?.message || ""))) {
      step("This gateway does not serve sessions. Verifying a seal works anywhere:");
      step("  passcontrol verify session <seal.json> --journal <file> --issuer <origin>");
      return;
    }
    throw e;
  }
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    step("No sessions yet. Calls appear here once Claude Code or Codex (or a sidecar run) declares one.");
    return;
  }
  step("Sessions are declared by the client: they group calls, they do not prove who made them.");
  console.table(
    rows.map((row) => ({
      session: shown(row.session_id).slice(0, 36),
      via: row.client_kind,
      agent: String(row.agent_id ?? "").slice(0, 8),
      calls: row.calls,
      "sub-agents": row.subagents,
      refused: row.refused,
      cost: usd(row.cost_microcents) + (Number(row.unknown_cost) ? ` + ${row.unknown_cost} unknown` : ""),
      last: String(row.last_at ?? "").slice(0, 19),
    }))
  );
}

/**
 * The chain of signed spend statements for this workspace.
 *
 * `covered` and `rows` are shown side by side on purpose, and so are the two
 * pricing columns. A statement's honesty is in the gap between them — rows it
 * could not cover, calls nobody could price, calls whose pricing was never
 * recorded — and a table that printed only the count and the cost would quietly
 * turn "we cannot say" into "zero".
 */
async function statementsCommand(opts) {
  // One binary serves both audiences, so this command ships everywhere while the
  // endpoint behind it exists only on a deployment that OPERATES a chain. A
  // gateway that merely verifies statements has no /statements route, and the
  // 404 that comes back is a correct answer about that gateway rather than a
  // fault — say so, instead of letting a raw HTTP error read as a broken CLI.
  let rows;
  try {
    rows = await api("GET", controlPath("/statements", { limit: safeLimit(opts.limit) }));
  } catch (e) {
    // api() formats a failure as `<status> <code> <message> (req <id>)`, so the
    // status is the leading token. Anchor on it: a 200 body that merely contains
    // "404" must not be read as a missing route.
    if (/^404\b/.test(String(e?.message || ""))) {
      step("This gateway does not operate a statement chain.");
      step("Producing statements — the nightly job, the stored chain, inclusion proofs —");
      step("is a hosted capability. Verifying one needs no account and works here:");
      step("  passcontrol verify statement <jws> --issuer <origin>");
      return;
    }
    throw e;
  }
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    step("No signed statements yet. They are produced once a day, for the day before.");
    step("If this stays empty, check that the deployment sets INSTANCE_SIGNING_KEY and");
    step("that its statements cron is scheduled.");
    return;
  }
  console.table(
    rows.map((row) => ({
      seq: row.seq,
      day: String(row.period_start ?? "").slice(0, 10),
      covered: row.covered_count,
      rows: row.row_count,
      "µ¢": row.cost_microcents,
      unpriced: row.unpriced_count,
      unknown: row.unknown_pricing_count,
      chained: row.prev_digest ? "yes" : "first",
    }))
  );
}

async function keygenCommand(rest, opts = {}) {
  const target = rest[0];
  if (target !== "instance") {
    throw new Error(`Usage: ${cliCommand("keygen instance")}, ${cliCommand("keygen instance-pq --issuer <origin>")}, ${cliCommand("keygen instance-root")} or ${cliCommand("keygen instance-key --use instance|checkpoint")}`);
  }

  // `--retire <seed>` prints the public pair for a key being taken out of
  // service. Nothing about it is secret, and that is the point: the operator
  // has no other way to derive a public half, and the alternative they reach
  // for — pasting the seed — is 32 base64url bytes too.
  // From `opts`, not `rest`: parseArgv consumes every `--flag` and its value
  // before the command ever sees the array, so scanning `rest` for "--retire"
  // finds nothing and silently generates a NEW key instead — which, run against
  // a live deployment's seed, looks like it worked.
  if (opts.retire !== undefined) {
    const seed = typeof opts.retire === "string" ? opts.retire : "";
    if (!seed) throw new Error(`Usage: ${cliCommand("keygen instance --retire <seed>")}`);
    const { entry, kid } = retiredKeyEntry(seed);
    ok(`Retired key ${kid}.`);
    step("Append this to INSTANCE_SIGNING_KEY_HISTORY (comma-separated) and leave it there");
    step("forever — receipts carry no expiry, so this is what keeps old ones checkable:");
    console.log(`  ${entry}`);
    console.log("");
    step("It is a PUBLIC key. It cannot sign, which is why history takes this and not the");
    step("seed: a retired seed left in configuration can mint new receipts under the old kid.");
    step("Delete the seed once this is in place.");
    return;
  }

  const { seed, kid } = generateInstanceKey();
  ok("Generated an Ed25519 instance signing key.");
  step("This key signs call receipts and agent-to-agent tokens. Store the seed like a password:");
  console.log(`  INSTANCE_SIGNING_KEY=${seed}`);
  console.log("");
  step(`Its public half publishes at /.well-known/jwks.json as kid ${kid}.`);
  step("Also set PASSCONTROL_ISSUER to this deployment's https origin — it becomes the");
  step("`iss` claim, and the origin other deployments use to find this one's JWKS.");
  step("");
  step("Rotating? Two steps, and the FIRST is the one that lasts:");
  step(`  1. ${cliCommand("keygen instance --retire <the old seed>")} — append the pair it prints`);
  step("     to INSTANCE_SIGNING_KEY_HISTORY. That list is permanent and public-only.");
  step("  2. Move the old seed to INSTANCE_SIGNING_KEY_PREV for the changeover, then delete it.");
  step("Unlike VISA_SECRET_PREV we never sign with either — their public keys stay published");
  step("so receipts signed before the rotation still verify. _PREV holds ONE generation, so");
  step("history is what keeps the receipts from the rotation before this one checkable.");
  step("Publish the new key, wait one JWKS max-age window, then start signing with it.");
}

function rootUsage(command) {
  fail(`Usage: ${cliCommand(command)}`);
  process.exitCode = 2;
}

async function keygenInstanceRoot(rest, opts) {
  if (rest.length !== 1 || Object.keys(opts).some((key) => key !== "yesPrintSecret") ||
      (opts.yesPrintSecret !== undefined && opts.yesPrintSecret !== true)) {
    return rootUsage("keygen instance-root [--yes-print-secret]");
  }
  if (!process.stdout.isTTY && opts.yesPrintSecret !== true) {
    throw new Error("Standard output is not a terminal. Pass --yes-print-secret only if you can keep the output private.");
  }
  const { generateRootKey } = await import("../cli/pq-root.mjs");
  const { seed, root, thumbprint } = generateRootKey();
  ok("Generated an SLH-DSA-SHA2-128s instance root key.");
  step("This offline key names your instance root. Save this secret seed in your password manager.");
  step("It is printed once. Keep it offline and never put it in Vercel.");
  console.log(`  PASSCONTROL_PQ_ROOT_SEED=${seed}`);
  console.log("");
  step("Public JWK:");
  console.log(JSON.stringify(root, null, 2));
  step(`Public thumbprint: ${thumbprint}`);
}

const isInstanceKeyUse = (use) => use === "instance" || use === "checkpoint";

async function keygenInstancePqKey(rest, opts) {
  if (rest.length !== 1 || !isInstanceKeyUse(opts.use) ||
      (opts.yesPrintSecret !== undefined && opts.yesPrintSecret !== true) ||
      (opts.emergency !== undefined && (opts.emergency !== true || opts.use !== "instance")) ||
      Object.keys(opts).some((key) => !["use", "emergency", "yesPrintSecret"].includes(key))) {
    return rootUsage("keygen instance-key --use instance|checkpoint [--emergency] [--yes-print-secret]");
  }
  if (!process.stdout.isTTY && opts.yesPrintSecret !== true) {
    throw new Error("Standard output is not a terminal. Pass --yes-print-secret only if you can keep the output private.");
  }
  const { generateInstanceKey } = await import("../cli/pq-root.mjs");
  const { seed, key, thumbprint } = generateInstanceKey(opts.use, { emergency: opts.emergency === true });
  const env = opts.emergency ? "INSTANCE_PQ_EMERGENCY_SIGNING_KEY" : opts.use === "instance" ? "INSTANCE_PQ_SIGNING_KEY" : "CHECKPOINT_SIGNING_KEY";
  ok(`Generated an ${key.alg} ${opts.use} key.`);
  step("This secret seed is printed once. Save it in your password manager.");
  console.log(`  ${env}=${seed}`);
  console.log("");
  step("Public JWK:");
  console.log(JSON.stringify(key, null, 2));
  step(`Public thumbprint: ${thumbprint}`);
}

async function keygenInstancePq(rest, opts) {
  const usage = "keygen instance-pq --issuer <origin> [--existing-root <thumbprint>] [--write-env <path>] [--yes-print-secret]";
  // Not --env-file: Node 26 reads that flag from anywhere on its command line. A
  // missing file stops node before this runs; an existing one is loaded into this
  // process's environment.
  if (opts.envFile !== undefined) {
    throw new Error("Use --write-env <path>. Node reads --env-file itself and loads that file into this command.");
  }
  if (rest.length !== 1 || typeof opts.issuer !== "string" ||
      (opts.writeEnv !== undefined && (typeof opts.writeEnv !== "string" || !opts.writeEnv.trim())) ||
      (opts.yesPrintSecret !== undefined && opts.yesPrintSecret !== true) ||
      (opts.existingRoot !== undefined && (typeof opts.existingRoot !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(opts.existingRoot))) ||
      Object.keys(opts).some((key) => !["issuer", "writeEnv", "yesPrintSecret", "existingRoot"].includes(key))) {
    return rootUsage(usage);
  }
  // --existing-root: certify new working keys with a root made earlier (Cloud's,
  // 2026-12-07). Its seed comes from PASSCONTROL_PQ_ROOT_SEED or a hidden prompt,
  // must derive the given public thumbprint, and is never printed or stored.
  const existingRoot = typeof opts.existingRoot === "string" ? opts.existingRoot : null;
  if (!existingRoot && !process.stderr.isTTY && opts.yesPrintSecret !== true) {
    throw new Error("Standard error is not a terminal. Pass --yes-print-secret only if you can keep diagnostics private.");
  }
  const { certifyInstanceKey, generateInstanceKey, generateRootKey, normalizeAnchorIssuer, rootFromSeed, verifyInstanceCert } =
    await import("../cli/pq-root.mjs");
  const issuer = normalizeAnchorIssuer(opts.issuer);
  if (!issuer || new URL(issuer).origin !== issuer) return rootUsage(usage);

  let existing_ = null;
  if (existingRoot) {
    const seed = (await anchorSeed("PASSCONTROL_PQ_ROOT_SEED", "Key ceremony cancelled.")).trim();
    let derived;
    try {
      derived = rootFromSeed(seed);
    } catch {
      throw new Error("The root seed is not a valid PassControl PQ root seed.");
    }
    if (derived.thumbprint !== existingRoot) {
      throw new Error("The root seed does not match --existing-root. Nothing was changed.");
    }
    existing_ = { seed, ...derived };
  }
  const file = path.resolve(opts.writeEnv ?? ".env.local");
  const lock = `${file}.instance-pq.lock`;
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error("The env file must be a regular file.");
    const existing = stat ? fs.readFileSync(file, "utf8") : "";
    const values = parseEnv(existing);
    const names = ["INSTANCE_PQ_SIGNING_KEY", "CHECKPOINT_SIGNING_KEY", "INSTANCE_ROOT_THUMBPRINT"];
    if ([...names, "INSTANCE_PQ_EMERGENCY_SIGNING_KEY"].some((name) => values[name] || process.env[name])) {
      throw new Error("The PQ hierarchy is already configured. This ceremony creates a new hierarchy.");
    }
    if ([values.PASSCONTROL_ISSUER, process.env.PASSCONTROL_ISSUER]
      .some(configured => configured && normalizeAnchorIssuer(configured) !== issuer)) {
      throw new Error("--issuer must match the configured PASSCONTROL_ISSUER.");
    }

    const { seed: rootSeed, root, thumbprint } = existing_ ?? generateRootKey();
    const operational = generateInstanceKey("instance");
    const checkpoint = generateInstanceKey("checkpoint");
    const nbf = Math.floor(Date.now() / 1000);
    const rows = [`('${thumbprint}', '${root.alg}', 'root', '${root.pub}', null, 0, 0)`];
    for (const [use, generated] of [["instance", operational], ["checkpoint", checkpoint]]) {
      const { key } = generated;
      const cert = certifyInstanceKey({ issuer, rootSeed, key, use, nbf });
      const result = verifyInstanceCert(cert, { issuer, rootKey: root, rootThumbprint: thumbprint, use, at: nbf });
      if (!result.ok) throw new Error("The generated certificate failed verification.");
      const { kid, exp } = result.claims;
      // All interpolated values are fixed tokens, canonical base64url/JWS or integers.
      rows.push(`('${kid}', '${key.alg}', '${use}', '${key.pub}', '${cert}', ${nbf}, ${exp})`);
    }

    const newValues = [operational.seed, checkpoint.seed, thumbprint];
    const settings = newValues.map((value, i) => `${names[i]}=${value}`);
    const separator = !existing || existing.endsWith("\n") ? "" : "\n";
    const updated = existing + separator + settings.join("\n") + "\n";
    const parsed = parseEnv(updated);
    if (names.some((name, i) => parsed[name] !== newValues[i])) {
      throw new Error("Could not add PQ settings to the env file. Check its dotenv syntax.");
    }
    // Use a private, same-directory temporary file so the existing env survives
    // a partial write and the replacement starts with mode 0600.
    const temp = fs.mkdtempSync(path.join(path.dirname(file), ".env.instance-pq-"));
    try {
      const next = path.join(temp, "env");
      fs.writeFileSync(next, updated, { mode: 0o600 });
      fs.renameSync(next, file);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }

    if (existing_) {
      process.stderr.write(`Certified both working keys with the existing root ${thumbprint}.\n`);
    } else {
      process.stderr.write("Save the offline root seed now in your password manager. It is shown once and is never stored.\n");
      process.stderr.write(`PASSCONTROL_PQ_ROOT_SEED=${rootSeed}\n`);
    }
    process.stderr.write("Apply the SQL using the database owner after migration 0120.\n");
    process.stdout.write("insert into public.instance_keys (kid, alg, use, pub, certificate, nbf, exp) values\n  " +
      rows.join(",\n  ") + ";\n");
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock);
  }
}

async function anchorSeed(name, cancelled = "Anchor creation cancelled.") {
  if (process.env[name] !== undefined) return process.env[name];
  if (!process.stdin.isTTY) {
    throw new Error(`Set ${name} in the environment or use a terminal to enter the seed with input hidden.`);
  }
  return readHiddenLine(`Paste ${name} (input hidden): `, {
    output: process.stderr,
    cancelled,
  });
}

async function certifyInstance(rest, opts) {
  const usage = "instance certify --issuer <url> --key <public-jwk-file> --use instance|checkpoint [--emergency] [--nbf <unix-seconds>] [--out <file>]";
  if (rest.length !== 1 || typeof opts.issuer !== "string" ||
      typeof opts.key !== "string" || !opts.key || !isInstanceKeyUse(opts.use) ||
      (opts.nbf !== undefined && (typeof opts.nbf !== "string" || !/^-?\d+$/.test(opts.nbf) || !Number.isSafeInteger(Number(opts.nbf)))) ||
      (opts.out !== undefined && (typeof opts.out !== "string" || !opts.out)) ||
      Object.keys(opts).some((key) => !["issuer", "key", "use", "emergency", "nbf", "out"].includes(key)) ||
      (opts.emergency !== undefined && (opts.emergency !== true || opts.use !== "instance"))) {
    return rootUsage(usage);
  }
  const { certifyInstanceKey, normalizeAnchorIssuer } = await import("../cli/pq-root.mjs");
  const issuer = normalizeAnchorIssuer(opts.issuer);
  if (!issuer) return rootUsage(usage);
  let key;
  try {
    key = JSON.parse(fs.readFileSync(opts.key, "utf8"));
  } catch {
    throw new Error("Could not read the public JWK file as JSON.");
  }
  const cert = certifyInstanceKey({
    issuer,
    rootSeed: await anchorSeed("PASSCONTROL_PQ_ROOT_SEED", "Certificate creation cancelled."),
    key,
    use: opts.use,
    emergency: opts.emergency === true,
    nbf: opts.nbf === undefined ? undefined : Number(opts.nbf),
  });
  if (opts.out) {
    try {
      fs.writeFileSync(opts.out, `${cert}\n`);
    } catch {
      throw new Error("Could not write the certificate to the output file.");
    }
  } else {
    process.stdout.write(`${cert}\n`);
  }
}

async function sealArchive(rest, opts) {
  const usage = "instance seal-archive --issuer <origin> --root <hash|null> --leaf-count <n> --cutover <unix-seconds> --ed25519-kids <kid[,kid]> --out <file>";
  const fields = ["issuer", "root", "leafCount", "cutover", "ed25519Kids", "out"];
  const integer = value => typeof value === "string" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
  if (rest.length !== 1 || Object.keys(opts).length !== fields.length ||
      fields.some(key => typeof opts[key] !== "string") || !opts.out || !instanceRootOrigin(opts.issuer) ||
      !integer(opts.leafCount) || !integer(opts.cutover)) return rootUsage(usage);
  const pin = process.env.INSTANCE_ROOT_THUMBPRINT;
  if (!pin) throw new Error("Set INSTANCE_ROOT_THUMBPRINT to the pinned public root thumbprint.");
  const { signArchiveSeal } = await import("../cli/pq-root.mjs");
  const jws = signArchiveSeal({
    issuer: opts.issuer,
    root: opts.root === "null" ? null : opts.root,
    leafCount: Number(opts.leafCount),
    cutover: Number(opts.cutover),
    ed25519Kids: opts.ed25519Kids ? opts.ed25519Kids.split(",") : [],
    pin,
    rootSeed: await anchorSeed("PASSCONTROL_PQ_ROOT_SEED", "Archive seal creation cancelled."),
  });
  fs.writeFileSync(opts.out, JSON.stringify({ jws }) + "\n", { flag: "wx" });
}

async function verifyInstanceCertificate(rest, opts) {
  const usage = "instance verify-cert <file> --root-thumbprint <thumbprint> --root-key <public-jwk-file> [--issuer <url>] [--use instance|checkpoint] [--emergency] [--at <unix-seconds>]";
  const [, file] = rest;
  if (rest.length !== 2 || !file ||
      typeof opts.rootThumbprint !== "string" ||
      Buffer.from(opts.rootThumbprint, "base64url").length !== 32 ||
      Buffer.from(opts.rootThumbprint, "base64url").toString("base64url") !== opts.rootThumbprint ||
      typeof opts.rootKey !== "string" || !opts.rootKey ||
      (opts.issuer !== undefined && typeof opts.issuer !== "string") ||
      (opts.use !== undefined && !isInstanceKeyUse(opts.use)) ||
      (opts.at !== undefined && !/^\d+$/.test(String(opts.at))) ||
      (opts.emergency !== undefined && (opts.emergency !== true || opts.use !== "instance")) ||
      Object.keys(opts).some((key) => !["rootThumbprint", "rootKey", "issuer", "use", "emergency", "at"].includes(key))) {
    return rootUsage(usage);
  }
  // Valid when? Now, unless the caller asks about another moment (an artifact's iat).
  const at = opts.at === undefined ? Math.floor(Date.now() / 1000) : Number(opts.at);
  if (!Number.isSafeInteger(at)) return rootUsage(usage);
  const { normalizeAnchorIssuer, verifyInstanceCert } = await import("../cli/pq-root.mjs");
  const issuer = opts.issuer === undefined ? undefined : normalizeAnchorIssuer(opts.issuer);
  if (issuer === null) return rootUsage(usage);
  let rootKey;
  try {
    rootKey = JSON.parse(fs.readFileSync(opts.rootKey, "utf8"));
  } catch {
    throw new Error("Could not read the instance root public JWK file as JSON.");
  }
  let cert;
  try {
    cert = fs.readFileSync(file, "utf8").trim();
  } catch {
    throw new Error("Could not read the certificate file.");
  }
  const result = verifyInstanceCert(cert, { rootKey, rootThumbprint: opts.rootThumbprint, issuer, use: opts.use, at, emergency: opts.emergency === true });
  if (!result.ok) {
    fail(`Certificate is invalid. ${result.reason}`);
    process.exitCode = 1;
    return;
  }
  ok("Certificate is valid.");
  step(`Issuer: ${result.claims.iss}`);
  step(`Use: ${result.claims.use}`);
  step(`Public thumbprint: ${result.claims.kid}`);
}

async function instanceCommand(rest, opts) {
  const [action, file] = rest;
  if (action === "seal-archive") return sealArchive(rest, opts);
  if (action === "certify") return certifyInstance(rest, opts);
  if (action === "verify-cert") return verifyInstanceCertificate(rest, opts);
  if (action === "anchor") {
    const usage = "instance anchor --issuer <url> [--out <file>] [--check-issuer]";
    if (rest.length !== 1 || typeof opts.issuer !== "string" ||
        (opts.out !== undefined && (typeof opts.out !== "string" || !opts.out)) ||
        (opts.checkIssuer !== undefined && opts.checkIssuer !== true) ||
        Object.keys(opts).some((key) => !["issuer", "out", "checkIssuer"].includes(key))) {
      return rootUsage(usage);
    }
    const { createAnchor, normalizeAnchorIssuer, verifyAnchor } = await import("../cli/pq-root.mjs");
    const issuer = normalizeAnchorIssuer(opts.issuer);
    if (!issuer) return rootUsage(usage);
    const anchor = createAnchor({
      issuer,
      rootSeed: await anchorSeed("PASSCONTROL_PQ_ROOT_SEED"),
      ed25519Seed: await anchorSeed("INSTANCE_SIGNING_KEY"),
    });
    // Self-check of what we just signed; the issuer binding is --check-issuer's job.
    const result = verifyAnchor(anchor, { offline: true });
    if (!result.ok) throw new Error(`Could not verify the generated anchor. ${result.reason}`);
    if (opts.checkIssuer) {
      const { ok: published } = await checkIssuerPublishesKey({
        issuer,
        kid: result.claims.ed25519_kid,
        // An anchor issuer may include a URL path before the JWKS suffix.
        fetch: (_url, init) => fetch(issuer + JWKS_PATH, init),
      });
      if (!published) throw new Error("Could not confirm that the issuer's JWKS publishes this Ed25519 key ID.");
    }
    const json = `${JSON.stringify(anchor, null, 2)}\n`;
    if (opts.out) {
      try {
        fs.writeFileSync(opts.out, json);
      } catch {
        throw new Error("Could not write the anchor to the output file.");
      }
    } else {
      process.stdout.write(json);
    }
    return;
  }

  if (action !== "verify-anchor" || rest.length !== 2 || !file ||
      (opts.jwks !== undefined && (typeof opts.jwks !== "string" || !opts.jwks)) ||
      (opts.offline !== undefined && opts.offline !== true) ||
      (opts.offline && opts.jwks !== undefined) ||
      Object.keys(opts).some((key) => key !== "jwks" && key !== "offline")) {
    return rootUsage("instance verify-anchor <file> [--jwks <url-or-file> | --offline]");
  }

  const { verifyAnchor } = await import("../cli/pq-root.mjs");
  let anchor;
  try {
    anchor = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    fail("Anchor is invalid. The anchor file could not be read as JSON.");
    process.exitCode = 1;
    return;
  }

  if (opts.offline) {
    const result = verifyAnchor(anchor, { offline: true });
    if (!result.ok) {
      fail(`Anchor is invalid. ${result.reason}`);
      process.exitCode = 1;
      return;
    }
    step("Both signatures verify and the anchor is internally consistent.");
    step(`This does not prove ${result.claims.iss} made it: anyone can make a consistent anchor naming any issuer.`);
    step("Run without --offline to check it against the issuer's published keys.");
    return;
  }

  // Default: the key list comes from the issuer the anchor names, unless the
  // caller supplies one (a saved copy for an offline audit, say).
  const claimed = verifyAnchor(anchor, { offline: true });
  if (!claimed.ok) {
    fail(`Anchor is invalid. ${claimed.reason}`);
    process.exitCode = 1;
    return;
  }
  const source = opts.jwks ?? claimed.claims.iss + JWKS_PATH;
  const localIssuer = loopbackInstanceOrigin(claimed.claims.iss);
  const localJwks = localIssuer !== null && source === localIssuer + JWKS_PATH;
  let jwks;
  try {
    if (/^http:\/\//i.test(source) && !localJwks) {
      fail("Anchor is invalid. Use an HTTPS JWKS URL or the loopback issuer’s own JWKS endpoint.");
      process.exitCode = 1;
      return;
    }
    if (localJwks || /^https:\/\//i.test(source)) {
      const response = await fetch(source, { redirect: "error" });
      if (!response.ok) throw new Error("JWKS request failed.");
      jwks = await response.json();
    } else {
      jwks = JSON.parse(fs.readFileSync(source, "utf8"));
    }
  } catch {
    fail(`Anchor is invalid. Could not read the issuer's key list from ${source}.`);
    process.exitCode = 1;
    return;
  }
  const result = verifyAnchor(anchor, { jwks });
  if (!result.ok) {
    fail(`Anchor is invalid. ${result.reason}`);
    process.exitCode = 1;
    return;
  }
  ok("Anchor is valid. Both signatures verify.");
  step(`The Ed25519 key is the one published at ${source}, so ${result.claims.iss} made this anchor.`);
}

function passportFileForMigration() {
  if (operatorEnv("PASSPORT_SECRET") !== undefined) {
    throw new Error(
      "PASSPORT_SECRET comes from the operator environment. Migration can remove only a tier 0 config-file key; move it into a PassControl config file first."
    );
  }

  let source = null;
  for (const candidate of config.sources) {
    if (Object.prototype.hasOwnProperty.call(candidate.values, "PASSPORT_SECRET")) source = candidate;
  }
  const secret = String(source?.values?.PASSPORT_SECRET ?? "");
  if (!source || !secret) {
    throw new Error("No tier 0 passport key was found in a PassControl config file.");
  }
  return { path: source.path, secret };
}

async function checkpointsCommand(rest, opts) {
  if (rest.length !== 1 || rest[0] !== "build") {
    throw new Error("Usage: passcontrol checkpoints build --issuer <origin> [--json]");
  }
  const rawIssuer = opts.issuer ?? operatorEnv("PASSCONTROL_ISSUER");
  const issuer = bareGatewayOrigin(rawIssuer, "--issuer");
  if (issuer.startsWith("http://") && !loopbackInstanceOrigin(rawIssuer)) {
    throw new Error("--issuer must use an exact HTTP loopback origin.");
  }
  const response = await fetch(new URL("/api/checkpoints/build", issuer), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Checkpoint build failed (HTTP ${response.status}).`);
  const { sealed } = await response.json();
  if (sealed !== null && (!Number.isSafeInteger(sealed) || sealed < 0)) {
    throw new Error("Invalid checkpoint build response.");
  }
  if (opts.json) console.log(JSON.stringify({ sealed }));
  else console.log(sealed === null ? "No checkpoint sealed." : `Sealed checkpoint ${sealed}.`);
}

async function keyCommand(rest, opts = {}) {
  const subcommand = rest[0] ?? "status";
  if (subcommand === "status") {
    if (rest.length > 1) throw new Error(`Usage: ${cliCommand("key status")}`);
    assertConfigLoaded();
    const storage = config.passportStorage;
    console.log(formatLabel("Key storage", storage.message, 14));
    console.log(formatLabel("Strict mode", config.passportKeyStrict ? "on" : "off", 14));
    if (storage.fallback) warn("The OS credential store was not used; this process is using the tier 0 file key.");
    return;
  }

  if (subcommand !== "migrate" || rest.length > 1) {
    throw new Error(`Usage: ${cliCommand("key status")}\n       ${cliCommand("key migrate")}`);
  }
  if (opts.to && opts.to !== "keychain" && opts.to !== "os") {
    throw new Error("--to supports `os` and `keychain` (the operating system credential store).");
  }
  assertConfigLoaded();
  if (config.passportStorageMarker === PASSPORT_KEY_STORAGE_OS) {
    throw new Error("This passport is already configured for tier 1 OS credential storage.");
  }
  if (!config.passportId) throw new Error("No PASSPORT_ID is configured for this passport key.");

  const file = passportFileForMigration();
  const store = createPassportCredentialStore();
  const result = migratePassportKey({
    passportId: config.passportId,
    secret: file.secret,
    store,
    removeFileSecret: () => mergeConfigFile(file.path, {
      PASSPORT_SECRET: "",
      PASSPORT_KEY_STORAGE: PASSPORT_KEY_STORAGE_OS,
    }),
  });

  if (!result.ok) {
    throw new Error(`${result.message} Key storage in use: tier 0 — file (${file.path}).`);
  }
  ok(result.message);
  step(`Removed PASSPORT_SECRET from ${file.path} only after verified readback.`);
}

async function passportCommand(rest, opts = {}) {
  const subcommand = rest[0];
  if (subcommand !== "import" || rest.length !== 1) {
    throw new Error(
      `Usage: ${cliCommand("passport import --global --gateway <origin> --id <passport-id> [--replace]")}`
    );
  }
  if (opts.global !== true) {
    throw new Error("Passport import is machine-wide for sidecar and MCP use; pass --global explicitly.");
  }
  if (typeof opts.gateway !== "string" || typeof opts.id !== "string") {
    throw new Error(
      `Usage: ${cliCommand("passport import --global --gateway <origin> --id <passport-id> [--replace]")}`
    );
  }

  const gateway = bareGatewayOrigin(opts.gateway, "--gateway");
  const passportId = opts.id.trim();
  try {
    requirePqPassportId(passportId);
  } catch (error) {
    throw new Error(error.message + shellQuotingHint(passportId));
  }

  const project = config.sources.find((source) =>
    source.type === "project" && GATEWAY_BOUND_CONFIG_KEYS.some((key) => Object.hasOwn(source.values, key))
  );
  const shellOverride = GATEWAY_BOUND_CONFIG_KEYS.find((key) => operatorEnv(key) !== undefined);
  if (project) warn(`${project.path} contains gateway-bound values and will shadow this global import.`);
  if (shellOverride) warn(`${shellOverride} comes from the shell and will shadow this global import.`);

  const target = globalConfigPath();
  const global = config.sources.find((source) => source.type === "global");
  const oldId = String(global?.values?.PASSPORT_ID ?? "").trim();
  const oldSecret = String(global?.values?.PASSPORT_SECRET ?? "").trim();
  const oldStorage = String(global?.values?.PASSPORT_KEY_STORAGE ?? "").trim();
  if ((oldId || oldSecret || oldStorage) && opts.replace !== true) {
    throw new Error(
      `A global Passport is already configured. Refusing to replace an unrecoverable key; re-run with --replace after verifying the old identity can be retired.`
    );
  }

  const secret = await readHiddenLine("Paste the Passport secret (input hidden): ");
  validatePassportRoot(passportId, secret);

  // The write/readback/commit sequence and its rollbacks live in
  // importPassportKey, which is where they can be tested: nothing in this file
  // is exported, and the store is built here with no seam, so a test of the
  // rollback would have to reach the operator's real Keychain.
  const store = createPassportCredentialStore();
  const result = importPassportKey({
    passportId,
    secret,
    store,
    oldId,
    oldStorage,
    commitConfig: () => mergeConfigFileAtomic(target, {
      PASSCONTROL_GATEWAY: gateway,
      PASSPORT_ID: passportId,
      PASSPORT_SECRET: "",
      PASSPORT_KEY_STORAGE: PASSPORT_KEY_STORAGE_OS,
    }),
  });
  // The message already carries the filesystem detail: main()'s handler prints
  // `error.message` and nothing else, so a bare `cause` would never be seen.
  if (!result.ok) throw new Error(result.message, { cause: result.cause });
  if (result.warning) warn(result.warning);
  await forgetCachedPassport(gateway, passportId);

  ok(result.message);
  step(`Global gateway: ${gateway}`);
  step("The private key was verified and never written to the config file or command line.");
}

async function openDashboard(opts = {}) {
  let parsed;
  try {
    parsed = new URL(config.gateway);
  } catch {
    throw new Error(`Invalid PASSCONTROL_GATEWAY URL: ${config.gateway}`);
  }
  const url = parsed.protocol === "http:" && LOCAL_DASHBOARD_HOSTS.has(parsed.hostname)
    ? (await startDashboard({ ...opts, dashboardTarget: parseLocalDashboard(config.gateway) })).url
    : config.gateway;
  openUrl(url);
}

/**
 * Open a URL in the operator's browser. Nothing else.
 *
 * Extracted from openDashboard because openDashboard is NOT a URL opener: for a
 * localhost gateway it routes through startDashboard, which is
 * `ensureAppRoot({ clone: true })`. Any new caller that reached for the obvious
 * function would have put a self-host `git clone` on the Cloud path — and
 * tests/cli-cloud-path-no-clone.test.ts could not have seen it, because that
 * guard pins DIRECT cloning callers and startDashboard is legitimately one.
 *
 * So this is the safe half, with no stack logic attached.
 * tests/cli-login-shape.test.ts pins both that it exists and that openDashboard
 * still delegates to it — a second hand-rolled spawn would pass the first check
 * and quietly lose the degradation below.
 */
function openUrl(url) {
  const platform = process.platform;
  const command =
    platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  // A headless box, a container, or a machine with no handler: say the URL out
  // loud rather than appearing to hang.
  child.on("error", () => step(`Open this URL: ${url}`));
  child.unref();
  ok(`opening ${url}`);
}

// ── Workspace snapshots ─────────────────────────────────────────────────────
// A recovery snapshot is CONFIGURATION, not a backup: it carries agents, their
// scopes, budgets, policies and failover order, and deliberately carries no
// secret value at all. What it cannot restore is stated in the file itself,
// under `exclusions`, because this is the artifact someone opens at the worst
// possible moment.

// lib/control/body.ts caps every control-plane request at 64 KiB, and it is not
// raised for one route. Checking here means a large fleet is told what to do
// instead of being handed a bare 413 by the server.
const IMPORT_BODY_LIMIT = 64 * 1024;

// Wide enough for "Skipped (already exist)", the longest label below. formatLabel
// pads to the width and does not truncate, so a short width silently glues the
// value onto the colon.
const REPORT_LABEL_WIDTH = 26;

// A passport public key is unique across the whole instance, not per workspace,
// because the gateway identifies an agent BY that key. So importing a file into
// a second workspace on the SAME instance refuses every agent still held by the
// first — which is correct, and is not what a restore looks like. A restore
// goes into a fresh instance, where the passports are free.
const IMPORT_REASONS = {
  passport_registered_elsewhere:
    "its passport is already registered on this instance. Nothing was created for it. " +
    "Passports are unique per instance, so this file restores into a FRESH deployment, " +
    "not alongside the workspace it came from.",
  policy_malformed: "its policy could not be parsed, and creating it without one would leave it unrestricted.",
  policy_shadow_malformed: "its shadow policy could not be parsed.",
  unknown_status: "it records a status this version does not recognise.",
  account_limit_reached:
    "this account has reached its agent limit. Nothing was created for it. Revoke agents you no longer use, " +
    "or ask the operator for a higher limit, then import again: agents already created are skipped.",
};

async function exportCommand(opts = {}) {
  const snapshot = await api("GET", "/workspace/export");
  const body = JSON.stringify(snapshot, null, 2);
  const target = typeof opts.out === "string" ? opts.out : null;
  if (!target) {
    console.log(body);
    return;
  }
  fs.writeFileSync(target, `${body}\n`, { mode: 0o600 });
  ok(`Wrote ${snapshot.workspace.agents.length} agents to ${target}`);
  console.log(`\n${heading("Not in this file")}`);
  for (const line of snapshot.exclusions) console.log(`  • ${line}`);
}

async function importCommand(rest = [], opts = {}) {
  const file = rest[0];
  if (!file) throw new Error(`Usage: ${cliPrefix()} import <file> [--confirm IMPORT]`);

  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Could not read ${file} as JSON: ${error.message}`);
  }
  if (snapshot?.format !== "passcontrol-export") {
    throw new Error(`${file} is not a PassControl workspace export.`);
  }
  // A file from a LATER schema may describe fields this CLI would silently drop.
  // Refusing is the honest move: a partial restore that reports success is the
  // failure this whole feature exists to prevent.
  if (Number(snapshot.version) > WORKSPACE_IMPORT_MAX_VERSION) {
    throw new Error(
      `${file} uses export format v${snapshot.version}; this CLI understands up to ` +
        `v${WORKSPACE_IMPORT_MAX_VERSION}. Upgrade PassControl and try again.`
    );
  }

  // The envelope, before anything is planned or sent.
  //
  // This used to be `snapshot.workspace?.agents ?? []`, which turns a truncated
  // file into an empty fleet: the API plans nothing, `every()` over an empty
  // plan is true, the report says `complete: true`, and the CLI prints "Nothing
  // to create." and exits 0. A damaged snapshot restored no fleet at all and
  // every surface reported success (T4-03). A MISSING agents collection is
  // corruption; an EMPTY one is a workspace that genuinely has no agents and
  // still imports fine.
  //
  // The server validates this independently — it has to, since anyone can curl
  // it — but the operator holding the damaged file is here, so this is where the
  // message can name the file and say what is wrong with it.
  if (!Array.isArray(snapshot.workspace?.agents)) {
    throw new Error(
      `${file} has no "workspace.agents" array. That is a truncated or damaged export, ` +
        `not an empty workspace — importing it would restore nothing and report success. ` +
        `Re-export from the source deployment.`
    );
  }

  // Only what the import writes goes on the wire. Provider mappings, break-glass
  // grants, the exclusions prose and the display settings stay on disk — they
  // are not importable, so sending them would spend the size budget on bytes the
  // server ignores.
  const agents = snapshot.workspace.agents;
  const payload = { agents, ownership: snapshot.workspace?.ownership ?? null };
  const size = Buffer.byteLength(JSON.stringify(payload));
  if (size > IMPORT_BODY_LIMIT) {
    throw new Error(
      `This snapshot holds ${agents.length} agents (${Math.ceil(size / 1024)} KiB) and the import ` +
        `API accepts ${IMPORT_BODY_LIMIT / 1024} KiB per request. Split the "agents" array across ` +
        `several files and import them one at a time — importing is additive, so the parts combine.`
    );
  }

  const preview = await api("POST", "/workspace/import?dry_run=true", payload);
  printImportReport(preview, { preview: true });
  printPassportReattachmentReport(preview, [], { preview: true });

  // After 0107 an export + import is how a held, keyless agent gets its passport back, and
  // every agent in such a file already exists: "nothing to create" is not "nothing to do".
  const toReattach = Array.isArray(preview.passports_to_reattach) ? preview.passports_to_reattach.length : 0;
  // Nor is "nothing to re-attach": an agent already back with its passport may still be
  // missing revoked links the file carries, and only the apply writes them (round 4c).
  const carriesLinks = agents.some((a) => Array.isArray(a?.delegation_revocations) && a.delegation_revocations.length > 0);
  if (preview.agents.create === 0 && toReattach === 0 && !carriesLinks) {
    ok(noAgentCreateMessage(preview.agents));
    return;
  }
  if (opts.confirm !== "IMPORT") {
    console.log(
      preview.agents.create > 0
        ? `\nNothing has been written. Re-run with \`--confirm IMPORT\` to create the ` +
            `${terminalSafe(preview.agents.create)} agent(s) above.`
        : toReattach > 0
          ? `\nNothing has been written. Re-run with \`--confirm IMPORT\` to re-attach them.`
          : `\nNothing has been written. Re-run with \`--confirm IMPORT\` to restore the revoked links the file carries.`
    );
    return;
  }

  const result = await api("POST", "/workspace/import", payload);
  printImportReport(result, { preview: false });
  // The key each agent in the file had: its passport, or for an agent exported keyless (0107)
  // its note. The same rule the server's planner reads.
  const fileKeys = new Set(agents
    .map((a) => (a?.passport_pubkey == null ? a?.restored_passport_pubkey : a.passport_pubkey))
    .filter((k) => typeof k === "string"));
  const reattach = await reattachImportedPassports(result, fileKeys);
  ok(importCompletionMessage(result));
  printPassportReattachmentReport({ ...result, passports_to_reattach: reattach.entries }, reattach.results);
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function reattachImportedPassports(report, fileKeys) {
  if (!Array.isArray(report.passports_to_reattach)) return { entries: undefined, results: [] };
  // The server's list is a request, not an instruction: a hostile or broken gateway could
  // name any key this machine holds. Sign only for keys in the file the operator chose to
  // import, only for a UUID agent id, and only for a UUID account (round 4).
  const entries = report.passports_to_reattach.filter(
    (e) => e !== null && typeof e === "object" && !Array.isArray(e) && typeof e.name === "string"
  );
  const store = createPassportCredentialStore();
  const results = [];
  let account;
  for (const entry of entries) {
    if (typeof entry.id !== "string" || !UUID_SHAPE.test(entry.id) ||
        typeof entry.passport_pubkey !== "string") {
      results.push({ attached: false, code: "invalid_entry" });
      continue;
    }
    if (!fileKeys.has(entry.passport_pubkey)) {
      results.push({ attached: false, code: "not_in_file" });
      continue;
    }
    try {
      requirePqPassportId(entry.passport_pubkey);
    } catch (error) {
      results.push({ attached: false, code: error.status === 426 ? "passport_algorithm_retired" : "invalid_entry" });
      continue;
    }
    let secret = "";
    try {
      const stored = store.read(entry.passport_pubkey);
      secret = stored.ok ? stored.secret : "";
      if (!secret && config.passportId === entry.passport_pubkey) secret = config.passportSecret;
    } catch {
      // Store diagnostics may contain key material; never print them.
    }
    if (!secret) {
      results.push({ attached: false, code: "key_unavailable" });
      continue;
    }
    try {
      validatePassportRoot(entry.passport_pubkey, secret);
    } catch {
      results.push({ attached: false, code: "local_key_invalid" });
      continue;
    }
    try {
      account ??= api("GET", "/account");
      const userId = (await account)?.user_id;
      if (typeof userId !== "string" || !UUID_SHAPE.test(userId)) {
        results.push({ attached: false, code: "account_unreadable" });
        continue;
      }
      const passportProof = signPassportProof(userId, entry.passport_pubkey, secret, requireControlGateway(config));
      await api("POST", `/agents/${encodeURIComponent(entry.id)}/passport`, {
        passportPubkey: entry.passport_pubkey,
        passportProof,
      });
      results.push({ attached: true });
    } catch (error) {
      // Only the refusal code belongs in the restore report, never raw server
      // or local crypto diagnostics. A failed attachment must not hide others.
      const code = typeof error?.code === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(error.code)
        ? error.code : "attach_failed";
      results.push({ attached: false, code });
    }
  }
  return { entries, results };
}

function printPassportReattachmentReport(report, results, { preview = false } = {}) {
  const lines = passportReattachmentLines(report, results, {
    preview, dashboardOrigin: requireControlGateway(config),
  });
  if (lines.length === 0) return;
  console.log(`\n${lines[0]}`);
  for (const line of lines.slice(1)) console.log(`  • ${line}`);
}

function printImportReport(report, { preview }) {
  console.log(`\n${heading(preview ? "Dry run — nothing written yet" : "Imported")}`);
  const created = preview ? report.agents.create : report.agents.created.length;
  console.log(formatLabel(preview ? "Will create" : "Created", terminalSafe(created), REPORT_LABEL_WIDTH));
  // Every string below came from the server: made safe for a terminal before it is printed.
  if (report.agents.skipped.length > 0) {
    console.log(formatLabel("Skipped (already exist)", report.agents.skipped.map(terminalSafe).join(", "), REPORT_LABEL_WIDTH));
  }
  for (const entry of report.agents.rejected) {
    console.log(formatLabel("Refused", `${terminalSafe(entry.name)} — ${terminalSafe(IMPORT_REASONS[entry.reason] ?? entry.reason)}`, REPORT_LABEL_WIDTH));
  }
  if (Array.isArray(report.left_suspended) && report.left_suspended.length > 0) {
    console.log(formatLabel("Left stopped", `${report.left_suspended.map(terminalSafe).join(", ")} (resume on the dashboard)`, REPORT_LABEL_WIDTH));
  }
  console.log(formatLabel("Ownership", terminalSafe(report.ownership), REPORT_LABEL_WIDTH));
  console.log(`\n${heading("Not restored")}`);
  for (const line of report.not_restored) console.log(`  • ${terminalSafe(line)}`);
  // Said once, plainly: an existing agent is never touched, so a re-run is safe.
  console.log(`\nAn agent already in the workspace is left exactly as it is — import never overwrites.`);
}

function menuLocalStatus() {
  let gateway = "invalid or unavailable";
  // `host` is what the header shows and `gateway` is what the per-item "Current:"
  // lines show, so both are kept. Dropping the scheme from the header loses
  // nothing an operator needs: bareGatewayOrigin only accepts plain HTTP for a
  // loopback host, so http ⟺ loopback ⟺ the LOCAL badge already on the line.
  let host = "";
  let loopback = false;
  try {
    gateway = bareGatewayOrigin(config.gateway);
    const url = new URL(gateway);
    host = url.host;
    loopback = LOCAL_DASHBOARD_HOSTS.has(url.hostname);
  } catch {
    // Never the configured value: a rejected gateway URL can itself carry a
    // credential. "invalid" and "not configured" are different failures and the
    // operator fixes them differently, so they are not collapsed into one word.
    host = config.gateway ? "invalid" : "not configured";
  }
  const passportReady = Boolean(config.passportId && config.passportSecret);
  const controlReady = Boolean(config.apiKey);
  const source = configPathLabel(config.sources);
  const key = config.passportStorage?.message ?? `tier ${config.passportStorage?.tier ?? "unknown"}`;
  return {
    gateway,
    host,
    loopback,
    source,
    provider: `${config.provider}/${config.model}`,
    passport: passportReady ? "ready" : "missing",
    control: controlReady ? "ready" : "missing",
    key,
    app: appRootLabel(),
    current: {
      config: source,
      provider: `${config.provider}/${config.model}`,
      account: controlReady ? "control key configured" : "control key missing",
      app: appRootLabel(),
      key,
      gateway,
    },
  };
}

async function menuRemoteStatus() {
  return collectMenuRemoteStatus({
    hasApiKey: Boolean(config.apiKey),
    gatewayStatus: () => gatewayStatus(false),
    request: (pathPart, options) => api("GET", pathPart, undefined, options),
    safeText: safeHealthText,
  });
}

/**
 * Status tones for the browser header. Semantic, not decorative: a green ● is a
 * working thing, a dim ○ is an absent-but-not-broken thing, an amber ! is
 * degraded, and a red × is failed. Red appears in exactly two places in this
 * whole interface — a failed row here, and the Danger zone under the cursor —
 * which is what keeps it meaning something.
 */
const MENU_TONES = {
  ok: { glyph: "\u25cf", ink: accent },
  idle: { glyph: "\u25cb", ink: muted },
  warn: { glyph: "!", ink: amber },
  bad: { glyph: "\u00d7", ink: alarm },
};
const MENU_LABEL_WIDTH = 10;
const MENU_STATE_WIDTH = 16;

/**
 * Fit a cell to its column, with an ellipsis when it does not.
 *
 * The state column has to hold whatever `collectMenuRemoteStatus` produces, and
 * two of its values are already longer than the column: "100+ agents (partial)"
 * on a fleet of a hundred, and any account email past sixteen characters. An
 * overlong cell does not wrap, it pushes that row's tail right of every other
 * row's and the table stops being a table. Truncating loses the end of one
 * value; not truncating loses the alignment of all of them.
 */
function menuCell(text, width) {
  const value = String(text ?? "");
  // A truncated cell still ends in a space. Filling the column edge to edge
  // ran the ellipsis straight into the next column — "…write key" reads as one
  // mangled word rather than as two cells, which is the exact failure the
  // truncation is here to prevent.
  if (value.length <= width - 1) return value.padEnd(width);
  return `${value.slice(0, width - 2)}\u2026 `;
}

function menuRow(tone, label, state, tail = "") {
  const { glyph, ink } = MENU_TONES[tone];
  // Pad the RAW strings, then colour them. padEnd counts escape bytes, so
  // colouring first pushes every later column right by the width of an
  // invisible sequence — and because only some rows are coloured, the table
  // would jitter as the cursor moved. Every padEnd here is on plain text.
  const head = `  ${ink(glyph)} ${menuCell(label, MENU_LABEL_WIDTH)}`;
  if (!tail) return `${head}${ink(state)}`;
  return `${head}${ink(menuCell(state, MENU_STATE_WIDTH))}${muted(tail)}`;
}

/**
 * Shorten a gatewayStatus label to one word, with the tone it deserves.
 *
 * The HTTP code in that label is real information, but it belongs in
 * `passcontrol status`, not on a line the operator reads fifty times a day.
 * "not authenticated" maps to "not checked" rather than to a failure on
 * purpose: with no control key the menu never probes the gateway at all, so its
 * health is unknown rather than bad — and the Account row directly below is the
 * one that should explain why.
 */
function gatewayTone(label) {
  const text = String(label ?? "");
  if (text.startsWith("online")) return ["ok", "online"];
  if (text.startsWith("unhealthy")) return ["warn", "unhealthy"];
  if (text === "not authenticated" || text === "not checked") return ["idle", "not checked"];
  if (text === "invalid configuration") return ["bad", "misconfigured"];
  return ["bad", "unreachable"];
}

/**
 * Where the passport private key resolves from, as a tone and two short cells.
 *
 * The tail never carries the file path, only the word "file". The path is in
 * `passcontrol key status` and in `passcontrol status`; on the front door it is
 * an implementation detail wide enough to push the row off the screen.
 */
function keyTone(storage) {
  if (storage?.fallback) return ["warn", "file fallback", "the OS store was unavailable"];
  if (storage?.available !== true) return ["idle", "not configured", ""];
  if (storage?.tier === 1) return ["ok", "ready", String(storage.source ?? "OS store")];
  // Tier 0 is a config file or the operator's environment; saying "file" for a
  // key that came from PASSPORT_SECRET sends them looking for a file to clean up.
  return ["ok", "ready", storage?.source === "environment variable" ? "env var" : "file"];
}

/**
 * `PassControl <version>` on the left, a LOCAL/REMOTE badge at the right margin.
 *
 * The badge comes from the same loopback set the stack commands use, so LOCAL
 * means exactly what `passcontrol start` means by it. REMOTE rather than CLOUD:
 * a self-hosted gateway on a LAN address or a company domain is neither local
 * nor Cloud, and only one of those two words stays true for it. On a non-TTY
 * `columns` is undefined, so the badge falls back to two spaces instead of
 * padding a piped line out to a width nobody is watching.
 */
function menuTitle(local) {
  const badge = local.loopback ? "LOCAL" : "REMOTE";
  const plain = `PassControl ${CLI_VERSION}`;
  const painted = `${heading("PassControl")} ${muted(CLI_VERSION)}`;
  const gap = (Number(process.stdout.columns) || 0) - plain.length - badge.length - 1;
  return gap > 2 ? `${painted}${" ".repeat(gap)}${muted(badge)}` : `${painted}  ${muted(badge)}`;
}

/**
 * The browser header: a glyph table, not a status dump.
 *
 * It answers three questions and stops — is PassControl alive, what is it
 * pointed at, and is anything wrong. The configuration path, the HTTP status
 * code, the storage tier number and the redacted identifiers that used to sit
 * here are all one keystroke away in `passcontrol status`. A front door has to
 * be readable at a glance, and a detail that is always on screen stops reading
 * as a detail.
 *
 * THE TABLE IS A FIXED HEIGHT FOR A GIVEN INSTALL, and that is a layout
 * requirement rather than a nicety. The four control-plane reads land about a
 * second after the first frame; if the rows they fill did not exist until then,
 * the whole menu below would shift down under the reader's eyes just as they
 * were choosing. So Account and Fleet are drawn as "checking…" while the reads
 * are in flight and as "unavailable" when they fail — same rows, same height,
 * only the words change. `remote` has four states and each renders: `null` in
 * flight, `false` on the static non-TTY path that makes no requests at all,
 * `{unavailable:true}` for failed reads, and an object for the answer.
 *
 * The one row that appears and disappears is the kill switch, and only into the
 * gap at the bottom: it is drawn when armed, which is an emergency worth a line
 * and a colour, and omitted when clear, which is the state that should take up
 * no room. Six rows is the ceiling, and the whole top level fits an 80x24
 * terminal with it.
 */
function menuHeader(local, remote) {
  const pending = remote === null;
  const staticOnly = remote === false;
  const broken = Boolean(remote) && remote !== true && remote.unavailable === true;
  const live = !pending && !staticOnly && !broken ? remote : null;
  const rows = [];

  if (pending) rows.push(menuRow("idle", "Gateway", "checking\u2026", local.host));
  else if (staticOnly) rows.push(menuRow("idle", "Gateway", "not checked", local.host));
  else if (broken) rows.push(menuRow("bad", "Gateway", "unreachable", local.host));
  else {
    const [tone, state] = gatewayTone(live.gateway);
    rows.push(menuRow(tone, "Gateway", state, local.host));
  }

  rows.push(local.passport === "ready"
    ? menuRow("ok", "Provider", "ready", local.provider)
    : menuRow("idle", "Provider", "no passport", local.provider));

  const [tone, state, tail] = keyTone(config.passportStorage);
  rows.push(menuRow(tone, "Key", state, tail));

  // Everything below is a control-plane fact, so the static path ends here
  // rather than printing rows of "unknown" it never tried to look up. So does
  // an install with no control key: "no control key" on the Account row is the
  // whole explanation, and two more rows repeating it would be noise.
  if (staticOnly) return [menuTitle(local), ...rows].join("\n");
  if (local.control === "missing") {
    rows.push(menuRow("idle", "Account", "no control key"));
    return [menuTitle(local), ...rows].join("\n");
  }

  if (pending) rows.push(menuRow("idle", "Account", "checking\u2026"));
  else if (!live || live.account === "unavailable") rows.push(menuRow("idle", "Account", "unavailable"));
  else if (live.account === null) rows.push(menuRow("idle", "Account", "not served here"));
  else {
    const [email, scope = ""] = String(live.account).split(" \u00b7 ");
    rows.push(menuRow("ok", "Account", email, scope));
  }

  if (pending) rows.push(menuRow("idle", "Fleet", "checking\u2026"));
  else if (live && live.fleet !== "unavailable") {
    const [size, ...rest] = String(live.fleet).split(" \u00b7 ");
    rows.push(menuRow("ok", "Fleet", size, rest.join(" \u00b7 ")));
  } else rows.push(menuRow("idle", "Fleet", "unavailable"));

  // Armed, the kill switch is the reason every call in the workspace is
  // failing, and it must not read as another grey line in a table. Clear, it is
  // the absence of an alarm and takes no row at all — `passcontrol kill` and
  // `passcontrol status` both still report it in full.
  if (live && String(live.kill).includes("armed")) {
    rows.push(menuRow("bad", "Kill", "ARMED", live.kill));
  }

  return [menuTitle(local), ...rows].join("\n");
}

async function chooseMenuOption(question, options) {
  console.log(`\n${heading(question)}`);
  options.forEach((option, index) => console.log(`  ${index + 1}. ${option.label}`));
  const answer = await promptLine("Choose a number, or q to cancel: ", "q");
  if (String(answer).toLowerCase() === "q") return null;
  const index = Number(answer) - 1;
  return Number.isInteger(index) && options[index] ? options[index] : null;
}

async function eligibleAgent(status) {
  const agents = await api("GET", controlPath("/agents", { status, limit: 100 }), undefined, { timeoutMs: 1200 });
  if (!Array.isArray(agents) || agents.length === 0) {
    step(`No ${status} agents are eligible.`);
    return null;
  }
  return chooseMenuOption(
    status === "active" ? "Suspend an active agent" : "Resume a suspended agent",
    agents.map((agent) => ({ value: agent.id, label: `${safeHealthText(agent.name, "unnamed")} · ${String(agent.id).slice(0, 8)}…` }))
  );
}

async function guideMenuChoice(chosen) {
  switch (chosen.guide) {
    case "integration": {
      const picked = await chooseMenuOption("Preview an integration", INTEGRATIONS.map((value) => ({ value, label: value })));
      return picked ? integrationPreviewArgv(picked.value) : null; // Preview only: never append --write.
    }
    case "logs": {
      const agents = await api("GET", "/agents?limit=100", undefined, { timeoutMs: 1200 });
      const agent = await chooseMenuOption("Logs: agent", [
        { value: "", label: "All agents" },
        ...(Array.isArray(agents) ? agents.map((row) => ({ value: row.id, label: `${safeHealthText(row.name, "unnamed")} · ${String(row.id).slice(0, 8)}…` })) : []),
      ]);
      if (!agent) return null;
      const callClass = await chooseMenuOption("Logs: call class", ["all", "inference", "housekeeping"].map((value) => ({ value, label: value })));
      if (!callClass) return null;
      const status = await promptLine("Optional status filter (Enter for all): ", "");
      const limit = await chooseMenuOption("Logs: limit", [20, 50, 100].map((value) => ({ value, label: String(value) })));
      if (!limit) return null;
      return logsArgv({ agentId: agent.value, callClass: callClass.value, status, limit: limit.value });
    }
    case "verify-receipt":
    case "verify-token": {
      const type = chosen.guide === "verify-token" ? "token" : "receipt";
      const artifact = await promptLine(`${type === "token" ? "Token" : "Receipt"}: `, "");
      if (!artifact) return null;
      const issuer = await promptLine("Trusted issuer (https origin): ", process.env.PASSCONTROL_ISSUER || "");
      if (!issuer) return null;
      const audience = type === "token" ? await promptLine("Expected token audience: ", "") : "";
      if (type === "token" && !audience) return null;
      return verificationArgv({ type, artifact, issuer, audience });
    }
    case "suspend":
    case "resume": {
      const suspend = chosen.guide === "suspend";
      const picked = await eligibleAgent(suspend ? "active" : "suspended");
      if (!picked) return null;
      const confirmed = await confirmYes(`${suspend ? "Suspend" : "Resume"} ${picked.label}? [y/N] `, { default: false });
      return confirmed ? agentStateArgv({ suspend, id: picked.value }) : null;
    }
    case "kill": {
      const state = await api("GET", "/kill-switch", undefined, { timeoutMs: 1200 });
      if (state.armed) {
        const confirmed = await confirmYes("Disable the tenant kill switch? [y/N] ", { default: false });
        return killSwitchArgv({ armed: true, confirmed });
      }
      const typed = await promptLine("Type ARM to enable the tenant kill switch: ", "");
      return killSwitchArgv({ armed: false, typed });
    }
    case "key-migrate": {
      const confirmed = await confirmYes("Move the file key into the OS credential store? [y/N] ", { default: false });
      return confirmed ? ["key", "migrate"] : null;
    }
    default:
      return [...chosen.run];
  }
}

async function pauseForSettings() {
  const answer = await promptLine("\nPress Enter to return to Settings, or q to quit: ", "");
  return String(answer).toLowerCase() !== "q";
}

/** Drive one in-memory settings session; no arguments, artifacts, or secrets are retained. */
/**
 * What this machine can actually do, for the groups that ask.
 *
 * `localStack` is true when a PassControl checkout resolves — the surrounding
 * repo, `PASSCONTROL_APP_ROOT`, or a remembered one. An install from npm has
 * none of those, and on that machine the Local stack commands would all fail
 * and `setup` would be an unsolicited invitation to run the server yourself.
 *
 * A THROW counts as true, not false. `resolveAppRootSource` only throws when
 * `PASSCONTROL_APP_ROOT` is set to something that is not a checkout — which is
 * an operator who has deliberately pointed at a local deployment and got the
 * path wrong. Hiding the group would take away `doctor`'s neighbours from
 * exactly the person trying to fix it. Absence of a checkout is the signal;
 * a broken pointer is a self-hoster with a typo.
 */
function menuCapabilities() {
  try {
    return { localStack: resolveAppRootSource() !== null };
  } catch {
    return { localStack: true };
  }
}

async function settingsCommand() {
  const local = menuLocalStatus();
  const staticHeader = menuHeader(local, false);
  const capabilities = menuCapabilities();
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    printStatic((text) => process.stdout.write(text), {
      header: staticHeader,
      groups: availableGroups(capabilities),
    });
    return;
  }

  let recentIds = [];
  for (;;) {
    const chosen = await browse({
      header: (remote) => menuHeader(local, remote),
      context: local.current,
      recentIds,
      status: menuRemoteStatus(),
      capabilities,
    });
    if (!chosen) return;

    let argv;
    if (chosen.guide) {
      // A guide only GATHERS input — its first act is a control-plane read, and
      // nothing has been written when that read fails. So the failure costs the
      // answer, not the session. Without this the error escapes settingsCommand
      // entirely and main()'s top-level catch calls process.exit(1) from inside
      // the menu: picking "Governed call logs" with the gateway down ended the
      // whole session with a bare "fetch failed". Unlike the run below, this
      // catch is NOT gated on returnToMenu — no command has run yet, so there is
      // no half-finished write for the session to end on.
      try {
        argv = await guideMenuChoice(chosen);
      } catch (error) {
        fail(error.message);
        if (!(await pauseForSettings())) return;
        continue;
      }
    } else if (chosen.needsArgs) {
      console.log(`\n  ${heading("Command template — nothing was run:")}\n\n    passcontrol ${chosen.detail}\n`);
      if (!(await pauseForSettings())) return;
      continue;
    } else argv = [...chosen.run];
    if (!argv) continue;

    console.log(`\n  ${heading("Running:")} passcontrol ${argv.join(" ")}\n`);
    try {
      await main(argv, { skipUpdate: true });
    } catch (error) {
      if (!chosen.returnToMenu) throw error;
      fail(error.message);
    } finally {
      // One approval covers one command, not the rest of the menu session (review C-01).
      await releaseWriteKey();
    }
    recentIds = updateRecents(recentIds, chosen);
    if (!chosen.returnToMenu || !(await pauseForSettings())) return;
  }
}

async function main(argv = process.argv.slice(2), runtime = {}) {
  const { opts, rest } = parseArgv(argv);
  const [command, ...commandRest] = rest;
  writeContext.command = commandLabel(rest);

  // First, before the update check or anything else that could print or wait:
  // Claude Code shows this command's whole stdout as its status line, runs it
  // after every assistant message, and cancels a run that is still going.
  if (command === "statusline") {
    console.log(await statuslineCommand(opts));
    return;
  }

  // Codex's hook relay (cli/codex-hooks.mjs), before the update check for the same
  // reason: on a prompt, everything it prints becomes context for the model. It
  // prints its answer or nothing, and exits 0 whatever happens.
  if (command === "codex-hook") {
    let input = "";
    try {
      for await (const chunk of process.stdin) input += chunk;
      const port = sidecarPort(opts);
      const out = await runCodexHook({ input, port, sidecarKey: sidecarKeyForPort(port) });
      if (out) process.stdout.write(`${out}\n`);
    } catch {
      // Nothing: a hook that cannot run lets Codex go ahead, as a failed hook would.
    }
    return;
  }

  // Also before the update check: a full-screen board owns the terminal from its
  // first frame, and the check's cache would be the one file `watch` ever wrote.
  if (command === "watch" && !opts.help) {
    process.exit(await runWatch({ port: sidecarPort(opts), sidecarKey: sidecarKeyForPort(sidecarPort(opts)) }));
  }

  // These ceremonies can run offline and write artifacts directly to stdout.
  if (!opts.help && !opts.version) {
    if (command === "keygen" && commandRest[0] === "instance-pq") return keygenInstancePq(commandRest, opts);
    if (command === "keygen" && commandRest[0] === "instance-root") return keygenInstanceRoot(commandRest, opts);
    if (command === "keygen" && commandRest[0] === "instance-key") return keygenInstancePqKey(commandRest, opts);
    if (command === "instance") return instanceCommand(commandRest, opts);
    if (command === "checkpoints") return checkpointsCommand(commandRest, opts);
  }

  // Started here and awaited at the very end, so the registry lookup overlaps
  // the command instead of being tacked onto the exit. On anything that touches
  // the network — which is most of this CLI — it costs nothing measurable, and
  // it can never turn a registry outage into a slow `passcontrol call`.
  // .catch() rather than try/catch: an unhandled rejection from a background
  // nicety must not take down a command that already did its job.
  const updateNotice = runtime.skipUpdate || !announcesAfter(command) ? Promise.resolve(null) : checkForUpdate({
    current: CLI_VERSION,
    json: Boolean(opts.json),
  }).catch(() => null);
  const announceUpdate = async () => {
    const notice = await updateNotice;
    if (notice) console.log(`\n${notice}`);
  };

  if (opts.help || command === "help") {
    const target = command === "help" ? commandRest[0] : command;
    console.log(target === "agent" || target === "fleet" ? agentUsage() : usage());
    return;
  }
  if (opts.version || command === "version") {
    await versionCommand({ json: Boolean(opts.json) });
    await announceUpdate();
    return;
  }

  // Bare `passcontrol` opens the browser for a human at a terminal, and keeps
  // printing status for everything else. The TTY guard is what makes this safe
  // to change: scripts, CI and `cli/mcp/gateway.mjs` all reach the old
  // behaviour, because none of them is a terminal. `--json` and `--no-network`
  // are explicit requests for the status output and win over the menu.
  if (command === undefined && !opts.json && !opts.noNetwork && process.stdin.isTTY && process.stdout.isTTY) {
    await settingsCommand();
    await announceUpdate();
    return;
  }

  switch (command) {
    case "settings":
    case "menu": {
      await settingsCommand();
      break;
    }
    case undefined:
    case "status":
      await printCockpit({ noNetwork: Boolean(opts.noNetwork), json: Boolean(opts.json) });
      break;
    case "login":
      // openUrl, never openDashboard: the latter routes a localhost gateway
      // through startDashboard, which clones the self-host repo.
      await loginCommand(opts, { openUrl, promptLine, confirmYes });
      break;
    case "logout":
      await logoutCommand(opts, { confirmYes });
      break;
    case "init":
      await initCommand(opts);
      break;
    case "doctor":
      await doctorCommand(opts);
      break;
    case "selftest": {
      const proof = await proveConfiguredPassport();
      if (!proof.visa || (!proof.call && proof.reason !== "demo_unavailable")) process.exitCode = 1;
      break;
    }
    case "start":
      await startLocalCommand(opts);
      break;
    case "stop":
      await stopCommand(opts);
      break;
    case "restart":
      await restartLocalCommand(opts);
      break;
    case "local-logs":
      await localLogsCommand(opts);
      break;
    case "reset":
      await resetLocalStack(opts);
      break;
    case "update":
      await updateCommand(opts);
      break;
    case "setup":
      await setupLocal(opts);
      break;
    case "unlink":
      unlinkCommand();
      break;
    case "call":
      await callCommand(commandRest, opts);
      break;
    case "try":
      // Removed, not silently dropped. `passcontrol try` is named in the help
      // text and README of every published release up to this one, so somebody
      // is following a page that still lists it. `Unknown command "try"` reads
      // as a broken install; this reads as a changelog.
      //
      // CLI_VERSION, never a typed literal — tests/site-metadata.test.ts exists
      // because advertised version strings drift the moment they are hand-written.
      throw new Error(
        `\`passcontrol try\` was removed in ${CLI_VERSION}.\n` +
          "  `passcontrol login` now does the same thing with YOUR agent rather than a\n" +
          "  shared demo one: a governed call and a signed receipt you can verify."
      );
    case "profile":
      profileCommand(commandRest, opts);
      break;
    case "sidecar":
      await sidecarCommand(commandRest, opts);
      break;
    case "mcp":
      await mcpCommand(opts);
      break;
    case "env":
      printAgentPreset(commandRest[0] || "generic", opts);
      break;
    case "configure":
      await configureCommand(commandRest, opts);
      break;
    case "agent":
    case "fleet":
      await agentCommand(commandRest, opts);
      break;
    case "spend":
      await spendCommand(opts);
      break;
    case "audit":
      await auditCommand(opts);
      break;
    case "logs":
      await logsCommand(opts);
      break;
    case "statements":
      await statementsCommand(opts);
      break;
    case "sessions":
      await sessionsCommand(opts);
      break;
    case "seal":
      await sealCommand(commandRest, opts);
      break;
    case "memory": {
      // Idea 13. Shows only; the decision is the owner's, on the agent's page.
      if (commandRest[0] !== "review") throw new Error("Usage: passcontrol memory review [--port 8788] [--codex]");
      const port = Number(opts.port ?? process.env.SIDECAR_PORT ?? 8788);
      await memoryReviewCommand({ sidecarUrl: process.env.PASSCONTROL_SIDECAR_URL || `http://127.0.0.1:${port}`, sidecarKey: sidecarKeyForPort(port), client: opts.codex ? "codex" : "claude-code" });
      break;
    }
    case "kill":
      await killCommand(commandRest);
      break;
    case "export":
      await exportCommand(opts);
      break;
    case "import":
      await importCommand(commandRest, opts);
      break;
    case "open":
      await openDashboard(opts);
      break;
    case "keygen":
      await keygenCommand(commandRest, opts);
      break;
    case "passport":
      await passportCommand(commandRest, opts);
      break;
    case "key":
      await keyCommand(commandRest, opts);
      break;
    case "verify":
      await verifyCommand(commandRest, opts);
      break;
    default:
      throw new Error(`Unknown command "${command}". Run \`passcontrol help\`.`);
  }
  // Only on success. A notice printed under a failure buries the error.
  await announceUpdate();
}

/**
 * After every command, whatever its outcome (review C-01): give back a one-command
 * write key if one was approved, and say so once if the key stored in a config file
 * turned out to have write scope (a login from before this release).
 */
async function afterCommand() {
  await releaseWriteKey();
}

main().then(afterCommand, async (error) => {
  await afterCommand().catch(() => undefined);
  fail(error.message);
  process.exit(1);
});
