// Tool rules for subscription mode (Phase 2).
//
// An agent's `tool_rules` (agents.tool_rules, migration 0085) add friction to what
// Claude Code's tools may do, from the PreToolUse hook:
//
//   { "rules": [ { "tool": "Bash", "command": "git push*", "effect": "ask_owner" },
//                { "tool": "Write", "path": "/etc/*", "effect": "deny" },
//                { "tool": "WebFetch", "domain": "*.example.com", "effect": "ask" },
//                { "tool": "mcp__github__*", "effect": "ask_owner" } ],
//     "approval_wait_s": 120 }
//
// `deny` refuses the tool, `ask` hands it to Claude Code's own terminal prompt, and
// `ask_owner` waits for the owner's yes through the gateway's approval flow. There is
// no `allow`: rules only add friction, and allowing stays Claude Code's own permission
// system. Every matching rule counts and the strictest wins, so order never matters.
//
// One file for both sides: the sidecar decides with it, and the gateway imports it to
// re-check that a tool it is asked to put to the owner really is under an `ask_owner`
// rule. The two can never disagree.
//
// Patterns are globs where `*` is any run of characters and everything else is
// literal. No regex is built from what a tenant writes, and matching is a handful of
// native substring searches, never backtracking.
//
// Honest limit: these are guard rails for the owner's own sessions, not containment.
// Bash quote removal, redirections and Git global options are recognized. Every
// decoded word with basename `git` starts a candidate, covering wrapper prefixes,
// assignments in any order and absolute/relative paths. This deliberately includes
// harmless arguments such as `echo git push` and `man git push`. A quoted literal
// `"git push"` stays one word. Unresolved words match conservatively; expansions
// are never executed. Git/shell aliases, functions, scripts, eval/sh -c strings
// and different tools can still evade command rules; their contents are not resolved.

import { normalizeHostname } from "./proxy-policy.mjs";

export const TOOL_RULE_EFFECTS = ["deny", "ask_owner", "ask"];
const STRICTNESS = { deny: 3, ask_owner: 2, ask: 1 };

export const DEFAULT_APPROVAL_WAIT_S = 120;
export const TOOL_RULE_LIMITS = {
  rules: 100,
  patternLen: 300,
  toolLen: 128,
  /** Claude Code's http hook default is 600 s; the sidecar must answer before it. */
  minWaitS: 10,
  maxWaitS: 540,
};

/** The tools whose input names a file or directory, and where. */
const PATH_FIELDS = {
  Read: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  Write: ["file_path"],
  NotebookEdit: ["notebook_path"],
  Glob: ["path"],
  Grep: ["path"],
};
const SEARCH_TOOLS = new Set(["Glob", "Grep"]);

const RULE_KEYS = new Set(["tool", "command", "path", "domain", "effect"]);
const DOC_KEYS = new Set(["rules", "approval_wait_s"]);
const TOOL_NAME = /^[A-Za-z0-9_.-]+\*?$/;
const DOMAIN = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/;

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isPattern = (v) => typeof v === "string" && v.length > 0 && v.length <= TOOL_RULE_LIMITS.patternLen;

/** `*` matches any run of characters (including none); everything else matches itself. */
export function globMatch(pattern, text) {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === text;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (!text.startsWith(first)) return false;
  if (text.length - first.length < last.length || !text.endsWith(last)) return false;
  // Leftmost-first is exact for a star-only glob: an earlier match never leaves
  // less room for what follows than a later one would.
  let at = first.length;
  const end = text.length - last.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (part === "") continue;
    const found = text.indexOf(part, at);
    if (found === -1 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

function parseRule(value) {
  if (!isRecord(value) || Object.keys(value).some((k) => !RULE_KEYS.has(k))) return null;
  const { tool, effect } = value;
  if (typeof tool !== "string" || tool.length > TOOL_RULE_LIMITS.toolLen || !TOOL_NAME.test(tool)) return null;
  if (!TOOL_RULE_EFFECTS.includes(effect)) return null;
  const conditions = ["command", "path", "domain"].filter((k) => Object.hasOwn(value, k));
  if (conditions.length > 1) return null;
  const rule = { tool, effect };
  if (conditions.length === 0) return rule;
  // A condition belongs to one named tool: a wildcard tool has no single input shape.
  if (tool.endsWith("*")) return null;
  const kind = conditions[0];
  const pattern = value[kind];
  if (!isPattern(pattern)) return null;
  if (kind === "command" && tool !== "Bash") return null;
  if (kind === "path") {
    if (!Object.hasOwn(PATH_FIELDS, tool)) return null;
    const normal = pattern.replace(/\\/g, "/");
    if (!normal.startsWith("/") && !/^[A-Za-z]:\//.test(normal) && !normal.startsWith("*")) return null;
    return { ...rule, path: normal };
  }
  if (kind === "domain" && (tool !== "WebFetch" || !DOMAIN.test(pattern.toLowerCase()))) return null;
  return { ...rule, [kind]: kind === "domain" ? pattern.toLowerCase() : pattern };
}

/**
 * The stored document, validated whole. `null` (never set) is no rules. Anything this
 * build does not understand is `{ ok: false }`: the caller refuses the agent's tools
 * rather than guess which rule was meant.
 */
export function parseToolRules(value) {
  if (value === null || value === undefined) return { ok: true, rules: [], approvalWaitS: DEFAULT_APPROVAL_WAIT_S };
  if (!isRecord(value) || Object.keys(value).some((k) => !DOC_KEYS.has(k))) return { ok: false };
  if (!Array.isArray(value.rules) || value.rules.length > TOOL_RULE_LIMITS.rules) return { ok: false };
  let approvalWaitS = DEFAULT_APPROVAL_WAIT_S;
  if (Object.hasOwn(value, "approval_wait_s")) {
    const s = value.approval_wait_s;
    if (!Number.isInteger(s) || s < TOOL_RULE_LIMITS.minWaitS || s > TOOL_RULE_LIMITS.maxWaitS) return { ok: false };
    approvalWaitS = s;
  }
  const rules = [];
  for (const candidate of value.rules) {
    const rule = parseRule(candidate);
    if (!rule) return { ok: false };
    rules.push(rule);
  }
  return { ok: true, rules, approvalWaitS };
}

/** `/a/b/../c` → `/a/c`, backslashes to `/`. Not the filesystem: no symlinks. */
function normalisePath(raw) {
  const unified = raw.replace(/\\/g, "/");
  const drive = /^[A-Za-z]:/.exec(unified)?.[0] ?? "";
  const rest = unified.slice(drive.length);
  const out = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  return `${drive}/${out.join("/")}`;
}

// Decode Bash ANSI-C quotes without executing shell input. Unknown/malformed
// escapes return null: an unreadable token must remain a possible subcommand.
function decodeAnsiC(text) {
  const escapes = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "\\") { out += text[i]; continue; }
    const escape = text[++i];
    if (escape === undefined) return null;
    if (Object.hasOwn(escapes, escape)) { out += escapes[escape]; continue; }
    if (escape === "\n") continue;
    if (escape === "c") {
      const control = text[++i];
      if (!control || !/^[\x20-\x7e]$/.test(control)) return null;
      out += String.fromCharCode(control === "?" ? 127 : control.toUpperCase().charCodeAt(0) & 31);
      continue;
    }
    const length = escape === "x" ? 2 : escape === "u" ? 4 : escape === "U" ? 8 : /[0-7]/.test(escape) ? 3 : 0;
    if (!length) return null;
    const octal = /[0-7]/.test(escape);
    const rest = text.slice(octal ? i : i + 1);
    const digits = rest.match(octal ? /^[0-7]{1,3}/ : new RegExp(`^[0-9a-fA-F]{1,${length}}`))?.[0];
    if (!digits) return null;
    const code = parseInt(digits, octal ? 8 : 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
    out += String.fromCodePoint(octal ? code & 255 : code);
    i += digits.length - (octal ? 1 : 0);
  }
  // Bash strings terminate at NUL; do not let a suffix after it hide the command.
  return out.split("\0")[0];
}

// Quote removal for one Bash word, never evaluation. null means expansion or
// syntax we cannot resolve: retain the existing conservative uncertain view.
function decodeShellToken(token) {
  let out = "";
  for (let i = 0; i < token.length; i += 1) {
    const char = token[i];
    if (char === "\\") {
      if (++i === token.length) return null;
      if (token[i] !== "\n") out += token[i];
    } else if (char === "'" || char === '"' || (char === "$" && /['"]/.test(token[i + 1] ?? ""))) {
      const dollar = char === "$";
      const quote = dollar ? token[++i] : char;
      const ansi = dollar && quote === "'";
      let segment = "";
      let closed = false;
      while (++i < token.length) {
        const next = token[i];
        if (next === quote) { closed = true; break; }
        if (next === "\\" && (ansi || quote === '"')) {
          const escaped = token[++i];
          if (escaped === undefined) return null;
          if (ansi) segment += "\\" + escaped;
          else if (escaped === "\n") continue;
          else segment += '$`"\\'.includes(escaped) ? escaped : "\\" + escaped;
        } else {
          if (quote === '"' && (next === "$" || next === "`")) return null;
          segment += next;
        }
      }
      if (!closed) return null;
      const decoded = ansi ? decodeAnsiC(segment) : segment;
      if (decoded === null) return null;
      out += decoded;
    } else {
      // Unquoted expansions, globs, brace/tilde expansion and substitutions are
      // deliberately not interpreted. Escaped or single-quoted forms are literal.
      if ("$`*?[]{}~".includes(char)) return null;
      out += char;
    }
  }
  return out;
}

// Keep original bytes (especially backslash-newline) until quote removal. Quotes
// and escaped whitespace belong to their word; malformed words reach the decoder.
const REDIRECTION = /^(?:&>>|&>|<<<|<<|<>|<&|>>|>\||>&|<|>)/;
function shellWords(piece) {
  const lexemes = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < piece.length; i += 1) {
    const char = piece[i];
    if (char === "\\" && quote !== "'") { i += 1; continue; }
    if (quote) {
      if (char === (quote === "ansi" ? "'" : quote)) quote = null;
    } else if (char === "$" && piece[i + 1] === "'") {
      quote = "ansi";
      i += 1;
    } else if (char === "'" || char === '"') quote = char;
    else if (REDIRECTION.test(piece.slice(i))) {
      // An fd prefix is syntax only when wholly unquoted and adjacent.
      const prefix = piece.slice(start, i);
      if (prefix && !/^\d+$/.test(prefix)) lexemes.push({ word: prefix });
      const operator = piece.slice(i).match(REDIRECTION)[0];
      lexemes.push({ operator });
      i += operator.length - 1;
      start = i + 1;
    } else if (/\s/.test(char)) {
      if (i > start) lexemes.push({ word: piece.slice(start, i) });
      start = i + 1;
    }
  }
  if (start < piece.length) lexemes.push({ word: piece.slice(start) });
  const words = [];
  let uncertain = false;
  for (let i = 0; i < lexemes.length; i += 1) {
    if (lexemes[i].operator) {
      const target = lexemes[i + 1]?.word;
      if (target === undefined) uncertain = true;
      else {
        if (decodeShellToken(target) === null) uncertain = true;
        // Heredoc bodies need a full shell grammar. Never guess their extent.
        if (lexemes[i].operator === "<<") uncertain = true;
        i += 1;
      }
    } else words.push(lexemes[i].word);
  }
  return { words, uncertain };
}

const GIT_VALUE_OPTIONS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix",
  "--config-env", "--exec-path", "--attr-source", "--list-cmds",
]);
const GIT_FLAG_OPTIONS = new Set([
  "-v", "--version", "-h", "--help", "-p", "--paginate", "-P", "--no-pager",
  "--html-path", "--man-path", "--info-path", "--bare", "--no-replace-objects",
  "--no-lazy-fetch", "--no-optional-locks", "--no-advice", "--literal-pathspecs",
  "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
]);

// Explore both arities of unknown long options. Each index is visited once,
// avoiding exponential work for chains of unknown options.
function gitCommandViews(piece) {
  const { words, uncertain } = shellWords(piece);
  const tokens = words.map(decodeShellToken);
  // Keep the common first-word fast path, then scan every remaining word.
  // Wrapper options are deliberately not interpreted: even a Git word used as
  // an argument starts a candidate. Shared suffixes need visiting only once.
  const pending = tokens[0] === "git" ? [1] : [];
  for (let i = tokens[0] === "git" ? 1 : 0; i < tokens.length; i += 1) {
    if (tokens[i]?.split("/").at(-1) === "git") pending.push(i + 1);
  }
  if (!pending.length && tokens[0] !== null) return [];
  if (uncertain || tokens.includes(null)) return [{ uncertain: piece }];
  const visited = new Set();
  const views = [];
  while (pending.length) {
    const i = pending.pop();
    if (i >= tokens.length || visited.has(i)) continue;
    visited.add(i);
    const token = tokens[i];
    if (GIT_VALUE_OPTIONS.has(token)) pending.push(i + 2);
    else if (token.startsWith("-")) {
      pending.push(i + 1);
      if (token.startsWith("--") && !token.includes("=") && !GIT_FLAG_OPTIONS.has(token)) pending.push(i + 2);
    } else views.push(`git ${tokens.slice(i).join(" ")}`);
  }
  return views;
}

function splitCommandPieces(command) {
  const pieces = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (char === "\\" && quote !== "'") { i += 1; continue; }
    if (quote) {
      if (char === (quote === "ansi" ? "'" : quote)) quote = null;
      continue;
    }
    if (char === "$" && command[i + 1] === "'") { quote = "ansi"; i += 1; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    const redirection = command.slice(i).match(REDIRECTION)?.[0];
    if (redirection) { i += redirection.length - 1; continue; }
    if (";&|\n()`".includes(char)) {
      pieces.push(command.slice(start, i));
      start = i + 1;
    }
  }
  pieces.push(command.slice(start));
  return pieces;
}

function commandPieces(command) {
  // Union both views: substitutions inside double quotes still execute. Rules
  // only add friction, so conservative quoted-literal false positives are accepted.
  // This remains a guard rail; scripts, functions and aliases can still evade it.
  return [...splitCommandPieces(command), ...command.split(/&&|\|\||\$\(|[;&|\n()`]/)]
    .map((piece) => piece.trim())
    .filter(Boolean)
    .flatMap((piece) => {
      const stripped = piece.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s'"]*)\s+)+/, "");
      return stripped === piece ? [piece] : [piece, stripped];
    })
    .flatMap((piece) => {
      const git = gitCommandViews(piece);
      const normal = piece.replace(/\s+/g, " ");
      return [normal, ...git];
    });
}

function toolMatches(pattern, name) {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
}

/**
 * What the rules say about one PreToolUse input: `{ effect: null }` when nothing
 * matches, otherwise the strictest matching rule, its index, and what it matched (the
 * command piece, the normalised path, the host, or the tool's name).
 *
 * Input a rule needs but cannot read (no command, a URL that does not parse) counts as
 * matching that rule: a rule the owner wrote is not skipped because the input was odd.
 *
 * Path rules ignore case where the filesystem does (cloud review 2026-11-03, SC-E):
 * macOS and Windows by default, so `/users/NAS/.SSH/key` meets a deny on
 * `/Users/nas/.ssh/*`. Every effect is restrictive, so this only ever makes the gate
 * stricter for the sidecar. `caseless` overrides the platform; the gateway passes it
 * both ways (see app/api/v1/tool-approvals), since a caseless deny must not pre-empt
 * its taint hold.
 */
export function evaluateToolRules(parsed, input, { platform = typeof process === "undefined" ? "" : process.platform, caseless } = {}) {
  const ignoreCase = caseless ?? (platform === "darwin" || platform === "win32");
  const name = typeof input?.tool_name === "string" ? input.tool_name : "";
  const toolInput = isRecord(input?.tool_input) ? input.tool_input : {};
  let best = null;
  parsed.rules.forEach((rule, ruleIndex) => {
    if (!toolMatches(rule.tool, name)) return;
    const subject = subjectFor(rule, name, toolInput, input, ignoreCase);
    if (subject === undefined) return;
    if (!best || STRICTNESS[rule.effect] > STRICTNESS[best.effect]) best = { effect: rule.effect, ruleIndex, subject };
  });
  return best ?? { effect: null };
}

// The matched text, `undefined` when the rule does not apply to this input.
function subjectFor(rule, name, toolInput, input, ignoreCase) {
  if (rule.command !== undefined) {
    if (typeof toolInput.command !== "string") return "";
    const match = commandPieces(toolInput.command).find((piece) => typeof piece !== "string" || globMatch(rule.command, piece));
    return typeof match === "object" ? match.uncertain : match;
  }
  if (rule.path !== undefined) {
    let raw;
    if (!Object.hasOwn(PATH_FIELDS, name)) return undefined;
    for (const field of PATH_FIELDS[name]) {
      if (Object.hasOwn(toolInput, field) && typeof toolInput[field] === "string") raw = toolInput[field];
    }
    if (raw === undefined && SEARCH_TOOLS.has(name) && typeof input?.cwd === "string") raw = input.cwd;
    if (raw === undefined) return "";
    const path = normalisePath(raw);
    const hit = ignoreCase ? globMatch(rule.path.toLowerCase(), path.toLowerCase()) : globMatch(rule.path, path);
    return hit ? path : undefined;
  }
  if (rule.domain !== undefined) {
    let host;
    try {
      host = normalizeHostname(new URL(String(toolInput.url)).hostname);
    } catch {
      return "";
    }
    const domain = normalizeHostname(rule.domain);
    if (domain.startsWith("*.")) {
      const base = domain.slice(2);
      return host === base || host.endsWith(`.${base}`) ? host : undefined;
    }
    return host === domain ? host : undefined;
  }
  return name;
}
