// A server file (page, layout, route, metadata) that imports a VALUE from a "use client"
// module gets a client reference, not the value. Used as a string, it renders as
// `function(){throw Error("Attempted to call X() from the server ...")}`. That is how
// /hijack's link preview (description, og:description, twitter:description) shipped as an
// error message on 2026-12-03. A unit test that imports the page sees the real string, so
// this checks the import graph instead: components (PascalCase) are the only values a
// server file may take from a client module.
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const isClient = (src: string) => /^\s*["']use client["']/.test(src);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

function resolve(spec: string, from: string): string | null {
  const base = spec.startsWith("@/") ? spec.slice(2) : spec.startsWith(".") ? normalize(join(dirname(from), spec)) : null;
  if (!base) return null;
  for (const ext of [".tsx", ".ts", "/index.tsx", "/index.ts"]) if (existsSync(base + ext)) return base + ext;
  return null;
}

describe("server files take only components from client modules", () => {
  it("imports no constants, functions or hooks from a use-client module", () => {
    const offenders: string[] = [];
    for (const file of walk("app")) {
      const src = readFileSync(file, "utf8");
      if (isClient(src)) continue;
      for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
        const names = m[1] ?? "";
        const spec = m[2] ?? "";
        if (/^\s*import\s+type\b/.test(m[0])) continue;
        const target = resolve(spec, file);
        if (!target || !isClient(readFileSync(target, "utf8"))) continue;
        const values = names.split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type "))
          .map((n) => n.split(/\s+as\s+/)[0] ?? n);
        for (const name of values) if (!/^[A-Z][a-z]/.test(name)) offenders.push(`${file} imports ${name} from ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
