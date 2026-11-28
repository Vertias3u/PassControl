import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { evaluateToolRules, parseToolRules } from "../tool-rules.mjs";

const SEED = 0x3ba5c017;
const CASES = 2_400;
// No inherited Bash startup scripts, locale translations or shell functions.
const bashOptions = {
  encoding: "utf8", timeout: 15_000, // generous: thousands of spawns run beside the full suite
  env: { PATH: process.env.PATH, LC_ALL: "C", BASH_ENV: "/dev/null", ENV: "/dev/null" },
};
const probe = spawnSync("bash", ["--noprofile", "--norc", "-c", "printf bash"], bashOptions);
const unavailable = probe.error?.code === "ENOENT";
if (!unavailable && (probe.error || probe.status !== 0 || probe.stdout !== "bash")) {
  throw new Error(`Bash oracle probe failed: ${probe.error ?? probe.stderr}`);
}
if (unavailable) console.warn("Bash oracle environment skip: bash is unavailable (ENOENT)");

// Options are data, never executed by Git. The oracle independently consumes
// separate values and finds the first non-option subcommand from Bash's argv.
const valueOptions = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"];
const flagOptions = ["--no-pager", "-P", "--bare", "--literal-pathspecs", "--no-optional-locks", "--no-replace-objects"];
function isGitPush(argv) {
  return argv.some((word, start) => {
    if (word.split("/").at(-1) !== "git") return false;
    let i = start + 1;
    while (i < argv.length && argv[i].startsWith("-")) {
      i += valueOptions.includes(argv[i]) ? 2 : 1;
    }
    return argv[i] === "push";
  });
}

function generatedCases() {
  let state = SEED;
  function random(n) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  }
  const pick = (items) => items[random(items.length)];
  const transforms = [
    (s) => s,
    (s) => `'${s}'`,
    (s) => `"${s}"`,
    (s) => `$'${[...s].map((c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("")}'`,
    (s) => `$'${[...s].map((c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`).join("")}'`,
    (s) => `$"${s}"`,
    (s) => [...s].map((c) => `\\${c}`).join(""),
    (s) => [...s].join("\\\n") + "\\\n",
  ];
  function rewrite(word) {
    let result = "";
    for (let i = 0; i < word.length;) {
      const length = 1 + random(word.length - i);
      result += pick(transforms)(word.slice(i, i + length));
      i += length;
    }
    return result;
  }
  return Array.from({ length: CASES }, (_, index) => {
    const options = [];
    for (let n = random(4); n > 0; n -= 1) {
      if (random(2)) options.push(pick(flagOptions));
      else {
        const option = pick(valueOptions);
        // Include "push" as a directory/config value to exercise option arity.
        const value = pick(["push", ".", "x.y=push"]);
        if (random(2)) options.push(option, `'${value}'`);
        else options.push(`${option}=${value}`);
      }
    }
    // Literal controls go through Bash too. Record their classification without
    // requiring a particular matcher outcome (conservative matches are allowed).
    const subcommand = index % 10 === 0 ? String.raw`'pu\sh'` : rewrite("push");
    return [rewrite("git"), ...options, subcommand, "origin"].join(" ");
  });
}

describe.skipIf(unavailable)("tool rules against real Bash quote removal", () => {
  it("denies every Bash-resolved git push in a fixed-seed 2400-case corpus", () => {
    const corpus = generatedCases();
    expect(corpus).toEqual(generatedCases());
    const rules = parseToolRules({ rules: [{ tool: "Bash", command: "git push*", effect: "deny" }] });
    expect(rules.ok).toBe(true);
    let gitPush = 0;
    let denied = 0;
    const other = new Map();
    for (const [index, command] of corpus.entries()) {
      // Only Bash's printf builtin runs. Neither git nor the generated words are
      // executed; they are arguments to printf and its NUL framing preserves argv.
      const result = spawnSync("bash", ["--noprofile", "--norc", "-c", `printf '%s\\0' ${command}`], bashOptions);
      expect(result.error, `case ${index}: ${command}`).toBeUndefined();
      expect(result.status, `case ${index}: ${result.stderr}`).toBe(0);
      expect(result.stdout.endsWith("\0")).toBe(true);
      const argv = result.stdout.slice(0, -1).split("\0");
      if (isGitPush(argv)) {
        gitPush += 1;
        const verdict = evaluateToolRules(rules, { tool_name: "Bash", tool_input: { command } });
        expect(verdict.effect, `seed ${SEED}, case ${index}: ${JSON.stringify({ command, argv })}`).toBe("deny");
        denied += 1;
      } else {
        const signature = JSON.stringify([argv[0], argv.find((word) => word.includes("\\"))]);
        other.set(signature, (other.get(signature) ?? 0) + 1);
      }
    }
    expect(gitPush).toBe(CASES - CASES / 10);
    expect(denied).toBe(gitPush);
    console.info(`Bash oracle: seed=0x${SEED.toString(16)}, cases=${corpus.length}, git push=${gitPush}, denied=${denied}, other=${corpus.length - gitPush}; all Bash-resolved git push cases denied. Other argv: ${JSON.stringify([...other])}`);
  }, 60_000);
  it("checks redirections before, between and after Git argv words with real Bash printf", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tool-rules-bash-"));
    try {
      const redirects = [">out", "2>err", "0</dev/null", ">>out", "<<<word", "<>file", ">|out", "&>out", "&>>out", ">&1", "<&0", "<<EOF", "3>out", "> 'quoted target'", "2>>err"];
      const words = ["git", "-C", ".", "push", "origin"];
      const rules = parseToolRules({ rules: [{ tool: "Bash", command: "git push*", effect: "deny" }] });
      let cases = 0;
      let syntaxErrors = 0;
      for (const redirect of redirects) {
        for (let at = 0; at <= words.length; at += 1) {
          const parts = [...words];
          parts.splice(at, 0, redirect);
          const command = parts.join(" ") + (redirect === "<<EOF" ? "\nEOF\n" : "");
          // fd 9 preserves argv output even when the tested redirection replaces
          // stdout/stderr. printf runs, never Git; Bash itself removes redirects.
          const body = parts.join(" ");
          const script = `exec 9>&1; printf '%s\\0' ${body} >&9` + (redirect === "<<EOF" ? "\nEOF\n" : "");
          const result = spawnSync("bash", ["--noprofile", "--norc", "-c", script], { ...bashOptions, cwd });
          expect(result.error, command).toBeUndefined();
          // Bash 3.2 (macOS system Bash) predates &>>. Assert its real
          // syntax rejection instead of claiming an argv result or skipping.
          if (redirect === "&>>out" && result.status !== 0) {
            expect(result.status).toBe(2);
            expect(result.stderr).toContain("syntax error");
            syntaxErrors += 1;
          } else {
            expect(result.status, command + result.stderr).toBe(0);
            expect(result.stdout.split("\0").slice(0, -1), command).toEqual(words);
          }
          expect(evaluateToolRules(rules, { tool_name: "Bash", tool_input: { command } }).effect, command).toBe("deny");
          cases += 1;
        }
      }
      expect(cases).toBe(90);
      console.info(`Bash redirection oracle: cases=${cases}, argv confirmed=${cases - syntaxErrors}, syntax rejected=${syntaxErrors}, denied=${cases}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("checks prefixes, mixed assignments/redirections and Git paths with printf only", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tool-rules-prefix-"));
    const prefixes = ["", "env", "env -i A=1", "command", "exec", "nohup", "time", "nice -n 5", "timeout 5", "sudo -n", "stdbuf -oL", "env command nohup"];
    const paths = ["git", "/usr/bin/git", "./git", "../bin/git", "'/a path/'g'it'"];
    const arrangements = [
      (prefix, git) => `${prefix} ${git} --no-pager -C . push origin`,
      (prefix, git) => `>/dev/null FOO=1 ${prefix} BAR=2 ${git} -C . >out push origin`,
      (prefix, git) => `FOO=1 >out BAR=2 ${prefix} 2>err ${git} --no-pager push origin`,
    ];
    const rules = parseToolRules({ rules: [{ tool: "Bash", command: "git push*", effect: "deny" }] });
    let cases = 0;
    try {
      for (const prefix of prefixes) for (const git of paths) for (const arrange of arrangements) {
        const command = arrange(prefix, git).trim();
        // All prefixes, including sudo/exec/timeout, are printf arguments only.
        // Bash removes redirections; fd 9 preserves the resulting argv output.
        const result = spawnSync("bash", ["--noprofile", "--norc", "-c", `exec 9>&1; printf '%s\\0' ${command} >&9`], { ...bashOptions, cwd });
        expect(result.error, command).toBeUndefined();
        expect(result.status, command + result.stderr).toBe(0);
        expect(result.stdout.endsWith("\0"), command).toBe(true);
        const argv = result.stdout.slice(0, -1).split("\0");
        expect(isGitPush(argv), JSON.stringify({ command, argv })).toBe(true);
        expect(evaluateToolRules(rules, { tool_name: "Bash", tool_input: { command } }).effect, command).toBe("deny");
        cases += 1;
      }
      expect(cases).toBe(180);
      console.info(`Bash prefix/path oracle: cases=${cases}, Git push argv=${cases}, denied=${cases}; wrappers never executed`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

});
