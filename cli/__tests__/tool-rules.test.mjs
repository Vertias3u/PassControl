import { describe, expect, it } from "vitest";
import { evaluateToolRules, globMatch, parseToolRules, TOOL_RULE_LIMITS } from "../tool-rules.mjs";

const parsed = (rules, extra = {}) => {
  const out = parseToolRules({ rules, ...extra });
  if (!out?.ok) throw new Error("expected valid rules");
  return out;
};
const bash = (command) => ({ tool_name: "Bash", tool_input: { command } });

describe("globMatch", () => {
  it("treats * as any run of characters and everything else literally", () => {
    expect(globMatch("git push*", "git push --force origin main")).toBe(true);
    expect(globMatch("git push*", "git pull")).toBe(false);
    expect(globMatch("*.env", "/repo/.env")).toBe(true);
    expect(globMatch("/etc/*", "/etc/ssh/sshd_config")).toBe(true);
    expect(globMatch("a*b*c", "aXXbYYc")).toBe(true);
    expect(globMatch("a*b*c", "aXXcYYb")).toBe(false);
    expect(globMatch("rm -rf .", "rm -rf ..")).toBe(false);
    expect(globMatch("[a]?(x)", "[a]?(x)")).toBe(true);
    expect(globMatch("*", "")).toBe(true);
  });

  it("costs a native string search, never backtracking, on a long input", () => {
    const input = "a".repeat(1_000_000);
    const started = performance.now();
    expect(globMatch(`*${"a*".repeat(50)}b`, input)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("parseToolRules", () => {
  it("reads no rules as no rules", () => {
    expect(parseToolRules(null)).toEqual({ ok: true, rules: [], approvalWaitS: 120 });
  });

  it("accepts each condition on the tools it belongs to", () => {
    const out = parseToolRules({
      rules: [
        { tool: "Bash", command: "git push*", effect: "ask_owner" },
        { tool: "Write", path: "/etc/*", effect: "deny" },
        { tool: "WebFetch", domain: "*.example.com", effect: "ask" },
        { tool: "mcp__github__*", effect: "ask_owner" },
        { tool: "Task", effect: "ask" },
      ],
      approval_wait_s: 300,
    });
    expect(out).toMatchObject({ ok: true, approvalWaitS: 300 });
    expect(out.rules).toHaveLength(5);
  });

  it.each([
    ["not an object", 5],
    ["rules not a list", { rules: {} }],
    ["an unknown key", { rules: [], allow: [] }],
    ["an unknown rule key", { rules: [{ tool: "Bash", effect: "deny", why: "x" }] }],
    ["an unknown effect", { rules: [{ tool: "Bash", effect: "allow" }] }],
    ["a command on another tool", { rules: [{ tool: "Read", command: "x", effect: "deny" }] }],
    ["a path on Bash", { rules: [{ tool: "Bash", path: "/x", effect: "deny" }] }],
    ["a domain on Bash", { rules: [{ tool: "Bash", domain: "x.com", effect: "deny" }] }],
    ["two conditions", { rules: [{ tool: "Bash", command: "x", path: "/x", effect: "deny" }] }],
    ["a condition with a wildcard tool", { rules: [{ tool: "B*", command: "x", effect: "deny" }] }],
    ["a star inside a tool name", { rules: [{ tool: "mcp__*__x", effect: "deny" }] }],
    ["an empty pattern", { rules: [{ tool: "Bash", command: "", effect: "deny" }] }],
    ["a relative path pattern", { rules: [{ tool: "Write", path: "src/*", effect: "deny" }] }],
    ["a domain with a path", { rules: [{ tool: "WebFetch", domain: "x.com/a", effect: "deny" }] }],
    ["a wait too short", { rules: [], approval_wait_s: 5 }],
    ["a wait past the hook's limit", { rules: [], approval_wait_s: 541 }],
    ["too many rules", { rules: Array.from({ length: TOOL_RULE_LIMITS.rules + 1 }, () => ({ tool: "Bash", effect: "ask" })) }],
    ["a pattern too long", { rules: [{ tool: "Bash", command: "x".repeat(TOOL_RULE_LIMITS.patternLen + 1), effect: "deny" }] }],
  ])("refuses the whole document with %s", (_why, value) => {
    expect(parseToolRules(value)).toEqual({ ok: false });
  });
});

describe("evaluateToolRules", () => {
  it.each([
    "git $verb origin", 'git "${verb}" origin', '$executable push',
    'git pu${middle}sh', 'git "pu$middle"sh', 'git $"pu$middle"sh',
    'git "push', "git 'push", "git " + "\\",
  ])("treats unresolved or malformed words strictly: %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
      .toMatchObject({ effect: "deny" });
  });

  it.each([
    [String.raw`git 'pu\sh'`, String.raw`git pu\sh`],
    [String.raw`git "pu\sh"`, String.raw`git pu\sh`],
    [String.raw`git "a\$b"`, 'git a$b'],
    ['git "a\\`b"', 'git a`b'],
    [String.raw`git "a\"b"`, 'git a"b'],
    [String.raw`git "a\\b"`, String.raw`git a\b`],
    [String.raw`git '$verb'`, 'git $verb'],
    [String.raw`git \$verb`, 'git $verb'],
    [String.raw`git "pu\sh"'x'`, String.raw`git pu\shx`],
    [String.raw`git $"pu\sh"`, String.raw`git pu\sh`],
    ['git "pu\\\nsh"', 'git push'],
    [String.raw`g'it' p"u"$'\163'$"h"`, 'git push'],
    [String.raw`git -C 'a\b' status`, 'git status'],
  ])("removes quotes exactly for %s", (command, decoded) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: decoded, effect: "deny" }]), bash(command)))
      .toMatchObject({ effect: "deny" });
    if (decoded !== "git push" && !decoded.includes("`")) {
      expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
        .toEqual({ effect: null });
    }
  });

  it.each([
    String.raw`git pu\sh origin`, String.raw`git \push origin`, 'git $"push" origin',
    "git pu\\\nsh origin", String.raw`g\it push`,
  ])("denies Bash quote-removal probe %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
      .toMatchObject({ effect: "deny" });
  });

  it.each([
    "true & git push", "(git push)", "echo $(git push)", "echo `git push`",
    "FOO=1 git push", "FOO=1 BAR=two git push", "FOO='two words' git push",
    'FOO="two words" BAR=1 git push', "git  push", "git\t push",
  ])("denies the cheap Bash form %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
      .toMatchObject({ effect: "deny", subject: "git push" });
  });

  it.each(['echo "$(git push origin)"', 'echo "`git push origin`"', 'x="$(git push)"', 'git commit -m "a; git push"'])(
    "checks quoted substitutions conservatively: %s", (command) => {
      expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
        .toMatchObject({ effect: "deny" });
    }
  );

  it.each([
    String.raw`git $'push' origin`, String.raw`git $'pu\x73h' origin`, String.raw`git $'pu\163h' origin`,
    String.raw`$'g\151t' $'pu\u0073h' origin`, String.raw`git pu$'sh' origin`,
    String.raw`git $'pu\U00000073h' origin`, String.raw`git $'pu\qsh' origin`,
    String.raw`git $'pu\xZZh' origin`, String.raw`git $'pu\uD800h' origin`,
  ])("decodes ANSI-C tokens or treats unreadable subcommands strictly: %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
      .toMatchObject({ effect: "deny" });
  });

  it.each([String.raw`git $'status'`, String.raw`git -C $'a\tb' status`, String.raw`git -C $'push' status`])(
    "preserves readable ANSI-C non-push controls: %s", (command) => {
      expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
        .toEqual({ effect: null });
    }
  );

  it.each([
    [String.raw`\a`, "\x07"], [String.raw`\b`, "\b"], [String.raw`\e`, "\x1b"], [String.raw`\E`, "\x1b"],
    [String.raw`\f`, "\f"], [String.raw`\n`, "\n"], [String.raw`\r`, "\r"], [String.raw`\t`, "\t"],
    [String.raw`\v`, "\v"], [String.raw`\\`, "\\"], [String.raw`\'`, "'"], [String.raw`\"`, '"'],
    [String.raw`\?`, "?"], [String.raw`\cA`, "\x01"], [String.raw`\c?`, "\x7f"],
  ])("decodes ANSI-C escape %s before matching", (escape, decoded) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: `git a${decoded}b`, effect: "deny" }]),
      bash(`git $'a${escape}b'`))).toMatchObject({ effect: "deny" });
  });

  it("keeps the strictest rule across newly split command pieces", () => {
    const rules = parsed([
      { tool: "Bash", command: "npm test*", effect: "ask" },
      { tool: "Bash", command: "rm *", effect: "deny" },
    ]);
    expect(evaluateToolRules(rules, bash("npm test & rm -rf ~")))
      .toMatchObject({ effect: "deny", subject: "rm -rf ~" });
  });

  it.each(["npm test & rm -rf ~", "npm test; rm -rf ~"])(
    "rejects an allow document so an unmatched piece cannot ride it: %s", async (command) => {
      const document = { rules: [{ tool: "Bash", command: "npm test*", effect: "allow" }] };
      expect(parseToolRules(document)).toEqual({ ok: false });
      const { createToolGate } = await import("../tool-gate.mjs");
      const gate = createToolGate({ askOwner: async () => { throw new Error("must not ask"); } });
      const result = await gate.decide({ ...bash(command), hook_event_name: "PreToolUse" }, {
        read: { state: "ok", document }, at: Date.now(),
      }, 600);
      expect(result.hookSpecificOutput.permissionDecision).toBe("deny");
    }
  );

  describe.each(["deny", "ask_owner"])("Git re-review regressions under %s", (effect) => {
    it.each([
      "git --literal-pathspecs push origin main",
      "git --no-optional-locks push origin main",
      "git --no-replace-objects push origin main",
      "git --exec-path=/tmp push origin main",
      "git --config-env=foo.bar=PATH push origin main",
      "git -C . 'push' origin main",
      'git -C . "push" origin main',
      "'git' push",
    ])("matches the explicit push in %s", (command) => {
      expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect }]), bash(command)))
        .toMatchObject({ effect });
    });

    it("matches even a quoted literal when strictness adds friction", () => {
      // The legacy split catches quoted substitutions; its false positives are accepted.
      expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect }]),
        bash("git -C . rev-parse --sq-quote 'x;git -C . push'"))).toMatchObject({ effect });
    });
  });

  it.each(["deny", "ask_owner"])("handles option arity and token quotes under %s", (effect) => {
    const rules = parsed([{ tool: "Bash", command: "git push*", effect }]);
    for (const options of ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"]) {
      expect(evaluateToolRules(rules, bash(`git ${options} push status`))).toEqual({ effect: null });
      expect(evaluateToolRules(rules, bash(`git ${options}`))).toEqual({ effect: null });
      expect(evaluateToolRules(rules, bash(`git ${options} value push origin`))).toMatchObject({ effect });
      expect(evaluateToolRules(rules, bash(`git ${options}=value push origin`))).toMatchObject({ effect });
    }
    for (const command of [
      '"git" "push" origin', "g'it' pu'sh' origin", "git '--no-optional-locks' 'push' origin",
      "git --unknown push", "git --unknown=value --literal-pathspecs push origin",
    ]) expect(evaluateToolRules(rules, bash(command))).toMatchObject({ effect });
  });

  it.each([";", "&&", "||", "|", "&", "\n", "(", ")", "`"])(
    "checks quoted separator %s conservatively alongside real commands", (separator) => {
      const rules = parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]);
      for (const quote of separator === "`" ? ["'"] : ["'", '"']) {
        const literal = `git -C . rev-parse --sq-quote ${quote}x${separator}git -C . push${quote}`;
        // Rules only add friction: strictness wins over quoted-literal false positives.
        expect(evaluateToolRules(rules, bash(literal))).toMatchObject({ effect: "deny" });
        expect(evaluateToolRules(rules, bash(`${literal}; git -C . push`))).toMatchObject({ effect: "deny" });
      }
    }
  );

  it.each([
    ">/dev/null FOO=1 git push", "FOO=1 >x BAR=2 git push",
    "env git push", "env -i A=1 git push", "command git push",
    "exec git push", "nohup git push", "time git push", "nice -n 5 git push",
    "sudo git push", "/usr/bin/git push", "./git push",
  ])("denies a git-basename candidate anywhere in %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
      .toMatchObject({ effect: "deny" });
  });

  it.each(["echo git push", "man git push", "echo git -C . push", "git -C git push", "env git status git -C . push", "'/usr/bin/'g'it' --no-pager push"])(
    "accepts conservative candidate matches: %s", (command) => {
      expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
        .toMatchObject({ effect: "deny" });
    }
  );
  it.each(["echo 'git push'", 'env "git push"', "env /usr/bin/notgit push", "env ./git -C push status"])(
    "keeps word boundaries and option arity: %s", (command) => {
      expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
        .toEqual({ effect: null });
    }
  );

  it.each(["git -c alias.x=push x origin main"])(
    "retains the documented alias limitation: %s", (command) => {
      expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)))
        .toEqual({ effect: null });
    }
  );

  it.each([
    "-C .", "-C push", "-C 'a path'", '-C "a path"', "-C=push", "-Cpush",
    "-c alias.x=status", "-c=alias.x=status", "-calias.x=status",
    "--git-dir=.git", "--git-dir push", "--work-tree=push", "--work-tree push",
    "--namespace=push", "--namespace push", "--no-pager", "-P", "--bare",
    "-C push -c x.y=push --git-dir=.git --work-tree . --namespace=ns --no-pager -P --bare",
  ])("matches the Git subcommand after %s", (options) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(`git ${options} push origin`)))
      .toMatchObject({ effect: "deny" });
  });

  it.each([
    "git -C push status", "git --git-dir push status", "git --work-tree=push status",
    "git --namespace push status", "git -c x.y=push status", "git -C 'push' status",
    "git -C push",
  ])("does not mistake a Git option value for the subcommand: %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command))).toEqual({ effect: null });
  });

  it.each([
    ["evil.com", "evil.com."],
    ["evil.com", "EVIL.COM."],
    ["*.evil.com", "evil.com."],
    ["*.evil.com", "EVIL.COM."],
    ["*.evil.com", "sub.evil.com."],
  ])("denies trailing-dot host %s / %s", (domain, host) => {
    expect(evaluateToolRules(parsed([{ tool: "WebFetch", domain, effect: "deny" }]), {
      tool_name: "WebFetch", tool_input: { url: `https://${host}/x` },
    })).toMatchObject({ effect: "deny", subject: host.toLowerCase().slice(0, -1) });
  });

  it("keeps domain boundaries and rejects stored trailing-dot rules", () => {
    expect(evaluateToolRules(parsed([{ tool: "WebFetch", domain: "evil.com", effect: "deny" }]), {
      tool_name: "WebFetch", tool_input: { url: "https://notevil.com./x" },
    })).toEqual({ effect: null });
    expect(parseToolRules({ rules: [{ tool: "WebFetch", domain: "evil.com.", effect: "deny" }] })).toEqual({ ok: false });
  });

  it("lets through what no rule names", () => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash("git status"))).toEqual({
      effect: null,
    });
  });

  it("checks each piece of a chained command", () => {
    const rules = parsed([{ tool: "Bash", command: "git push*", effect: "ask_owner" }]);
    for (const command of ["cd repo && git push", "make; git push origin", "false || git push", "echo x | git push", "ls\ngit push"]) {
      expect(evaluateToolRules(rules, bash(command))).toMatchObject({ effect: "ask_owner", ruleIndex: 0, subject: "git push" + command.split("git push")[1] });
    }
  });

  it("lets the strictest matching rule win, whatever the order", () => {
    const rules = parsed([
      { tool: "Bash", effect: "ask" },
      { tool: "Bash", command: "rm *", effect: "deny" },
      { tool: "Bash", command: "rm -rf *", effect: "ask_owner" },
    ]);
    expect(evaluateToolRules(rules, bash("rm -rf build"))).toMatchObject({ effect: "deny", ruleIndex: 1 });
    expect(evaluateToolRules(rules, bash("ls"))).toMatchObject({ effect: "ask", ruleIndex: 0 });
  });

  it("matches a file tool on its absolute path, normalised", () => {
    const rules = parsed([{ tool: "Write", path: "/etc/*", effect: "deny" }]);
    const write = (file_path) => ({ tool_name: "Write", tool_input: { file_path, content: "x" } });
    expect(evaluateToolRules(rules, write("/etc/hosts"))).toMatchObject({ effect: "deny", subject: "/etc/hosts" });
    expect(evaluateToolRules(rules, write("/home/u/../../etc/hosts"))).toMatchObject({ effect: "deny", subject: "/etc/hosts" });
    expect(evaluateToolRules(rules, write("/home/u/./etc/hosts"))).toEqual({ effect: null });
    const win = parsed([{ tool: "Write", path: "C:/Windows/*", effect: "deny" }]);
    expect(evaluateToolRules(win, write("C:\\Windows\\system32\\x.dll"))).toMatchObject({ effect: "deny" });
  });

  it("reads NotebookEdit's notebook_path, and a search tool's path or the session's directory", () => {
    const rules = parsed([
      { tool: "NotebookEdit", path: "/secret/*", effect: "deny" },
      { tool: "Grep", path: "/secret*", effect: "deny" },
    ]);
    expect(evaluateToolRules(rules, { tool_name: "NotebookEdit", tool_input: { notebook_path: "/secret/a.ipynb" } })).toMatchObject({ effect: "deny" });
    expect(evaluateToolRules(rules, { tool_name: "Grep", tool_input: { pattern: "x" }, cwd: "/secret" })).toMatchObject({ effect: "deny" });
    expect(evaluateToolRules(rules, { tool_name: "Grep", tool_input: { pattern: "x", path: "/public" }, cwd: "/secret" })).toEqual({ effect: null });
  });

  it("matches WebFetch on the host, with *. covering the domain and its subdomains", () => {
    const rules = parsed([{ tool: "WebFetch", domain: "*.example.com", effect: "ask" }]);
    const fetch = (url) => ({ tool_name: "WebFetch", tool_input: { url, prompt: "x" } });
    expect(evaluateToolRules(rules, fetch("https://api.Example.com/x"))).toMatchObject({ effect: "ask", subject: "api.example.com" });
    expect(evaluateToolRules(rules, fetch("https://example.com/"))).toMatchObject({ effect: "ask" });
    expect(evaluateToolRules(rules, fetch("https://notexample.com/"))).toEqual({ effect: null });
    expect(evaluateToolRules(rules, fetch("https://example.com.evil.net/"))).toEqual({ effect: null });
  });

  it("names tools exactly or by a trailing *", () => {
    const rules = parsed([{ tool: "mcp__github__*", effect: "ask_owner" }]);
    expect(evaluateToolRules(rules, { tool_name: "mcp__github__create_issue", tool_input: {} })).toMatchObject({ effect: "ask_owner", subject: "mcp__github__create_issue" });
    expect(evaluateToolRules(rules, { tool_name: "mcp__gitlab__x", tool_input: {} })).toEqual({ effect: null });
  });

  it("treats input it cannot read as matching a rule that needs it, not as a pass", () => {
    const rules = parsed([
      { tool: "Bash", command: "git push*", effect: "deny" },
      { tool: "WebFetch", domain: "x.com", effect: "deny" },
    ]);
    expect(evaluateToolRules(rules, { tool_name: "Bash", tool_input: {} })).toMatchObject({ effect: "deny" });
    expect(evaluateToolRules(rules, { tool_name: "WebFetch", tool_input: { url: "not a url" } })).toMatchObject({ effect: "deny" });
  });
});

// Cloud review 2026-11-03, SC-E: macOS (APFS) and Windows (NTFS) ignore case by
// default, so `/users/NAS/.SSH/id_ed25519` opens the same file as `/Users/nas/.ssh/id_ed25519`
// and a deny written for one did not match the other. Every effect is restrictive, so
// ignoring case can only make the gate stricter, never looser.
describe("path rules on a filesystem that ignores case (SC-E)", () => {
  const rules = parsed([{ tool: "Read", path: "/Users/nas/.ssh/*", effect: "deny" }]);
  const read = (file_path) => ({ tool_name: "Read", tool_input: { file_path } });

  it.each(["/users/NAS/.SSH/id_ed25519", "/USERS/nas/.ssh/ID_ED25519", "/Users/nas/.SSH/../.ssh/id_ed25519"])(
    "denies %s on macOS and Windows",
    (file) => {
      for (const platform of ["darwin", "win32"]) {
        expect(evaluateToolRules(rules, read(file), { platform }).effect, platform).toBe("deny");
      }
    }
  );

  it("keeps Linux exact: a different case is a different file there", () => {
    expect(evaluateToolRules(rules, read("/users/NAS/.SSH/id_ed25519"), { platform: "linux" }).effect).toBeNull();
    expect(evaluateToolRules(rules, read("/Users/nas/.ssh/id_ed25519"), { platform: "linux" }).effect).toBe("deny");
  });

  it("reports the path as the agent wrote it, not lower-cased", () => {
    expect(evaluateToolRules(rules, read("/users/NAS/.SSH/key"), { platform: "darwin" }).subject).toBe("/users/NAS/.SSH/key");
  });

  it("defaults to the platform it runs on", () => {
    const hit = evaluateToolRules(rules, read("/users/NAS/.SSH/id_ed25519")).effect;
    expect(hit).toBe(process.platform === "darwin" || process.platform === "win32" ? "deny" : null);
  });
});

describe("run 4 regression probes", () => {
  it.each(["git >/dev/null push origin", "git 2>err push", "git <in push", "git --attr-source HEAD push"])("denies %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command))).toMatchObject({ effect: "deny" });
  });
});

describe("redirection and unknown option boundaries", () => {
  it.each(["git >", "git > >out status", "git <'$input' push", "git <<<word push", "git --future-option VALUE push origin", "git --future-option push origin", "git --a --b VALUE push origin"])("denies conservatively: %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command))).toMatchObject({ effect: "deny" });
  });
  it.each(["git log '>' push", "git log \\> push", "git --attr-source push status", "git --future-option=push status", "git >out log push", "git '2'>out status"])("keeps literal and known-arity precision: %s", (command) => {
    expect(evaluateToolRules(parsed([{ tool: "Bash", command: "git push*", effect: "deny" }]), bash(command)).effect).toBeNull();
  });
});
