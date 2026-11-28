#!/usr/bin/env node
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const modifiers = new Set(['skip', 'skipIf', 'runIf', 'todo', 'fails']);
const normalize = (s) => s.replace(/\s+/g, ' ').trim();

// Parse code, never comments or fixture strings. Bare returns are deliberately
// over-inclusive: a new infrastructure early-return cannot hide behind a helper.
export function inventorySource(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const sites = [];
  function add(node, kind, code, title = '') {
    const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
    const scopes = [];
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isCallExpression(parent) && parent.arguments[0] && ts.isStringLiteralLike(parent.arguments[0]))
        scopes.push(parent.arguments[0].text);
      if (ts.isFunctionDeclaration(parent) && parent.name) scopes.push(parent.name.text);
    }
    const scope = scopes.reverse().join(' > ');
    sites.push({ file, kind, line, code: normalize(code), title, scope,
      fingerprint: createHash('sha256').update(`${scope} | ${normalize(code)}`).digest('hex') });
  }
  function visit(node) {
    let name;
    if (ts.isPropertyAccessExpression(node)) name = node.name.text;
    if (ts.isElementAccessExpression(node)) {
      if (node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression)) name = node.argumentExpression.text;
    }
    if (modifiers.has(name)) {
      // `.fails` can also be ordinary model data; only the test modifier or a
      // callable reference is relevant. All skip/todo forms are inventoried.
      const called = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (called || /^(it|test|describe|suite)$/.test(node.expression.getText(ast)) || ts.isVariableDeclaration(node.parent)) {
        let call = node;
        let title = '';
        while (ts.isCallExpression(call.parent) && call.parent.expression === call) {
          call = call.parent;
          if (call.arguments[0] && ts.isStringLiteralLike(call.arguments[0])) title = call.arguments[0].text;
        }
        const condition = called && ['skipIf', 'runIf'].includes(name)
          ? node.parent.arguments.map((a) => a.getText(ast)).join(', ') : '';
        add(node, name, `${node.getText(ast)}(${condition}) ${title}`, title);
      }
    }
    // Vitest also accepts `{ skip: true }`, `{ todo: true }`, and
    // `{ fails: true }` as registration options.
    if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent) &&
        ts.isCallExpression(node.parent.parent) && /^(it|test|describe|suite)(\.|$)/.test(node.parent.parent.expression.getText(ast))) {
      const option = node.name.getText(ast).replace(/^['"]|['"]$/g, '');
      if (modifiers.has(option)) {
        const first = node.parent.parent.arguments[0];
        const title = first && ts.isStringLiteralLike(first) ? first.text : '';
        add(node, option, `${node.getText(ast)} ${title}`, title);
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        ['xit', 'xtest', 'xdescribe'].includes(node.expression.text)) {
      const title = node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) ? node.arguments[0].text : '';
      add(node, 'skip', `${node.expression.text} ${title}`, title);
    }
    let callbackReturn = false;
    if (ts.isReturnStatement(node)) {
      let parent = node.parent;
      let conditional = false;
      while (parent && !ts.isFunctionLike(parent)) {
        conditional ||= ts.isIfStatement(parent) || ts.isCatchClause(parent);
        parent = parent.parent;
      }
      callbackReturn = Boolean(conditional && parent && ts.isCallExpression(parent.parent) &&
        /^(it|test|beforeAll|beforeEach|afterAll|afterEach)(\.|$)/.test(parent.parent.expression.getText(ast)));
    }
    if (ts.isReturnStatement(node) && (callbackReturn || !node.expression || node.expression.kind === ts.SyntaxKind.UndefinedKeyword || node.expression.getText(ast) === 'undefined')) {
      let context = node.parent;
      while (context.parent && !ts.isIfStatement(context) && !ts.isFunctionLike(context)) context = context.parent;
      // Include the full guard, so changing a reviewed return to `if (!db)` is new.
      add(node, 'early-return', context.getText(ast));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return sites;
}

export function inventoryTree(root) {
  const sites = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !['node_modules', 'dist', 'dist-cli', 'coverage'].includes(entry.name)) walk(path);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
        // All test support under tests/, and executable tests wherever they live.
        const file = relative(root, path).split('\\').join('/');
        if (file.startsWith('tests/') || /(?:\.test\.|\.spec\.|\/__tests__\/)/.test(file))
          sites.push(...inventorySource(file, readFileSync(path, 'utf8')));
      }
    }
  }
  // Discover test files in every source root, including future directories.
  // Dot directories and generated dependencies are excluded; .env/key files
  // never match the source/test filename filters above.
  walk(root);
  return sites;
}
// Only the curator calls this, after its explicit Cloud-only prune list. The
// normal check treats missing files/sites as stale, so deletion cannot hide debt.
export function pruneRegister(root, register) {
  const actual = inventoryTree(root);
  const counts = new Map();
  for (const site of actual) counts.set(key(site), (counts.get(key(site)) ?? 0) + 1);
  return { ...register, tree: "curated",
    // Curation can remove a whole file or a Cloud-only block within a file.
    // Retain only reviewed sites still present; never register a new site.
    sites: register.sites.filter((s) => {
      const count = counts.get(key(s)) ?? 0;
      if (!count) return false;
      counts.set(key(s), count - 1);
      return true;
    }),
    expectedFailures: register.expectedFailures.filter((s) => actual.some((a) =>
      a.kind === 'fails' && a.file === s.file && a.title === s.title)) };
}

const key = (s) => `${s.file}:${s.kind}:${s.fingerprint}`;
export function checkInventory(root, register) {
  const errors = [];
  const actual = inventoryTree(root);
  const registered = new Map();
  for (const site of register.sites) {
    const k = key(site);
    registered.set(k, (registered.get(k) ?? 0) + 1);
    if (!site.reason) errors.push(`${site.file}:${site.line}: registered ${site.kind} needs a review reason`);
  }
  for (const site of actual) {
    const k = key(site);
    if (!registered.get(k)) errors.push(`${site.file}:${site.line}: Unregistered ${site.kind}: ${site.code.slice(0, 180)}`);
    else registered.set(k, registered.get(k) - 1);
    if (site.kind === 'fails') {
      const accepted = register.expectedFailures.find((a) => a.file === site.file && a.title === site.title);
      if (!accepted?.owner?.trim() || !accepted.disposition?.trim() || !site.title.startsWith(`${accepted.id} `))
        errors.push(`${site.file}:${site.line}: it.fails needs named owner acceptance for exact title ${JSON.stringify(site.title)}`);
    }
  }
  for (const [k, count] of registered) if (count) errors.push(`Stale registered site (${count}): ${k}`);
  for (const accepted of register.expectedFailures) {
    if (!actual.some((s) => s.kind === 'fails' && s.file === accepted.file && s.title === accepted.title))
      errors.push(`Stale expected failure: ${accepted.file} ${accepted.id}`);
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => {
    const index = process.argv.indexOf(name);
    return index < 0 ? fallback : process.argv[index + 1];
  };
  const root = resolve(arg('--root', join(dirname(fileURLToPath(import.meta.url)), '..')));
  const register = JSON.parse(readFileSync(arg('--register', join(root, 'tests/support/skip-register.json')), 'utf8'));
  const errors = checkInventory(root, register);
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else console.log(`Skip inventory PASS: ${inventoryTree(root).length} reviewed sites; ${register.expectedFailures.length} named owner acceptances.`);
}
