import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pqPassport } from "../../tests/support/pq-fake-gateway.mjs";
import { deriveEd25519PublicKey } from "../ed25519-signing.mjs";
import { INSTANCE_ALG, createPassCertificate, deriveKeyPair, publicKeyToJwk } from "../pq-core.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const gateway = "https://gateway.example";
const { passportId, passportSecret } = pqPassport();
const legacySeed = Buffer.alloc(32, 5);
const legacyId = Buffer.from(deriveEd25519PublicKey(legacySeed)).toString("base64url");
const legacySecret = legacySeed.toString("base64url");
const retired = /Ed25519 passports are retired.*passcontrol login/i;
const variants = [
  ["bare", passportId, passportSecret],
  ["labelled", passportId, "pc_slh1_" + passportSecret],
  ["retired", legacyId, legacySecret],
];
const hash = (origin, id) => createHash("sha256").update(`${origin}\0${id}`).digest("hex");
// A real terminal for the child, while Vitest keeps piped access to the transcript.
const ptyDriver = `
import errno, os, pty, select, sys

pid, terminal = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])

sources = [terminal, 0]
while True:
    for source in select.select(sources, [], [])[0]:
        try:
            data = os.read(source, 4096)
        except OSError as error:
            if source != terminal or error.errno != errno.EIO:
                raise
            data = b""
        if data:
            os.write(1 if source == terminal else terminal, data)
        elif source == 0:
            sources.remove(0)
        else:
            os.close(terminal)
            _, status = os.waitpid(pid, 0)
            sys.exit(os.waitstatus_to_exitcode(status))
`;

let cwd, config, passes, keys, env;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pc-pq-commands-"));
  const home = path.join(cwd, "home");
  config = path.join(home, "passcontrol", "config");
  passes = path.join(path.dirname(config), "passes");
  keys = path.join(cwd, "keys");
  fs.mkdirSync(passes, { recursive: true, mode: 0o700 });
  fs.mkdirSync(keys);
  const bin = path.join(cwd, "bin");
  fs.mkdirSync(bin);
  for (const [command, contents] of Object.entries({
    open: "exit 0",
    "xdg-open": "exit 0",
    pbcopy: "cat >/dev/null",
    security: `
case "$1" in
  add-generic-password) IFS= read -r value; IFS= read -r repeat; [ "$value" = "$repeat" ] || exit 1
    printf '%s' "$value" > "$PC_TEST_KEYS/$4" ;;
  find-generic-password) cat "$PC_TEST_KEYS/$3" 2>/dev/null || exit 44 ;;
  delete-generic-password) rm -f "$PC_TEST_KEYS/$3" ;;
esac`,
    "secret-tool": `
case "$1" in
  store) cat > "$PC_TEST_KEYS/$6" ;;
  lookup) cat "$PC_TEST_KEYS/$5" 2>/dev/null ;;
  clear) rm -f "$PC_TEST_KEYS/$5" ;;
esac`,
  })) {
    fs.writeFileSync(path.join(bin, command), "#!/bin/sh\n" + contents + "\n", { mode: 0o700 });
  }
  env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: home,
    PC_TEST_KEYS: keys, NO_COLOR: "1", NODE_ENV: "test", PASSCONTROL_NO_UPDATE_CHECK: "1",
  };
});
afterEach(() => fs.rmSync(cwd, { force: true, recursive: true }));

function writeConfig(id, secret) {
  fs.writeFileSync(config, `PASSCONTROL_GATEWAY=${gateway}\nPASSPORT_ID=${id}\nPASSPORT_SECRET=${secret}\n`);
}

function cacheFile(origin, id) {
  return path.join(passes, hash(origin, id) + ".json");
}

function makePass(ageSeconds = 0) {
  const now = Math.floor(Date.now() / 1000) - ageSeconds;
  const seed = Buffer.alloc(32, 2);
  const certificate = createPassCertificate({
    rootSeed: Buffer.from(passportSecret, "base64url"), iss: gateway,
    key: publicKeyToJwk(deriveKeyPair(INSTANCE_ALG, seed)), nbf: now, exp: now + 86400,
  });
  fs.writeFileSync(cacheFile(gateway, passportId), JSON.stringify({
    v: 1, seed: seed.toString("base64url"), certificate,
  }), { mode: 0o600 });
}

function run(args, { tty = false, input, prompt, answers = prompt ? [[prompt, input]] : [] } = {}) {
  const entry = [process.execPath, "--import", path.join(root, "tests/support/pq-cli-preload.mjs"),
    path.join(root, "bin/passcontrol.mjs"), ...args];
  const argv = tty ? ["python3", "-I", "-c", ptyDriver, ...entry] : entry;
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    let output = "";
    let cursor = 0;
    const collect = (chunk) => {
      output += String(chunk);
      const next = tty ? answers[0] : undefined;
      const offset = next ? output.indexOf(next[0], cursor) : -1;
      if (offset >= 0) {
        answers.shift();
        cursor = offset + next[0].length;
        child.stdin.write(next[1] + "\n");
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, output });
    });
    if (!tty) child.stdin.end(input === undefined ? undefined : input + "\n");
  });
}

const ttyAvailable = spawnSync("python3", ["-I", "-c", ptyDriver, process.execPath, "-e",
  "process.exit(process.stdin.isTTY && process.stdout.isTTY ? 0 : 1)"],
  { input: "", timeout: 2000 }).status === 0;
const unixStore = ["darwin", "linux"].includes(process.platform);

for (const tty of [false, true]) {
  describe.skipIf(tty && !ttyAvailable)(tty ? "PTY" : "piped commands", () => {
    it.each(variants)("doctor reports %s passport and never prints credentials", async (_, id, secret) => {
      writeConfig(id, secret);
      if (id === passportId) makePass();
      const result = await run(["doctor"], { tty });
      if (id === legacyId) expect(result.output).toMatch(retired);
      else {
        expect(result.output).toMatch(/SLH-DSA-SHA2-128s/);
        expect(result.output).toMatch(/boarding pass.*(?:23h 59m|24h 0m).*remaining/i);
      }
      expect(result.output.includes(secret)).toBe(false);
      expect(result.output).not.toContain("at file:");
    });

    it.skipIf(!unixStore).each(variants)("passport import handles %s credentials", async (_, id, secret) => {
      const result = await run(["passport", "import", "--global", "--gateway", gateway, "--id", id],
        { tty, input: secret, prompt: "(input hidden)" });
      expect(result.output.includes(secret)).toBe(false);
      if (id === legacyId) {
        expect(result.output).toMatch(retired);
        expect(fs.existsSync(config)).toBe(false);
      } else {
        expect(result.status, result.output).toBe(0);
        expect(fs.readFileSync(path.join(keys, id), "utf8") === secret).toBe(true);
        expect(fs.readFileSync(config, "utf8")).toContain("PASSPORT_KEY_STORAGE=os");
      }
    });

    it.each(variants)("logout forgets only the %s passport for its gateway", async (_, id, secret) => {
      writeConfig(id, secret);
      const own = cacheFile(gateway, id);
      const other = [cacheFile("https://other.example", id), cacheFile(gateway, pqPassport(new Uint8Array(48).fill(3)).passportId),
        path.join(passes, "unrelated.json")];
      for (const file of [own, ...other]) fs.writeFileSync(file, "fixture", { mode: 0o600 });
      const result = await run(["logout", "--keep-agent", ...(tty ? [] : ["--yes"])], {
        tty, input: "y", prompt: "Log out of this machine? [y/N]",
      });
      expect(result.status, result.output).toBe(0);
      if (id === legacyId) expect(result.output).toMatch(retired);
      expect(result.output.includes(secret)).toBe(false);
      expect(fs.existsSync(own)).toBe(id === legacyId);
      expect(other.every((file) => fs.existsSync(file))).toBe(true);
      expect(fs.readFileSync(config, "utf8")).toMatch(/^PASSPORT_ID=$/m);
    });

    it.each(variants)("login handles a previously stored %s passport", async (_, id, secret) => {
      writeConfig(id, secret);
      env.PASSCONTROL_KEY_STORAGE = "file";
      const result = await run(["login", "--new", "--gateway", gateway], {
        tty, input: "y", prompt: "Replace it? [y/N]",
      });
      if (id === legacyId) expect(result.output).toMatch(retired);
      expect(result.output.includes(secret)).toBe(false);
      expect(result.output).toContain("governed call ok");
      expect(fs.readFileSync(config, "utf8")).toMatch(/^PASSPORT_ID=slh1\.[\w-]{43}$/m);
    });
  });
}

it("login issues and uses a fresh PQ passport with piped stdin", async () => {
  env.PASSCONTROL_KEY_STORAGE = "file";
  const result = await run(["login", "--new", "--gateway", gateway]);
  expect(result.output).toContain("governed call ok");
  expect(result.output).not.toMatch(/PASSPORT_SECRET=|pc_slh1_/);
  expect(fs.readFileSync(config, "utf8")).toMatch(/^PASSPORT_ID=slh1\.[\w-]{43}$/m);
});

it("call attaches the sender proof for its PQ visa", async () => {
  writeConfig(passportId, "pc_slh1_" + passportSecret);
  const result = await run(["call", "hello"]);
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain("done - check the dashboard");
});

it.skipIf(!unixStore)("agent create reveals one labelled root or stores it in the OS credential store", async () => {
  const args = ["agent", "create", "local", "--gateway", gateway];
  env.PASSCONTROL_GATEWAY = gateway;
  env.PASSCONTROL_API_KEY = "pc_fake";
  const reveal = await run(args);
  expect(reveal.status).toBe(0);
  expect(reveal.output.match(/PASSPORT_SECRET=pc_slh1_[\w-]{64}(?![\w-])/g)).toHaveLength(1);
  const stored = await run([...args, "--write"]);
  expect(stored.status).toBe(0);
  expect(stored.output).not.toMatch(/PASSPORT_SECRET=|pc_slh1_/);
  const saved = fs.readFileSync(config, "utf8");
  const id = /^PASSPORT_ID=(slh1\.[\w-]{43})$/m.exec(saved)?.[1];
  expect(Boolean(id)).toBe(true);
  expect(fs.readFileSync(path.join(keys, id), "utf8").length).toBe(64);
});

it("selftest uses a configured boarding pass and proves the demo call", async () => {
  writeConfig(passportId, passportSecret);
  const result = await run(["selftest"]);
  expect(result.status, result.output).toBe(0);
  expect(result.output).toContain("governed call ok");
});

it("reports an older Node runtime as unsupported in the ordinary doctor command", async () => {
  env.PC_TEST_NODE_VERSION = [24, 0, 0].join(".");
  const result = await run(["doctor"]);
  expect(result.output).toMatch(/Node.js: .*unsupported.*install Node.js 26/i);
});

it.each(variants)("local activation forgets the %s passport for the previous gateway", async (_, id, secret) => {
  writeConfig(id, secret);
  const own = cacheFile(gateway, id);
  const other = cacheFile("https://other.example", id);
  for (const file of [own, other]) fs.writeFileSync(file, "fixture", { mode: 0o600 });
  const app = path.join(cwd, "app");
  fs.mkdirSync(path.join(app, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(app, "docker"), { recursive: true });
  for (const file of ["scripts/dev-stack.sh", "docker/compose.yml", "package.json", ".env.docker"]) {
    fs.writeFileSync(path.join(app, file), "{}");
  }
  const result = await run(["start", "--app-dir", app, "--dashboard-only", "--forget-active-credentials"]);
  expect(result.status, result.output).toBe(0);
  if (id === legacyId) expect(result.output).toMatch(retired);
  expect(fs.existsSync(own)).toBe(id === legacyId);
  expect(fs.existsSync(other)).toBe(true);
  expect(fs.readFileSync(config, "utf8")).toMatch(/^PASSPORT_ID=$/m);
});

it("doctor reports an expired cached boarding pass and zero time remaining", async () => {
  writeConfig(passportId, passportSecret);
  makePass(86_500);
  const result = await run(["doctor"]);
  expect(result.output).toMatch(/Cached boarding pass expired.*0m remaining/i);
});

it("configure --dedicated stores a PQ root in its named profile", async () => {
  env.PASSCONTROL_GATEWAY = gateway;
  env.PASSCONTROL_API_KEY = "pc_fake";
  env.PASSCONTROL_KEY_STORAGE = "file";
  const result = await run(["configure", "claude-code", "--dedicated", "--write"]);
  expect(result.status, result.output).toBe(0);
  expect(result.output).not.toMatch(/PASSPORT_SECRET=|pc_slh1_/);
  const profile = fs.readFileSync(path.join(path.dirname(config), "profiles", "claude-code"), "utf8");
  expect(profile).toMatch(/^PASSPORT_ID=slh1\.[\w-]{43}$/m);
  expect(/^PASSPORT_SECRET=[\w-]{64}$/m.test(profile)).toBe(true);
});

it.skipIf(!ttyAvailable).each(variants)("init accepts a %s passport and hides secret input", async (_, id, secret) => {
  env.PASSCONTROL_KEY_STORAGE = "file";
  const result = await run(["init", "--global"], { tty: true, answers: [
    ["Provider [", ""], ["Gateway URL [", gateway], ["Passport ID:", id],
    ["input hidden", secret], ["Control API key", ""], ["Model [", ""],
  ] });
  expect(result.output.includes(secret)).toBe(false);
  if (id === legacyId) {
    expect(result.output).toMatch(retired);
    expect(fs.existsSync(config)).toBe(false);
  } else {
    expect(result.status).toBe(0);
    expect(fs.readFileSync(config, "utf8").includes(`PASSPORT_SECRET=${secret}\n`)).toBe(true);
  }
});

it("logout --global clears the global pass even while a project passport is active", async () => {
  writeConfig(passportId, passportSecret);
  const projectGateway = "https://project.example";
  const project = pqPassport(new Uint8Array(48).fill(11));
  const projectFile = path.join(cwd, ".passcontrol");
  const projectConfig = `PASSCONTROL_GATEWAY=${projectGateway}\nPASSPORT_ID=${project.passportId}\nPASSPORT_SECRET=${project.passportSecret}\n`;
  fs.writeFileSync(projectFile, projectConfig);
  const globalCache = cacheFile(gateway, passportId);
  const projectCache = cacheFile(projectGateway, project.passportId);
  for (const file of [globalCache, projectCache]) fs.writeFileSync(file, "fixture", { mode: 0o600 });
  const result = await run(["logout", "--global", "--keep-agent", "--yes"]);
  expect(result.status, result.output).toBe(0);
  expect(fs.existsSync(globalCache)).toBe(false);
  expect(fs.existsSync(projectCache)).toBe(true);
  expect(fs.readFileSync(projectFile, "utf8") === projectConfig).toBe(true);
});
