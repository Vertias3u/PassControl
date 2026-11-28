import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../lib/state/holds.ts', import.meta.url), 'utf8');
const scripts = [...source.matchAll(/const (\w+_LUA) = `([\s\S]*?)`;/g)];

// Split call arguments without mistaking commas inside functions/indices or
// quoted strings for argument boundaries. Comments are removed by the caller.
function callArgs(script: string, start: number): string[] {
  const args: string[] = [];
  let depth = 0, quote = '', begin = start;
  for (let i = start; i < script.length; i++) {
    const c = script[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' && depth === 0) {
      args.push(script.slice(begin, i).trim());
      return args;
    } else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      args.push(script.slice(begin, i).trim());
      begin = i + 1;
    }
  }
  throw new Error('Unclosed redis.call');
}

describe('holds Lua Redis arguments', () => {
  it('finds every embedded script', () => expect(scripts).toHaveLength(6));
  it.each(scripts.map(([, name, script]) => [name!, script!] as const))('%s formats arithmetic numbers with istr before redis.call', (_name, raw) => {
    const script = raw.replace(/--[^\n]*/g, '');
    // Track numeric locals and aliases, including multi-variable declarations.
    const numeric = new Set<string>();
    const assignments = [...script.matchAll(/(?:local\s+)?(\w+(?:\s*,\s*\w+)*)\s*=\s*([^\n]+)/g)];
    for (let pass = 0; pass < assignments.length; pass++) {
      for (const [, names, rhs] of assignments) {
        const values = callArgs(rhs! + ')', 0);
        names!.split(',').forEach((name, i) => {
          const value = values[i] ?? '';
          if (/^(?:tonumber\(|math\.|-?\d|#)/.test(value) || numeric.has(value) ||
              (!/^(?:istr\(|string\.format\(|KEYS\[|ARGV\[|table\.concat\(|['"])/.test(value) && /[+*/%^#-]/.test(value))) numeric.add(name.trim());
        });
      }
    }
    const unsafe: string[] = [];
    for (const call of script.matchAll(/redis\.call\(/g)) {
      const args = callArgs(script, call.index! + call[0].length);
      for (const arg of args.slice(1)) {
        if (numeric.has(arg) || /^-?\d+(?:\.\d+)?$/.test(arg) ||
            /^(?:tonumber\(|math\.)/.test(arg) ||
            (!/^(?:istr\(|string\.format\(|KEYS\[|ARGV\[|table\.concat\(|['"])/.test(arg) && /[+*/%^#-]/.test(arg))) {
          unsafe.push(`${args[0]}: ${arg}`);
        }
      }
    }
    expect(unsafe).toEqual([]);
    // HINCRBY rejects the "-0" produced by unary negation of zero.
    expect(script).not.toMatch(/istr\(\s*-\s*\w/);
  });
});
