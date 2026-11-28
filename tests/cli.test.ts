import { createHmac } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const CLI = path.join(process.cwd(), "bin/passcontrol.mjs");

// Any case that runs `setup` or `doctor --deep` shells out to the real CLI, which
// probes `docker info` under its OWN bound (checkDockerDaemon). A vitest budget
// shorter than that bound cannot pass on a machine whose Docker daemon is wedged:
// the probe is still waiting when vitest gives up, so the case goes red for a
// reason that has nothing to do with what it asserts, and reads as a real failure.
//
// That happened — a 10s budget against a 15s probe. Derived from the source rather
// than typed, so raising the probe cannot silently re-open it.
function dockerProbeTimeoutMs(source = readFileSync(CLI, "utf8")): number {
  const body = source.slice(source.indexOf("function checkDockerDaemon"));
  const declared = body.match(/timeout:\s*([0-9_]+|[A-Z_][A-Z0-9_]*)/u)?.[1];
  if (!declared) throw new Error("checkDockerDaemon declares no timeout — the derived budget would be a guess");
  // The bound may be written inline or, as now, shared through a named constant
  // so all three docker calls carry one number. Resolve either.
  const literal = /^[0-9_]+$/u.test(declared)
    ? declared
    : source.match(new RegExp(`const ${declared}\\s*=\\s*([0-9_]+)`, "u"))?.[1];
  if (!literal) throw new Error(`could not resolve the docker timeout \`${declared}\` to a number`);
  return Number(literal.replace(/_/gu, ""));
}

/**
 * Each `execFileSync("docker", ...)` call, sliced to its own closing paren by
 * balancing. A non-greedy regex stops at the first `)` it sees, which inside
 * these calls is an interpolated helper — and it then reports a bounded call as
 * unbounded because the timeout sits past that point.
 */
function dockerCalls(source: string): string[] {
  const calls: string[] = [];
  for (const match of source.matchAll(/execFileSync\(\s*"docker"/gu)) {
    let depth = 0;
    for (let i = match.index + "execFileSync".length; i < source.length; i += 1) {
      if (source[i] === "(") depth += 1;
      else if (source[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          calls.push(source.slice(match.index, i + 1));
          break;
        }
      }
    }
  }
  return calls;
}

const DOCKER_PROBE_MS = dockerProbeTimeoutMs();

/**
 * A wedged daemon makes EVERY docker call wait out its own bound, and `doctor
 * --deep` makes more than one, so budgeting for a single probe is not enough —
 * at one probe's worth this sat exactly on the boundary. Count the call sites.
 */
const DOCKER_CALL_SITES = (readFileSync(CLI, "utf8").match(/execFileSync\(\s*"docker"/gu) ?? []).length;
const DOCKER_BOUND_MS = DOCKER_PROBE_MS * Math.max(DOCKER_CALL_SITES, 1) + 15_000;

let tmp = "";

async function runCli(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const home = path.join(tmp, "home");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    NODE_ENV: "test",
    XDG_CONFIG_HOME: path.join(home, ".config"),
    // Default ON, not opt-in: without it the CLI resolves THIS repo as the local
    // stack checkout, so any test touching a stack command (`stop`, `reset`) would
    // operate on the developer's real Supabase/Redis. A test suite must never be
    // able to tear down the machine it runs on. Individual tests may override.
    PASSCONTROL_FORCE_INSTALLED: "1",
    ...opts.env,
  };
  return execFileAsync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd ?? tmp,
    env,
    timeout: 10000,
  });
}

// isRepoCheckout() demands all three of these, so a fixture missing any one of
// them makes resolveAppRoot() return null — and the *unfixed* CLI then honours
// --app-dir by falling through to the adopt branch. A partial fixture would make
// the --app-dir precedence test pass against the bug it is meant to catch.
async function makeCheckout(dir: string) {
  await fs.mkdir(path.join(dir, "scripts"), { recursive: true });
  await fs.mkdir(path.join(dir, "docker"), { recursive: true });
  await fs.writeFile(path.join(dir, "scripts", "dev-stack.sh"), "#!/bin/sh\n");
  await fs.writeFile(path.join(dir, "docker", "compose.yml"), "services: {}\n");
  await fs.writeFile(path.join(dir, "package.json"), "{}\n");
  return dir;
}

function appStatePath() {
  return path.join(tmp, "home", ".config", "passcontrol", "app.json");
}

async function saveAppRoot(dir: string) {
  await fs.mkdir(path.dirname(appStatePath()), { recursive: true });
  await fs.writeFile(appStatePath(), JSON.stringify({ path: dir, savedAt: new Date().toISOString() }));
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "passcontrol-cli-"));
  await fs.mkdir(path.join(tmp, "home"), { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("passcontrol CLI", () => {
  it("runs the styled help and status commands without ANSI when NO_COLOR is set", async () => {
    const help = await runCli(["help"], { env: { NO_COLOR: "1" } });
    const status = await runCli(["status", "--no-network"], {
      env: { NO_COLOR: "1" },
    });
    const output = `${help.stdout}\n${status.stdout}`;

    expect(output).toContain("PassControl");
    expect(output).toContain("Usage:");
    expect(output).toContain("Gateway:");
    expect(output).not.toMatch(/\x1b\[/);
  }, 10000);

  it("prints command help", async () => {
    const { stdout } = await runCli(["help"]);
    expect(stdout).toContain("passcontrol sidecar");
    expect(stdout).toContain("passcontrol start");
    expect(stdout).toContain("passcontrol stop");
    expect(stdout).toContain("passcontrol restart");
    expect(stdout).toContain("passcontrol local-logs");
    expect(stdout).toContain("passcontrol reset --local --confirm RESET");
    expect(stdout).toContain("passcontrol setup [--no-open] [--port-offset N]");
    expect(stdout).toContain("[--app-dir DIR]");
    expect(stdout).toContain("passcontrol unlink");
    expect(stdout).toContain("passcontrol configure <integration>");
    expect(stdout).toContain("passcontrol doctor [--deep] [--fix]");
    expect(stdout).toContain("passcontrol call \"hi\"");
    expect(stdout).toContain("passcontrol spend");
    expect(stdout).toContain("passcontrol agent rotate <id>");
    // Help lists every supported integration by name — see
    // cli/__tests__/integration-presets.test.mjs, which asserts the full set.
    expect(stdout).toContain("passcontrol env [integration]");
  }, 10000);

  it("shows status without network access", async () => {
    const { stdout } = await runCli(["status", "--no-network"]);
    expect(stdout).toContain("Gateway:       not checked  http://localhost:3000");
    // Every label gets a space before its value; "Key storage:tier 1" did not (2026-10-06).
    expect(stdout).not.toMatch(/^[A-Za-z ]+:\S/m);
    expect(stdout).toContain("Dashboard:     local server not checked");
    expect(stdout).toContain("Passport:      missing");
    expect(stdout).toContain("passcontrol init");
    expect(stdout).toContain("passcontrol agent create <name>");
    expect(stdout.match(/^\s+passcontrol /gm) ?? []).toHaveLength(3);
  }, 10000);

  it("emits one undecorated, secret-free JSON status value", async () => {
    const { stdout } = await runCli(["status", "--no-network", "--json"], {
      env: {
        NO_COLOR: "1",
        PASSPORT_ID: "public-passport-id",
        PASSPORT_SECRET: "private-passport-secret",
        PASSCONTROL_API_KEY: "private-control-key",
      },
    });
    const value = JSON.parse(stdout);
    expect(value.gateway).toMatchObject({ url: "http://localhost:3000", state: "not checked", healthy: null });
    expect(value.config).toMatchObject({ passport_configured: true, control_api_key_configured: true });
    expect(stdout).not.toContain("private-passport-secret");
    expect(stdout).not.toContain("private-control-key");
    expect(stdout).not.toMatch(/\x1b\[/);
  }, 10000);

  it("keeps system health authenticated, optional for status, and non-fatal in deep doctor", () => {
    const source = readFileSync(CLI, "utf8");
    const fetcher = source.slice(source.indexOf("async function fetchSystemHealth"), source.indexOf("function healthCompatibility"));
    expect(fetcher).toContain('if (!config.apiKey) return { state: "skipped" }');
    expect(fetcher).toContain('api("GET", "/system")');
    expect(fetcher).toContain('message.startsWith("403 ") ? "restricted"');
    const doctor = source.slice(source.indexOf("async function doctorCommand"), source.indexOf("async function checkInstanceSigningKey"));
    expect(doctor).toContain("printSystemHealthDiagnostic(await fetchSystemHealth())");
  });

  it("surfaces the observation time when cached system health is reported", () => {
    const source = readFileSync(CLI, "utf8");
    const formatters = source.slice(
      source.indexOf("function systemHealthLabel"),
      source.indexOf("function appConfigDir")
    );
    expect(formatters).toContain("generated_at");
    expect(formatters).toContain("observed_at");
    expect(formatters).toMatch(/Observed|observed/);
  });

  it("shows consequence-aware agent help from either help spelling", async () => {
    const direct = await runCli(["help", "agent"], { env: { NO_COLOR: "1" } });
    const flag = await runCli(["agent", "--help"], { env: { NO_COLOR: "1" } });
    for (const output of [direct.stdout, flag.stdout]) {
      expect(output).toContain("agent rotate <id> [--grace <seconds>]");
      expect(output).toContain("Only the\npublic key crosses the control API");
      expect(output).toContain("Revocation is permanent; suspension is reversible");
    }
  }, 10000);

  // This used to assert "only manages local gateways", from a guard that read the
  // ACTIVE gateway and refused when it was remote. That guard is gone, and its
  // removal is the design: local lifecycle commands now resolve their own target
  // (managedDashboardTarget) independently of the active API gateway, so there is
  // no longer a remote gateway for them to mistake for a local dashboard.
  //
  // What replaced it is narrower and asserted here — a gateway-bound value coming
  // from the SHELL is refused before any service starts, because `start` would
  // otherwise write a machine-wide config the environment then silently shadows.
  // The positive half of the new contract (a remote gateway in the config FILE is
  // simply ignored by local commands) is the test below this one.
  it("refuses a shell-supplied gateway override before touching services", async () => {
    await expect(
      runCli(["start"], {
        env: {
          PASSCONTROL_GATEWAY: "https://passcontrol.example.com",
          PASSCONTROL_FORCE_INSTALLED: "",
        },
      })
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/PASSCONTROL_GATEWAY[\s\S]*operator environment/i),
    });
  }, 10000);

  // The intent the deleted guard was protecting, restated for the design that
  // replaced it: a remote ACTIVE gateway must never become the thing `start`
  // manages. It is no longer refused — it is ignored. Reaching "Local stack is
  // not configured" for the local checkout proves the local target was resolved
  // from the checkout and not from the remote gateway in the config file.
  it("ignores a remote gateway in the config file and still targets the local checkout", async () => {
    const checkout = await makeCheckout(path.join(tmp, "remote-active"));
    const configDir = path.join(tmp, "home", ".config", "passcontrol");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, ".passcontrol"),
      "PASSCONTROL_GATEWAY=https://passcontrol.example.com\n"
    );

    await expect(
      runCli(["start", "--yes", "--app-dir", checkout], { env: { NO_COLOR: "1" } })
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/not configured[\s\S]*passcontrol setup/i),
    });
  }, 15000);

  // When the CLI is installed globally (no surrounding repo checkout), the local
  // stack lives in a cloned app dir. PASSCONTROL_FORCE_INSTALLED=1 simulates that.
  // Exercised via `start`, which hits ensureAppRoot's clone logic directly without
  // the setup prerequisite gate — so this stays deterministic on CI runners that
  // lack Docker/Supabase (the gate itself is covered by the PATH="" test below).
  it("asks to clone the app when installed globally without a checkout", async () => {
    await expect(
      runCli(["start"], { env: { PASSCONTROL_FORCE_INSTALLED: "1" } })
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/interactive terminal.*--yes|--yes.*clone/s),
    });
  }, 10000);

  it("reports a missing Docker binary before setup attempts to clone", async () => {
    await expect(
      runCli(["setup", "--no-open"], {
        env: {
          PATH: "",
          PASSCONTROL_FORCE_INSTALLED: "1",
        },
      })
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/Docker.*not installed.*install Docker Desktop/is),
    });
  }, DOCKER_BOUND_MS);

  it("lists local prerequisites in doctor --deep", async () => {
    const { stdout, stderr } = await runCli(["doctor", "--deep"]);
    const output = `${stdout}\n${stderr}`;
    expect(output).toContain("Local prerequisites");
    expect(output).toContain("Docker CLI");
    expect(output).toContain("Docker daemon");
    expect(output).toContain("Supabase CLI");
    expect(output).toContain("Node.js");
    expect(output).toContain("Local stack ports");
  }, DOCKER_BOUND_MS);

  // Found in the 2026-10-02 Cloud E2E: a CLI pointed at Cloud, with no local
  // app, was shown a failing "Local stack ports" line and told receipts were
  // disabled for want of a signing key in its shell. Neither is a Cloud user's
  // concern: there is no local stack, and the remote gateway signs receipts.
  it("skips self-host checks in doctor --deep when the gateway is remote and there is no local app", async () => {
    const { stdout, stderr } = await runCli(["doctor", "--deep"], {
      env: { PASSCONTROL_GATEWAY: "https://gateway.invalid" },
    });
    const output = `${stdout}\n${stderr}`;
    expect(output).toMatch(/Local prerequisites skipped: this CLI uses a remote gateway/);
    expect(output).not.toContain("Local stack ports");
    expect(output).not.toContain("Instance signing key not set");
    expect(output).toMatch(/Receipts are signed by the gateway/);
  }, DOCKER_BOUND_MS);

  // 1.0.0 known issue: doctor checked the stack's ports at offset 0 whatever
  // setup used, so an install made with --port-offset was reported as
  // "unavailable" (another project's ports) while status said it was online.
  // The offset is read back from supabase/config.toml, as `update` does.
  // Found by the first real `passcontrol update` (1.0.0 → 1.1.0, 2026-10-03).
  // Another stack (the developer's own checkout) held the Supabase ports, and
  // the update fast-forwarded and reinstalled before Supabase refused to start,
  // ending with "npm exited with code 1" and the dashboard stopped. Busy stack
  // ports are now refused BEFORE anything changes, with the stack named.
  it("refuses to update while another stack holds this install's ports, and changes nothing", async () => {
    const offset = 7000; // ports 61321-61327 and :10000, clear of any real stack
    const git = (cwd: string, ...args: string[]) =>
      execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd }).then((r) => r.stdout.trim());
    const bare = path.join(tmp, "public.git");
    await fs.mkdir(bare);
    await git(bare, "init", "--bare", "-b", "main");
    const install = await makeCheckout(path.join(tmp, "upd-install"));
    await fs.mkdir(path.join(install, "supabase"));
    await fs.writeFile(
      path.join(install, "supabase", "config.toml"),
      `project_id = "upd-install-${offset}"\n\n[api]\nenabled = true\nport = ${54321 + offset}\n`
    );
    await git(install, "init", "-b", "main");
    await git(install, "add", ".");
    await git(install, "commit", "-m", "first");
    const before = await git(install, "rev-parse", "HEAD");
    await git(install, "remote", "add", "origin", bare);
    await git(install, "push", "origin", "main");
    await fs.writeFile(path.join(install, "NEW.md"), "new\n");
    await git(install, "add", "NEW.md");
    await git(install, "commit", "-m", "second");
    await git(install, "push", "origin", "main");
    await git(install, "reset", "--hard", before);
    // The update only touches a clone of the public repo; a URL rewrite sends
    // its fetch to the local bare repo instead of GitHub.
    await git(install, "remote", "set-url", "origin", "https://github.com/Vertias3u/PassControl.git");
    const gitRewrite = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/Vertias3u/PassControl.git",
    };

    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(54322 + offset, "127.0.0.1", resolve));
    try {
      const failure = await runCli(["update", "--app-only", "--yes"], {
        env: {
          ...gitRewrite,
          PASSCONTROL_APP_ROOT: install,
          PASSCONTROL_GATEWAY: `http://localhost:${3000 + offset}`,
        },
      }).then(
        () => null,
        (error: { stdout?: string; stderr?: string }) => `${error.stdout ?? ""}\n${error.stderr ?? ""}`
      );
      expect(failure, "update succeeded with the stack's ports taken").not.toBeNull();
      expect(failure).toContain(String(54322 + offset));
      expect(failure).toMatch(/Nothing was changed/);
      expect(failure).not.toMatch(/stopped part way/);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
    expect(await git(install, "rev-parse", "HEAD")).toBe(before);
    await expect(fs.access(path.join(tmp, "home", ".config", "passcontrol", "update-in-progress.json"))).rejects.toThrow();
  }, DOCKER_BOUND_MS);

  it("checks the local stack at the port offset setup baked into config.toml", async () => {
    const checkout = await makeCheckout(path.join(tmp, "offset-install"));
    await fs.mkdir(path.join(checkout, "supabase"), { recursive: true });
    await fs.writeFile(
      path.join(checkout, "supabase", "config.toml"),
      'project_id = "offset-install-500"\n\n[api]\nenabled = true\nport = 54821\n'
    );
    const { stdout, stderr } = await runCli(["doctor", "--deep"], { env: { PASSCONTROL_APP_ROOT: checkout } });
    const output = `${stdout}\n${stderr}`;
    expect(output).toMatch(/Local stack ports \(offset 500\)/);
    expect(output).not.toMatch(/ports 54321\b/);
  }, DOCKER_BOUND_MS);

  it("bounds the Docker daemon probe so doctor cannot hang on a wedged Desktop socket", () => {
    const source = readFileSync(path.join(process.cwd(), "bin/passcontrol.mjs"), "utf8");
    const start = source.indexOf("function checkDockerDaemon");
    const body = source.slice(start, source.indexOf("function checkSupabaseInstalled", start));
    expect(body).toContain('execFileSync("docker", ["info"]');
    // A bound must exist — that is this test's whole point. The VALUE is pinned
    // separately (see "waits long enough for a cold daemon"), because asserting
    // an exact 2_000 here turned a tuning decision into a contract, and that
    // number was too small: it reported "not running" about a cold daemon.
    expect(body).toMatch(/timeout:\s*([0-9_]+|[A-Z_][A-Z0-9_]*)/u);
  });

  it("refuses to clone the app into a non-empty directory", async () => {
    const dir = path.join(tmp, "occupied");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "keep.txt"), "x");
    await expect(
      runCli(["start", "--yes", "--app-dir", dir], {
        env: { PASSCONTROL_FORCE_INSTALLED: "1" },
      })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("already exists and is not empty"),
    });
  }, 10000);

  // `stop` used to halt only the dashboard, leaving Supabase and Redis running —
  // so "stopping PassControl" meant three commands in two directories. It now
  // brings the whole local stack down. PASSCONTROL_FORCE_INSTALLED=1 is load-bearing
  // in these tests: without it the CLI resolves this very repo as the app root and
  // the test would shut down the developer's real Supabase stack.
  it("stops everything and reports cleanly when nothing is running", async () => {
    const { stdout } = await runCli(["stop"], {
      env: { PASSCONTROL_FORCE_INSTALLED: "1", NO_COLOR: "1" },
    });
    expect(stdout).toMatch(/dashboard/i);
    expect(stdout).toMatch(/passcontrol setup/);
  }, 10000);

  it("keeps `stop` non-destructive — volumes and backups are reset's job, not stop's", async () => {
    const src = await fs.readFile(CLI, "utf8");
    const start = src.indexOf("async function stopCommand");
    expect(start).toBeGreaterThan(-1);
    const nextFn = src.indexOf("\nasync function ", start + 1);
    const body = src.slice(start, nextFn === -1 ? undefined : nextFn);

    // `docker compose down -v` deletes the Postgres volume: provider keys in the
    // Vault, passports, and the audit log. `stop` must never reach for it.
    expect(body).not.toContain('"-v"');
    expect(body).not.toContain("--no-backup");
    expect(body).toContain("down");
  });

  it("documents stop as covering the whole stack", async () => {
    const { stdout } = await runCli(["help"], { env: { NO_COLOR: "1" } });
    const line = stdout.split("\n").find((l) => /^\s*passcontrol stop\b/.test(l)) ?? "";
    expect(line).toMatch(/stack|everything/i);
  }, 10000);

  it("points a checkout-less reset at setup instead of destroying nothing", async () => {
    await expect(
      runCli(["reset", "--local", "--confirm", "RESET"], { env: { PASSCONTROL_FORCE_INSTALLED: "1" } })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("passcontrol setup"),
    });
  }, 10000);

  it("reports the app checkout as not set up when installed globally", async () => {
    const { stdout } = await runCli(["status", "--no-network"], {
      env: { PASSCONTROL_FORCE_INSTALLED: "1" },
    });
    expect(stdout).toContain("App:");
    expect(stdout).toContain("not set up");
  }, 10000);

  it("uses PASSCONTROL_APP_ROOT as an explicit checkout override", async () => {
    const { stdout } = await runCli(["status", "--no-network"], {
      env: { PASSCONTROL_APP_ROOT: process.cwd() },
    });
    expect(stdout).toContain(`App:           ${process.cwd()}`);
  }, 10000);

  // Regression: a saved ~/.config/passcontrol/app.json used to short-circuit
  // ensureAppRoot before it ever looked at appDir, so `setup --app-dir NEW`
  // silently kept using the old checkout — the documented way to repoint the CLI
  // did nothing. The assertion that matters is the app.json write at the end.
  //
  // These two used to force the run to stop with a remote PASSCONTROL_GATEWAY.
  // That no longer works, and not because the message changed: the shell-override
  // refusal now fires BEFORE ensureAppRoot, so the save never happened and the
  // side-effect assertion below stopped being reached. `makeCheckout` writes no
  // .env.docker, so an unconfigured checkout stops startDashboard immediately
  // after the app root is resolved — same "no Docker touched" property, and with
  // no dependence on what is or is not listening on port 3000.
  it("lets --app-dir repoint the CLI away from a saved checkout", async () => {
    const stale = await makeCheckout(path.join(tmp, "stale-checkout"));
    const fresh = await makeCheckout(path.join(tmp, "fresh-checkout"));
    await saveAppRoot(stale);

    await expect(
      runCli(["start", "--yes", "--app-dir", fresh], { env: { NO_COLOR: "1" } })
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/not configured[\s\S]*passcontrol setup/i),
    });

    expect(JSON.parse(await fs.readFile(appStatePath(), "utf8")).path).toBe(fresh);
  }, 15000);

  it("prefers an explicit --app-dir over PASSCONTROL_APP_ROOT", async () => {
    const envRoot = await makeCheckout(path.join(tmp, "env-checkout"));
    const flagRoot = await makeCheckout(path.join(tmp, "flag-checkout"));

    await expect(
      runCli(["start", "--yes", "--app-dir", flagRoot], {
        env: { NO_COLOR: "1", PASSCONTROL_APP_ROOT: envRoot },
      })
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/not configured[\s\S]*passcontrol setup/i),
    });

    expect(JSON.parse(await fs.readFile(appStatePath(), "utf8")).path).toBe(flagRoot);
  }, 15000);

  it("rejects an --app-dir that is not a checkout instead of falling back to the saved one", async () => {
    const stale = await makeCheckout(path.join(tmp, "stale-checkout"));
    const notACheckout = path.join(tmp, "not-a-checkout");
    await fs.mkdir(notACheckout, { recursive: true });
    await fs.writeFile(path.join(notACheckout, "keep.txt"), "x");
    await saveAppRoot(stale);

    await expect(runCli(["start", "--yes", "--app-dir", notACheckout])).rejects.toMatchObject({
      stderr: expect.stringContaining("already exists and is not empty"),
    });

    // The stale save must survive a rejected repoint — failing to adopt is not
    // a reason to forget where the working checkout is.
    expect(JSON.parse(await fs.readFile(appStatePath(), "utf8")).path).toBe(stale);
  }, 10000);

  it("forgets the saved checkout with unlink", async () => {
    const saved = await makeCheckout(path.join(tmp, "saved-checkout"));
    await saveAppRoot(saved);

    const { stdout } = await runCli(["unlink"], { env: { NO_COLOR: "1" } });
    expect(stdout).toContain(saved);
    expect(stdout).toContain("app.json");
    await expect(fs.access(appStatePath())).rejects.toBeTruthy();

    const status = await runCli(["status", "--no-network"], { env: { NO_COLOR: "1" } });
    expect(status.stdout).toContain("not set up");
  }, 10000);

  it("reports unlink as a no-op when no checkout is saved", async () => {
    const { stdout } = await runCli(["unlink"], { env: { NO_COLOR: "1" } });
    expect(stdout).toMatch(/no saved app checkout/i);
  }, 10000);

  // readSavedAppRoot() returns null for unparseable JSON just as it does for a
  // missing file, so keying the no-op message off it would tell the user "does
  // not exist" about a file that does — and leave the only thing blocking them
  // in place. unlink must clear a corrupt state file, not step around it.
  it("clears a corrupt app.json instead of claiming there is nothing to forget", async () => {
    await fs.mkdir(path.dirname(appStatePath()), { recursive: true });
    await fs.writeFile(appStatePath(), "{ not json");

    const { stdout } = await runCli(["unlink"], { env: { NO_COLOR: "1" } });
    expect(stdout).not.toMatch(/does not exist/i);
    await expect(fs.access(appStatePath())).rejects.toBeTruthy();
  }, 10000);

  // parseArgv turns a valueless `--app-dir` into `true`; path.resolve(true) then
  // throws a raw TypeError about "the path argument", which reads as a CLI crash
  // rather than a usage mistake.
  it("rejects --app-dir with no value as a usage error", async () => {
    await expect(runCli(["start", "--yes", "--app-dir"])).rejects.toMatchObject({
      stderr: expect.stringContaining("--app-dir needs a directory path"),
    });
  }, 10000);

  // "App: /some/path" with no provenance is what made a stale saved root look
  // like a bug in the fresh install: nothing said where the path came from.
  it("shows where the app checkout path came from", async () => {
    const saved = await makeCheckout(path.join(tmp, "saved-checkout"));
    await saveAppRoot(saved);

    const { stdout } = await runCli(["status", "--no-network"], { env: { NO_COLOR: "1" } });
    expect(stdout).toContain(`App:           ${saved}`);
    expect(stdout).toMatch(/saved/i);
    expect(stdout).toContain("passcontrol unlink");
  }, 10000);

  it("marks an env-provided app checkout as coming from the environment", async () => {
    const { stdout } = await runCli(["status", "--no-network"], {
      env: { PASSCONTROL_APP_ROOT: process.cwd(), NO_COLOR: "1" },
    });
    expect(stdout).toContain(`App:           ${process.cwd()}`);
    expect(stdout).toContain("PASSCONTROL_APP_ROOT");
  }, 10000);

  // `setup`'s half of the same contract change as `start` above: the active-gateway
  // guard was replaced by a refusal of gateway-bound values supplied by the shell,
  // and it fires before the prerequisite checks so nothing is cloned or started.
  it("refuses a shell-supplied gateway override before local setup runs", async () => {
    await expect(
      runCli(["setup", "--no-open"], { env: { PASSCONTROL_GATEWAY: "https://passcontrol.example.com" } })
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/PASSCONTROL_GATEWAY[\s\S]*operator environment/i),
    });
  }, 10000);

  it("rejects an invalid local stack port offset before starting services", async () => {
    await expect(runCli(["setup", "--port-offset", "bad"])).rejects.toMatchObject({
      stderr: expect.stringContaining("--port-offset must be an integer"),
    });
  }, 10000);

  // `start` was the mirror image of the bug `stop` already fixed: stop took the
  // dashboard, Supabase and Redis down together, while start raised only the
  // dashboard. The result is worse than a plain failure — the Control Tower comes
  // back up and every page on it errors, because the Postgres it reads and the
  // Redis holding the kill switch are both still stopped, and nothing on screen
  // says so.
  describe("`start` raises the whole stack, not just the dashboard", () => {
    const source = () => fs.readFile(CLI, "utf8");
    const bodyOf = async (name: string) => {
      const src = await source();
      const from = src.indexOf(`async function ${name}`);
      expect(from).toBeGreaterThan(-1);
      const next = src.indexOf("\nasync function ", from + 1);
      return src.slice(from, next === -1 ? undefined : next);
    };

    it("documents start as covering the stack", async () => {
      const { stdout } = await runCli(["help"], { env: { NO_COLOR: "1" } });
      const lines = stdout.split("\n");
      const at = lines.findIndex((l) => /^\s*passcontrol start\b/.test(l));
      expect(at, "help should document `passcontrol start`").toBeGreaterThan(-1);
      // The entry, not one line of it: `start` grew a third flag and its usage
      // now wraps onto a continuation row, which put the flags and the sentence
      // describing them on separate lines. Both still have to be there.
      const entry = lines.slice(at, at + 2).join("\n");
      expect(entry).toMatch(/stack|everything/i);
      expect(entry).toContain("--dashboard-only");
    }, 10000);

    it("brings Supabase and Redis up before spawning the dev server", async () => {
      const body = await bodyOf("startDashboard");
      expect(body).toContain("startLocalServices()");
      // Marker is the dev-server spawn, whatever form it takes — `start` used to
      // shell out to `npm run dev:docker` and now runs scripts/dev-docker.mjs
      // directly. The assertion is the ORDER, not the invocation.
      expect(body.indexOf("startLocalServices()")).toBeLessThan(body.indexOf("dev-docker.mjs"));
    });

    it("honours --dashboard-only, the same escape hatch stop has", async () => {
      const body = await bodyOf("startDashboard");
      expect(body).toMatch(/opts\.dashboardOnly/);
    });

    it("checks the stack is configured before it starts any container", async () => {
      // Reaching Docker first would mean `start` on an unconfigured checkout
      // spends a minute booting Postgres only to then refuse to use it.
      const body = await bodyOf("startDashboard");
      expect(body.indexOf(".env.docker")).toBeLessThan(body.indexOf("startLocalServices()"));
    });

    it("does not call it a day just because the dev server is answering", async () => {
      // The whole point of the change: "the dashboard is up" is not the same
      // claim as "PassControl is up". An early return on the gateway health
      // check would leave a running Control Tower talking to a stopped Postgres
      // — exactly the state this command exists to prevent.
      const body = await bodyOf("startDashboard");
      expect(body.indexOf("startLocalServices()")).toBeLessThan(body.indexOf("already online"));
    });

    it("raises exactly what stop lowered — no migrations, no seeding, no env rewrite", async () => {
      // The tempting shortcut is `npm run dev:stack`, which also rewrites
      // .env.docker, applies every migration and seeds a dev user. Those are
      // first-run steps and they belong to `setup`; running them on every start
      // makes a routine restart a schema event.
      const body = await bodyOf("startLocalServices");
      expect(body).not.toContain("dev:stack");
      expect(body).not.toContain("seed");
      expect(body).toContain('"start", "-x", "studio"');
      expect(body).toContain('"up", "-d"');
    });

    it("never reaches for a volume-destroying compose flag", async () => {
      const body = await bodyOf("startLocalServices");
      expect(body).not.toContain('"-v"');
      expect(body).not.toContain("--no-backup");
    });

    it("starts Redis on the port .env.docker actually points at", async () => {
      // `setup --port-offset N` moves SRH. Starting compose on the default 8079
      // while the app reads 8179 gives a Redis that is up and unreachable: every
      // nonce, budget reservation and kill-switch read fails against a container
      // that looks healthy in `docker ps`.
      const body = await bodyOf("startLocalServices");
      expect(body).toContain("PASSCONTROL_SRH_PORT");
      expect(body).toContain("localRedisPort()");
      expect(body).not.toMatch(/8079/);
    });

    it("tells an unconfigured checkout to run setup instead of starting containers", async () => {
      const checkout = await makeCheckout(path.join(tmp, "unconfigured"));
      await expect(
        // No PASSCONTROL_GATEWAY: a shell-supplied one is now refused outright,
        // which would pass this test for the wrong reason. The missing
        // .env.docker stops `start` before any container command runs, and that
        // is checked before the dashboard is probed — so the result still does
        // not depend on whether the developer running the suite has a server up.
        runCli(["start", "--yes", "--app-dir", checkout], { env: { NO_COLOR: "1" } })
      ).rejects.toMatchObject({
        stderr: expect.stringMatching(/not configured[\s\S]*passcontrol setup/i),
      });
    }, 15000);
  });

  it("reports when there is no CLI-managed dashboard to stop", async () => {
    const { stdout } = await runCli(["stop"]);
    expect(stdout).toContain("No CLI-managed local dashboard is running.");
  }, 10000);

  // C7 — a recorded PID is not proof the process is still ours. After a crash
  // or a reboot the state file survives and the OS hands the PID to something
  // else; `stop` then signalled that process's whole group (taskkill /T on
  // Windows). The state now records the supervisor's script, and the PID is
  // trusted only while its command line still names it.
  it.skipIf(process.platform === "win32")(
    "does not stop an unrelated process that reused the recorded PID, and clears the stale state",
    async () => {
      const stranger = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        const dir = path.join(tmp, "home", ".config", "passcontrol");
        await fs.mkdir(dir, { recursive: true });
        const statePath = path.join(dir, "local-dashboard.json");
        await fs.writeFile(
          statePath,
          JSON.stringify({ pid: stranger.pid, gateway: "http://localhost:39999", port: 39999, logPath: "x", startedAt: "2026-09-01T00:00:00Z" })
        );
        const { stdout } = await runCli(["stop", "--dashboard-only"]);
        expect(alive(stranger.pid!)).toBe(true);
        expect(stdout).toMatch(/No CLI-managed local dashboard is running/);
        await expect(fs.stat(statePath)).rejects.toThrow();
      } finally {
        try {
          process.kill(-stranger.pid!, "SIGKILL");
        } catch {
          // already gone
        }
      }
    },
    15000
  );

  it.skipIf(process.platform === "win32")(
    "still stops a recorded supervisor whose command line names its script",
    async () => {
      const script = path.join(tmp, "scripts", "dev-docker.mjs");
      const ours = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", script], { detached: true, stdio: "ignore" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const dir = path.join(tmp, "home", ".config", "passcontrol");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "local-dashboard.json"),
        JSON.stringify({ pid: ours.pid, script, gateway: "http://localhost:39998", port: 39998, logPath: "x", startedAt: "2026-09-26T00:00:00Z" })
      );
      const exited = new Promise((resolve) => ours.once("exit", resolve));
      const { stdout } = await runCli(["stop", "--dashboard-only"]);
      expect(stdout).toContain(`stopped CLI-managed dashboard (PID ${ours.pid})`);
      await exited;
    },
    15000
  );

  it("prints the local dashboard log without needing a control-plane API key", async () => {
    const logDir = path.join(tmp, "home", ".config", "passcontrol");
    await fs.mkdir(logDir, { recursive: true });
    await fs.writeFile(path.join(logDir, "local-dashboard.log"), "dashboard started\n");

    const { stdout } = await runCli(["local-logs"]);
    expect(stdout).toContain("dashboard started");
  }, 10000);

  it("refuses a local reset without the explicit confirmation token", async () => {
    await expect(runCli(["reset", "--local"])).rejects.toMatchObject({
      stderr: expect.stringContaining("refuses to delete local data"),
    });
  }, 10000);

  it("loads nearest .passcontrol and lets env vars win", async () => {
    await fs.mkdir(path.join(tmp, "project", "nested"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, "project", ".passcontrol"),
      [
        "PASSCONTROL_GATEWAY=http://from-file.test",
        "PASSPORT_ID=file-passport-id",
        "PASSPORT_SECRET=file-passport-secret",
        "PASSCONTROL_API_KEY=pc_filekey123456",
        "PROVIDER=openai",
        "MODEL=file-model",
        "",
      ].join("\n")
    );

    const { stdout } = await runCli(["status", "--no-network"], {
      cwd: path.join(tmp, "project", "nested"),
      env: {
        PASSCONTROL_GATEWAY: "http://from-env.test",
        MODEL: "env-model",
      },
    });

    expect(stdout).toContain("Gateway:       not checked  http://from-env.test");
    expect(stdout).toContain("Provider:      openai");
    expect(stdout).toContain("Model:         env-model");
    expect(stdout).toContain("Passport:      configured");
    expect(stdout).toContain(path.join(tmp, "project", ".passcontrol"));
  }, 10000);

  it("fails call clearly when no passport is configured", async () => {
    await expect(runCli(["call", "hi"])).rejects.toMatchObject({
      stderr: expect.stringContaining("No passport configured."),
    });
  }, 10000);

  it("prints sidecar env presets for OpenHands", async () => {
    const { stdout } = await runCli(["env", "openhands", "--provider", "anthropic", "--model", "claude-haiku-4-5"]);
    expect(stdout).toContain("passcontrol sidecar");
    expect(stdout).toContain("export LLM_BASE_URL='http://127.0.0.1:8788/api/v1/anthropic'");
    // Review C-03: the API key is the sidecar's own key, derived from the passport.
    // This test's machine has none, so it says so instead of printing a placeholder
    // the sidecar would refuse.
    expect(stdout).toContain("export LLM_API_KEY='run-passcontrol-login-first'");
    expect(stdout).toMatch(/No passport on this machine yet[\s\S]*passcontrol login/);
    expect(stdout).not.toContain("LLM_API_KEY='passcontrol'");
    expect(stdout).toContain("export LLM_MODEL='anthropic/claude-haiku-4-5'");
  }, 10000);

  it("previews an Aider configuration without writing it", async () => {
    const secret = Buffer.alloc(32, 7).toString("base64url");
    await fs.writeFile(path.join(tmp, ".passcontrol"), `PASSPORT_ID=test-passport\nPASSPORT_SECRET=${secret}\n`);
    const expected = `pcs_${createHmac("sha256", secret).update("passcontrol-sidecar-local-v1").digest("base64url")}`;
    const { stdout, stderr } = await runCli(["configure", "aider", "--provider", "anthropic", "--model", "claude-haiku-4-5"]);
    expect(stdout).toContain("Preview: .aider.conf.yml");
    expect(stdout).toContain(`openai-api-key: ${expected.slice(0, 8)}…`);
    expect(stdout + stderr).not.toContain(expected);
    expect(stdout).toContain("openai-api-base: http://127.0.0.1:8788/api/v1/anthropic");
    await expect(fs.access(path.join(tmp, ".aider.conf.yml"))).rejects.toBeTruthy();
  }, 10000);

  it("writes an Aider configuration only with --write", async () => {
    const secret = Buffer.alloc(32, 7).toString("base64url");
    await fs.writeFile(path.join(tmp, ".passcontrol"), `PASSPORT_ID=test-passport\nPASSPORT_SECRET=${secret}\n`);
    const { stdout, stderr } = await runCli(["configure", "aider", "--write"]);
    const file = await fs.readFile(path.join(tmp, ".aider.conf.yml"), "utf8");
    expect(file).toContain("Generated by PassControl");
    const expected = `pcs_${createHmac("sha256", secret).update("passcontrol-sidecar-local-v1").digest("base64url")}`;
    expect(file).toContain(`openai-api-key: ${expected}`);
    expect(stdout + stderr).not.toContain(expected);
    expect((await fs.stat(path.join(tmp, ".aider.conf.yml"))).mode & 0o777).toBe(0o600);
    expect(file).toContain("This file contains no provider API key.");
  }, 10000);

  it("fails read commands clearly when no control API key is configured", async () => {
    await expect(runCli(["spend"])).rejects.toMatchObject({
      stderr: expect.stringContaining("No control-plane API key configured."),
    });
  }, 10000);
});

// `passcontrol setup` is the first command a new user runs, and its Docker probe
// decides whether onboarding proceeds. The probe is bounded on purpose — Docker
// Desktop can leave its socket present while the engine is wedged, and a
// diagnostic must not hang forever. But the bound was 2s, which a COLD daemon
// exceeds routinely: it turned the public repo's `local-smoke` CI job red on an
// ubuntu runner that had Docker available the whole time, reporting "not
// running" about a daemon that was merely starting.
//
// So the probe must stay bounded AND stay generous, and it must not describe a
// timeout as if it were a stopped daemon — those need different fixes from the
// person reading the line.
describe("the Docker daemon probe in setup/doctor", () => {
  const source = readFileSync(CLI, "utf8");

  it("bounds every docker call, not just the daemon probe", () => {
    // `doctor --deep` hung indefinitely against a wedged Docker Desktop even
    // though checkDockerDaemon was bounded: the port check ran `docker ps` with
    // no timeout at all. A socket that accepts and never answers makes any
    // unbounded docker call wait forever, so the bound has to be on all of them.
    const calls = dockerCalls(source);
    expect(calls.length, "no docker calls found — this guard would be vacuous").toBeGreaterThan(0);
    const unbounded = calls.filter((call) => !/timeout:/u.test(call));
    expect(unbounded, `docker calls with no timeout:\n${unbounded.join("\n---\n")}`).toEqual([]);
  });

  it("waits long enough for a cold daemon, while still being bounded", () => {
    // Resolves a named constant as well as an inline literal: the bound moved
    // into DOCKER_TIMEOUT_MS so all three docker calls share one number.
    const timeout = dockerProbeTimeoutMs(source);
    expect(timeout).toBeGreaterThanOrEqual(10_000);
    expect(timeout).toBeLessThanOrEqual(60_000);
  });

  it("tells a timeout apart from a daemon that is actually down", () => {
    const probe = source.slice(
      source.indexOf("function checkDockerDaemon"),
      source.indexOf("function checkSupabaseInstalled")
    );
    expect(probe).toMatch(/ETIMEDOUT|error\?\.code|\.code ===/);
    expect(probe).toMatch(/did not respond/i);
  });
});
