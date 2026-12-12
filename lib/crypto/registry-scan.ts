import fs from "node:fs";
import path from "node:path";

export const PRIMITIVE_SCAN_ROOTS = [
  "app",
  "lib",
  "cli",
  "sdk",
  "bin",
  "components",
  "middleware.ts",
] as const;

export const CRYPTO_SCAN_ROOTS = [...PRIMITIVE_SCAN_ROOTS, "scripts", "examples"] as const;

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const SKIPPED_DIR_SEGMENTS = new Set(["node_modules", ".next", "__tests__", "fixtures", "tests", "curation-stubs"]);
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const CRYPTO_PACKAGES = [
  "@noble/curves",
  "@noble/hashes",
  "@noble/post-quantum",
  "jose",
  "node:crypto",
  "crypto",
] as const;

const CALL_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: "primitive:ed25519", pattern: /(?<![A-Za-z0-9_$.])ed25519\s*(?:\?\.|\.|\[)/u },
  { id: "primitive:ed25519", pattern: /\}\s*(?::[^=;{}\n]+)?(?<![=!<>])=(?![=>])\s*\(?\s*ed25519(?![A-Za-z0-9_$])/u },
  { id: "primitive:ml-dsa", pattern: /(?<![A-Za-z0-9_$.])ml_dsa\d+\s*(?:\?\.|\.|\[)/u },
  { id: "primitive:ml-dsa", pattern: /\}\s*(?::[^=;{}\n]+)?(?<![=!<>])=(?![=>])\s*\(?\s*ml_dsa\d+(?![A-Za-z0-9_$])/u },
  { id: "primitive:slh-dsa", pattern: /(?<![A-Za-z0-9_$.])slh_dsa_\w+\s*(?:\?\.|\.|\[)/u },
  { id: "primitive:slh-dsa", pattern: /\}\s*(?::[^=;{}\n]+)?(?<![=!<>])=(?![=>])\s*\(?\s*slh_dsa_\w+(?![A-Za-z0-9_$])/u },
  { id: "primitive:pq-raw-dispatch", pattern: /(?<![A-Za-z0-9_$])pqPrimitiveFor(?![A-Za-z0-9_$])/u },
  { id: "bypass:createRequire", pattern: /(?<![A-Za-z0-9_$])createRequire(?![A-Za-z0-9_$])/u },
  { id: "call:crypto.subtle", pattern: /(?<![A-Za-z0-9_$])crypto\s*\.\s*subtle\b/u },
  { id: "call:createHmac", pattern: /(?<![A-Za-z0-9_$])createHmac\s*\(/u },
  { id: "call:createHash", pattern: /(?<![A-Za-z0-9_$])createHash\s*\(/u },
  { id: "call:createCipheriv", pattern: /(?<![A-Za-z0-9_$])createCipheriv\s*\(/u },
  { id: "call:createDecipheriv", pattern: /(?<![A-Za-z0-9_$])createDecipheriv\s*\(/u },
  { id: "call:generateKeyPair", pattern: /(?<![A-Za-z0-9_$])generateKeyPair(?:Sync)?\b/u },
  { id: "call:timingSafeEqual", pattern: /(?<![A-Za-z0-9_$])timingSafeEqual\s*\(/u },
  { id: "call:getRandomValues", pattern: /(?<![A-Za-z0-9_$])getRandomValues\s*\(/u },
  { id: "call:randomBytes", pattern: /(?<![A-Za-z0-9_$])randomBytes\s*\(/u },
  { id: "call:randomUUID", pattern: /(?<![A-Za-z0-9_$])randomUUID\s*\(/u },
  { id: "call:verifyInstanceArtifact", pattern: /(?<![A-Za-z0-9_$])verifyInstanceArtifact\s*\(/u },
];

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
]);

function canStartRegex(codeSoFar: string): boolean {
  let end = codeSoFar.length - 1;
  while (end >= 0 && /\s/u.test(codeSoFar[end]!)) end--;
  if (end < 0) return true;
  const ch = codeSoFar[end]!;
  if (ch === "<") return false; // JSX closing tag </tag>
  if ("([,{;:?!=+-*%&|^~>".includes(ch)) return true;
  if (/[A-Za-z0-9_$]/u.test(ch)) {
    let start = end;
    while (start > 0 && /[A-Za-z0-9_$]/u.test(codeSoFar[start - 1]!)) start--;
    return REGEX_PRECEDING_KEYWORDS.has(codeSoFar.slice(start, end + 1));
  }
  return false;
}

function isModuleSpecifierPosition(codeSoFar: string): boolean {
  return (
    /(?<![A-Za-z0-9_$.])(?:from|import)\s*$/u.test(codeSoFar) ||
    /(?<![A-Za-z0-9_$.])(?:import|require)\s*\(\s*$/u.test(codeSoFar)
  );
}

function matchCryptoPackage(specifier: string): string | null {
  for (const pkg of CRYPTO_PACKAGES) {
    if (specifier === pkg || specifier.startsWith(`${pkg}/`)) {
      return pkg === "crypto" ? "node:crypto" : pkg;
    }
  }
  return null;
}

/**
 * Strip comments, non-expression string contents, and regex literals so only
 * executable code tokens and import/require specifiers are inspected.
 */
function extractCodeAndImports(source: string): { code: string; imports: string[] } {
  const codeParts: string[] = [];
  const imports: string[] = [];
  const templateBraceDepths: number[] = [];
  let i = 0;
  const len = source.length;

  const tailCode = () => codeParts.slice(-64).join("");

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      codeParts.push(" ");
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i = Math.min(i + 2, len);
      codeParts.push(" ");
      continue;
    }

    // Single- or double-quoted string literal (terminated at unescaped newline
    // so apostrophes in JSX text cannot swallow subsequent code on the line).
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const before = tailCode();
      const captureSpecifier = isModuleSpecifierPosition(before);
      let j = i + 1;
      let value = "";
      let closed = false;
      while (j < len) {
        const c = source[j]!;
        if (c === "\\") {
          if (j + 1 < len) {
            value += source[j + 1]!;
            j += 2;
            continue;
          }
          j++;
          break;
        }
        if (c === "\n") break;
        if (c === quote) {
          closed = true;
          j++;
          break;
        }
        value += c;
        j++;
      }
      if (closed) {
        if (captureSpecifier) imports.push(value);
        codeParts.push(" ");
        i = j;
        continue;
      }
      // Unclosed quote on this line (e.g. an apostrophe in JSX prose): keep scanning.
      codeParts.push(" ");
      i++;
      continue;
    }

    // Template literal
    if (ch === "`") {
      if (isModuleSpecifierPosition(tailCode())) {
        const literal = /^`([^`$\\\r\n]+)`/u.exec(source.slice(i));
        if (literal?.[1]) imports.push(literal[1]);
      }
      i++;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "`") {
          i++;
          break;
        }
        if (c === "$" && source[i + 1] === "{") {
          templateBraceDepths.push(0);
          codeParts.push(" ");
          i += 2;
          break;
        }
        i++;
      }
      codeParts.push(" ");
      continue;
    }

    // Track braces when inside a template literal `${...}` expression.
    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1;
        codeParts.push(ch);
        i++;
        continue;
      }
      if (ch === "}") {
        const depth = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (depth === 0) {
          templateBraceDepths.pop();
          codeParts.push(" ");
          i++;
          // Continue scanning the remainder of the enclosing template literal.
          while (i < len) {
            const c = source[i]!;
            if (c === "\\") {
              i += 2;
              continue;
            }
            if (c === "`") {
              i++;
              break;
            }
            if (c === "$" && source[i + 1] === "{") {
              templateBraceDepths.push(0);
              codeParts.push(" ");
              i += 2;
              break;
            }
            i++;
          }
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
        codeParts.push(ch);
        i++;
        continue;
      }
    }

    // Regex literal
    if (ch === "/" && next !== ">" && canStartRegex(tailCode())) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const c = source[j]!;
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "\n") break;
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          closed = true;
          j++;
          while (j < len && /[a-z]/iu.test(source[j]!)) j++;
          break;
        }
        j++;
      }
      if (closed) {
        i = j;
        codeParts.push(" ");
        continue;
      }
    }

    codeParts.push(ch);
    i++;
  }

  return { code: codeParts.join(""), imports };
}

/**
 * Return sorted, distinct cryptographic signal tags detected in a JS/TS source
 * file. Empty array means the file is not classified as a crypto file.
 */
export function detectCryptoSignals(source: string): string[] {
  const { code, imports } = extractCodeAndImports(source);
  const found = new Set<string>();

  for (const spec of imports) {
    const matched = matchCryptoPackage(spec);
    if (matched) found.add(`import:${matched}`);
    if (/^@noble\/curves\/ed25519(?:\.[cm]?js)?$/u.test(spec)) {
      found.add("primitive:ed25519-import");
    } else if (/^@noble\/curves\/(?!p256(?:\.[cm]?js)?$).+/u.test(spec)) {
      found.add("primitive:noble-curves-subpath");
    }
    if (/(?:^|\/)ed25519-(?:signing|thumbprint|verification)\.mjs$/u.test(spec)) {
      found.add("import:ed25519-registry");
    }
    if (
      /(?:^|\/)pq-core(?:\.mjs)?$/u.test(spec) ||
      /(?:^|\/)crypto\/pq(?:\/index(?:\.[cm]?[jt]s)?)?$/u.test(spec) ||
      /^\.{1,2}\/pq(?:\/index(?:\.[cm]?[jt]s)?)?$/u.test(spec)
    ) {
      found.add("import:pq-registry");
    }
  }

  for (const { id, pattern } of CALL_PATTERNS) {
    if (pattern.test(code)) found.add(id);
  }

  return [...found].sort();
}

export function isCryptoFile(source: string): boolean {
  return detectCryptoSignals(source).some((signal) => !signal.startsWith("bypass:"));
}

export function shouldSkipScanPath(repoRelativePath: string): boolean {
  const normalized = repoRelativePath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  for (const seg of segments.slice(0, -1)) {
    if (SKIPPED_DIR_SEGMENTS.has(seg)) return true;
  }
  const base = segments[segments.length - 1] ?? "";
  if (/\.d\.[cm]?ts$/u.test(base)) return true;
  if (TEST_FILE_PATTERN.test(base)) return true;
  return !SOURCE_EXTENSIONS.has(path.extname(base));
}

function walkFiles(repoRoot: string, relTarget: string, out: string[]): void {
  const full = path.join(repoRoot, relTarget);
  if (!fs.existsSync(full)) return;
  const stat = fs.statSync(full);
  if (stat.isFile()) {
    const rel = relTarget.replace(/\\/g, "/");
    if (!shouldSkipScanPath(rel)) out.push(rel);
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIPPED_DIR_SEGMENTS.has(entry.name)) continue;
    const childRel = `${relTarget.replace(/\\/g, "/")}/${entry.name}`;
    if (entry.isDirectory()) {
      walkFiles(repoRoot, childRel, out);
    } else if (entry.isFile() && !shouldSkipScanPath(childRel)) {
      out.push(childRel);
    }
  }
}

export interface ScannedCryptoFile {
  file: string;
  signals: string[];
}

export function scanCryptoFiles(
  repoRoot: string,
  roots: readonly string[] = CRYPTO_SCAN_ROOTS
): ScannedCryptoFile[] {
  const candidates: string[] = [];
  for (const root of roots) {
    walkFiles(repoRoot, root, candidates);
  }
  candidates.sort();

  const matches: ScannedCryptoFile[] = [];
  for (const file of candidates) {
    const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
    const signals = detectCryptoSignals(source);
    if (signals.length > 0) {
      matches.push({ file, signals });
    }
  }
  return matches;
}
