import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateToolRules, parseToolRules } from "../tool-rules.mjs";

const probe = spawnSync("git", ["--version"], { encoding: "utf8", timeout: 2_000 });
const unavailable = probe.error?.code === "ENOENT";
if (!unavailable && (probe.error || probe.status !== 0)) throw new Error(`Git probe failed: ${probe.error ?? probe.stderr}`);
if (unavailable) console.warn("Git oracle environment skip: git is unavailable (ENOENT)");

describe.skipIf(unavailable)("tool rules against real Git global option arity", () => {
  it("discovers every local manual global and denies every reading reaching push help", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tool-rules-git-"));
    try {
      // No inherited config, startup programs, credentials, pager, or transport.
      const env = {
        PATH: process.env.PATH, HOME: cwd, LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_PAGER: "cat",
        PAGER: "cat", MANPAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "",
        RULE_ORACLE_VALUE: "false", GIT_TRACE: "1",
      };
      const run = (args, input) => {
        const result = spawnSync("git", args, { cwd, env, input, encoding: "utf8", timeout: 15_000 });
        expect(result.error, JSON.stringify(args)).toBeUndefined();
        expect(result.signal).toBeNull();
        return result;
      };
      expect(run(["init", "--quiet"]).status).toBe(0);
      const manual = run(["help", "git"]);
      expect(manual.status).toBe(0);
      // man(1) bold/underline overstrikes, with no dependency on col(1).
      const text = manual.stdout.replace(/.\x08/g, "");
      const section = text.split(/\nOPTIONS\n/)[1]?.split(/\n[A-Z][A-Z ]+\n/)[0];
      expect(section).toBeTruthy();
      const headings = section.split("\n").filter((line) => /^ {5}-/.test(line));
      const options = headings.flatMap((heading) => [...heading.matchAll(/(?:^|[ ,])(--[a-z][a-z-]*|-[A-Za-z])(?=[ ,=<\[]|$)/g)]
        .map((match) => ({ option: match[1], takesValue: heading.includes("<") })));
      expect(new Set(options.map(({ option }) => option)).size).toBe(options.length);
      expect(options.some(({ option }) => option === "-C")).toBe(true);
      expect(options.some(({ option }) => option === "--git-dir")).toBe(true);
      const baseline = run(["push", "-h"]);
      expect(baseline.status).toBe(129);
      expect(baseline.stdout + baseline.stderr).toMatch(/usage: git push/);
      const before = readdirSync(join(cwd, ".git")).sort();
      const rules = parseToolRules({ rules: [{ tool: "Bash", command: "git push*", effect: "deny" }] });
      let cases = 0;
      let reached = 0;
      const outcomes = [];
      for (const { option, takesValue } of options) {
        const value = option === "-c" ? "oracle.value=false" : option === "--config-env" ? "oracle.value=RULE_ORACLE_VALUE"
          : option === "--git-dir" ? ".git" : option === "--attr-source" ? "HEAD"
          : option === "--namespace" ? "oracle" : option === "--list-cmds" ? "main" : ".";
        const forms = [[option]];
        if (takesValue) forms.push([option, value], [option.startsWith("--") ? `${option}=${value}` : `${option}${value}`]);
        for (const form of forms) {
          const args = [...form, "push", "-h"];
          // This is the only push invocation: -h is mandatory, with no remote or
          // refspec. Git exits in help before action; all transports also disabled.
          expect(args.slice(-2)).toEqual(["push", "-h"]);
          expect(args).not.toContain("origin");
          const result = run(args);
          const output = result.stdout + result.stderr;
          const pushHelp = /usage: git push/.test(output);
          cases += 1;
          if (pushHelp) {
            reached += 1;
            expect(result.status, args.join(" ")).toBe(129);
            expect(output).toMatch(/built-in: git push -h/);
            expect(output).not.toMatch(/run_command:.*(?:receive-pack|send-pack|remote-)/);
            const command = ["git", ...form, "push", "origin"].join(" ");
            expect(evaluateToolRules(rules, { tool_name: "Bash", tool_input: { command } }).effect, command).toBe("deny");
          }
          outcomes.push({ form, status: result.status, pushHelp });
        }
      }
      expect(reached).toBeGreaterThan(10);
      expect(readdirSync(join(cwd, ".git")).sort()).toEqual(before);
      expect(readdirSync(join(cwd, ".git", "objects"))).toEqual(["info", "pack"]);
      expect(readFileSync(join(cwd, ".git", "config"), "utf8")).not.toContain("remote");
      console.info(`Git oracle: ${probe.stdout.trim()}; headings=${headings.length}, globals=${options.length}, cases=${cases}, push-help=${reached}, denied=${reached}; ${JSON.stringify(outcomes)}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 60_000);
});
