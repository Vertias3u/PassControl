import os from "node:os";
import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CRYPTO_PRIMITIVE_ALLOWLIST, CRYPTO_PRIMITIVE_MODULES, CRYPTO_REGISTRY, parsePassportId } from "@/lib/crypto/registry";
import { isCryptoFile, PRIMITIVE_SCAN_ROOTS, scanCryptoFiles } from "@/lib/crypto/registry-scan";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("crypto registry drift guard", () => {
  it("exports a frozen registry with unique kebab-case ids", () => {
    expect(Object.isFrozen(CRYPTO_REGISTRY)).toBe(true);
    expect(CRYPTO_REGISTRY.length).toBeGreaterThan(0);

    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const entry of CRYPTO_REGISTRY) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.files)).toBe(true);
      expect(entry.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
      expect(entry.purpose.trim().length).toBeGreaterThan(0);
      expect(entry.files.length).toBeGreaterThan(0);
      expect(new Set(entry.files).size, `Duplicate file in entry ${entry.id}`).toBe(entry.files.length);
      if (seen.has(entry.id)) duplicates.push(entry.id);
      seen.add(entry.id);
    }
    expect(duplicates, `Duplicate CRYPTO_REGISTRY ids: ${duplicates.join(", ")}`).toEqual([]);
  });

  it("keeps the legacy and typed root formats disjoint and canonical at the registry", () => {
    const key = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
    expect(parsePassportId(key)?.alg).toBe("Ed25519");
    expect(parsePassportId(`slh1.${key}`)?.alg).toBe("SLH-DSA-SHA2-128s");
    expect(parsePassportId(`slh1.${key.slice(0, -1)}B`)).toBeNull();
    expect(parsePassportId(`pass1.${key}`)).toBeNull();
  });

  it("declares every detected crypto file in the repository", () => {
    const declared = new Set<string>();
    for (const entry of CRYPTO_REGISTRY) {
      for (const file of entry.files) declared.add(file);
    }

    const scanned = scanCryptoFiles(repoRoot);
    const undeclared = scanned.filter(
      (item) => item.signals.some((signal) => !signal.startsWith("bypass:")) && !declared.has(item.file)
    );

    const undeclaredLines = undeclared.map((u) => `${u.file} [${u.signals.join(", ")}]`);

    expect(
      undeclaredLines.length,
      `Undeclared crypto files found (add each to lib/crypto/registry.ts):\n${undeclaredLines
        .map((line) => `  - ${line}`)
        .join("\n")}`
    ).toBe(0);
  });

  it("allows direct Ed25519 and post-quantum access only in declared registry modules for each primitive family", () => {
    const declared = new Set(CRYPTO_REGISTRY.flatMap((entry) => entry.files));
    const ed25519Allowed = new Set<string>(CRYPTO_PRIMITIVE_ALLOWLIST.ed25519);
    const pqAllowed = new Set<string>(CRYPTO_PRIMITIVE_ALLOWLIST.pq);
    const allAllowed = new Set<string>(CRYPTO_PRIMITIVE_MODULES);

    expect([...allAllowed].filter((file) => !declared.has(file))).toEqual([]);
    expect(ed25519Allowed.has("cli/ed25519-thumbprint.mjs")).toBe(false);
    expect(pqAllowed.has("cli/ed25519-thumbprint.mjs")).toBe(false);

    const allowedForSignal = (signal: string): ReadonlySet<string> | null => {
      if (signal === "primitive:ed25519" || signal === "primitive:ed25519-import") {
        return ed25519Allowed;
      }
      if (
        signal === "import:@noble/post-quantum" ||
        signal === "primitive:ml-dsa" ||
        signal === "primitive:slh-dsa" ||
        signal === "primitive:pq-raw-dispatch"
      ) {
        return pqAllowed;
      }
      if (signal.startsWith("primitive:") || signal.startsWith("bypass:")) {
        return new Set<string>();
      }
      return null;
    };

    const directAccess = scanCryptoFiles(repoRoot, PRIMITIVE_SCAN_ROOTS)
      .flatMap(({ file, signals }) => signals
        .filter((signal) => {
          const allowed = allowedForSignal(signal);
          return allowed !== null && !allowed.has(file);
        })
        .map((signal) => `${file} [${signal}]`));
    expect(directAccess, "Direct primitive access must stay inside its declared primitive family module").toEqual([]);
  });

  it("lists only existing crypto files in CRYPTO_REGISTRY", () => {
    const missing: string[] = [];
    const nonCrypto: string[] = [];

    for (const entry of CRYPTO_REGISTRY) {
      for (const file of entry.files) {
        const full = path.join(repoRoot, file);
        if (!fs.existsSync(full)) {
          missing.push(`${entry.id}: ${file}`);
          continue;
        }
        const source = fs.readFileSync(full, "utf8");
        if (!isCryptoFile(source)) {
          nonCrypto.push(`${entry.id}: ${file}`);
        }
      }
    }

    expect(
      missing,
      `CRYPTO_REGISTRY entries reference missing files:\n${missing.map((m) => `  - ${m}`).join("\n")}`
    ).toEqual([]);
    expect(
      nonCrypto,
      `CRYPTO_REGISTRY entries reference non-crypto files:\n${nonCrypto.map((n) => `  - ${n}`).join("\n")}`
    ).toEqual([]);
  });
});

describe("direct signature verifier drift guard", () => {
  it("allows primitive verification only in the registry verifier", () => {
    expect(directSignatureVerifiers(repoRoot)).toEqual([]);
  });

  it("finds direct, aliased and bracket calls in a temporary source tree", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "pc-verifier-drift-"));
    try {
      fs.mkdirSync(path.join(fixture, "lib"));
      fs.writeFileSync(path.join(fixture, "lib", "bypass.ts"), [
        'import { ml_dsa44 as lattice } from "@noble/post-quantum/ml-dsa.js";',
        'ed25519.verify(sig, msg, key);',
        'lattice["verify"](sig, msg, key);',
        'noble.slh_dsa_sha2_128s?.verify(sig, msg, key);',
        'pqPrimitiveFor(alg).verify(sig, msg, key);',
        'const alias = ed25519;',
        'alias.verify(sig, msg, key);',
      ].join("\n"));
      expect(directSignatureVerifiers(fixture)).toEqual([
        "lib/bypass.ts:2", "lib/bypass.ts:3", "lib/bypass.ts:4", "lib/bypass.ts:5", "lib/bypass.ts:7",
      ]);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });
});

function directSignatureVerifiers(root: string) {
  const sources = ["lib", "app", "sdk", "cli"].filter(dir => fs.existsSync(path.join(root, dir)));
  const matches: string[] = [];
  for (const dir of sources) {
    for (const entry of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const filename = path.join(entry.parentPath, entry.name);
      const relative = path.relative(root, filename);
      if (relative === "cli/pq-core.mjs") continue;
      const ast = ts.createSourceFile(filename, fs.readFileSync(filename, "utf8"), ts.ScriptTarget.Latest, true);
      const primitives = /^(?:ed25519\w*|ml_dsa\d+|slh_dsa\w*|pqPrimitiveFor)$/;
      const aliases = new Set<string>();
      for (const statement of ast.statements) {
        if (!ts.isImportDeclaration(statement)) continue;
        const named = statement.importClause?.namedBindings;
        if (!named || !ts.isNamedImports(named)) continue;
        for (const item of named.elements) {
          if (primitives.test((item.propertyName ?? item.name).text)) aliases.add(item.name.text);
        }
      }
      const isPrimitive = (expression: ts.Expression): boolean => {
        if (ts.isIdentifier(expression)) return primitives.test(expression.text) || aliases.has(expression.text);
        if (ts.isPropertyAccessExpression(expression)) return primitives.test(expression.name.text);
        if (ts.isCallExpression(expression) || ts.isParenthesizedExpression(expression)) return isPrimitive(expression.expression);
        return false;
      };
      const collectAliases = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && node.initializer && isPrimitive(node.initializer) && ts.isIdentifier(node.name)) {
          aliases.add(node.name.text);
        }
        ts.forEachChild(node, collectAliases);
      };
      collectAliases(ast);
      const visit = (node: ts.Node) => {
        const direct = (ts.isPropertyAccessExpression(node) && node.name.text === "verify") ||
          (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === "verify");
        if (direct && isPrimitive(node.expression)) {
          matches.push(`${relative}:${ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  }
  return matches.sort();
}
