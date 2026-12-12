import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectCryptoSignals, isCryptoFile, shouldSkipScanPath } from "@/lib/crypto/registry-scan";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("crypto-file detector (lib/crypto/registry-scan.ts)", () => {
  const importCases: ReadonlyArray<{
    name: string;
    signal: string;
    positive: string;
    negative: string;
  }> = [
    {
      name: "@noble/curves",
      signal: "import:@noble/curves",
      positive: `import { ed25519 } from "@noble/curves/ed25519";`,
      negative: `const msg = 'import { ed25519 } from "@noble/curves/ed25519"';`,
    },
    {
      name: "@noble/hashes",
      signal: "import:@noble/hashes",
      positive: `import { sha256 } from "@noble/hashes/sha256";`,
      negative: `// import { sha256 } from "@noble/hashes/sha256";`,
    },
    {
      name: "@noble/post-quantum",
      signal: "import:@noble/post-quantum",
      positive: `import { ml_dsa44 } from "@noble/post-quantum/ml-dsa";`,
      negative: `/* @noble/post-quantum is planned */ export const x = 1;`,
    },
    {
      name: "jose",
      signal: "import:jose",
      positive: `import { SignJWT } from "jose";`,
      negative: `const mime = "application/jose"; const other = import("../lib/crypto/ed25519");`,
    },
    {
      name: "node:crypto",
      signal: "import:node:crypto",
      positive: `import { createHash } from "node:crypto";`,
      negative: `const note = "Pure edge-safe: no node:crypto here";`,
    },
    {
      name: "bare crypto require",
      signal: "import:node:crypto",
      positive: `const c = require("crypto");`,
      negative: `const arr = Array.from("crypto"); const pkg = require("crypto-js");`,
    },
  ];

  for (const tc of importCases) {
    it(`detects import/require of ${tc.name} (positive)`, () => {
      expect(detectCryptoSignals(tc.positive)).toContain(tc.signal);
      expect(isCryptoFile(tc.positive)).toBe(true);
    });

    it(`ignores non-import mention of ${tc.name} (negative)`, () => {
      expect(detectCryptoSignals(tc.negative)).not.toContain(tc.signal);
      expect(isCryptoFile(tc.negative)).toBe(false);
    });
  }

  it("detects dynamic import() of a crypto package", () => {
    const src = `export async function f() { const c = await import("node:crypto"); return c; }`;
    expect(detectCryptoSignals(src)).toEqual(["import:node:crypto"]);
  });

  it("detects direct Ed25519 access and imports, including renamed imports", () => {
    for (const member of ["sign", "verify", "getPublicKey", "Point", "utils", "ExtendedPoint"]) {
      expect(detectCryptoSignals(`const run = ed25519 /* check */ . ${member};`)).toEqual(["primitive:ed25519"]);
    }
    expect(detectCryptoSignals('import { ed25519 as curve } from "@noble/curves/ed25519.js";'))
      .toEqual(["import:@noble/curves", "primitive:ed25519-import"]);
    expect(detectCryptoSignals('const use = "ed25519.verify()"; // ed25519.sign()')).toEqual([]);
  });

  it("detects direct PQ access and a static template import", () => {
    expect(detectCryptoSignals('const dsa = ml_dsa65.sign; const slh = slh_dsa_sha2_128s?.verify;'))
      .toEqual(["primitive:ml-dsa", "primitive:slh-dsa"]);
    expect(detectCryptoSignals('const pq = import(`@noble/post-quantum/ml-dsa.js`);'))
      .toEqual(["import:@noble/post-quantum"]);
  });

  it("detects bracket access on Ed25519, ML-DSA, and SLH-DSA primitives", () => {
    expect(detectCryptoSignals('const ok = ed25519["verify"](sig, msg, pub);')).toEqual(["primitive:ed25519"]);
    expect(detectCryptoSignals("const sig = ed25519?.['sign'](msg, sk);")).toEqual(["primitive:ed25519"]);
    expect(detectCryptoSignals('const sig = ml_dsa44["sign"](msg, sk);')).toEqual(["primitive:ml-dsa"]);
    expect(detectCryptoSignals("const fn = ml_dsa65?.[method](msg, sk);")).toEqual(["primitive:ml-dsa"]);
    expect(detectCryptoSignals('const ok = slh_dsa_sha2_128s["verify"](sig, msg, pub);')).toEqual(["primitive:slh-dsa"]);
    expect(detectCryptoSignals('const label = `ed25519["verify"]`; // ml_dsa44["sign"]')).toEqual([]);
  });

  it("detects destructuring from Ed25519, ML-DSA, and SLH-DSA primitives", () => {
    expect(detectCryptoSignals("const { verify } = ed25519;")).toEqual(["primitive:ed25519"]);
    expect(detectCryptoSignals("let sign; ({ sign } = ed25519);")).toEqual(["primitive:ed25519"]);
    expect(detectCryptoSignals("const { sign } = ml_dsa44;")).toEqual(["primitive:ml-dsa"]);
    expect(detectCryptoSignals("const { verify } = slh_dsa_sha2_128s;")).toEqual(["primitive:slh-dsa"]);
    expect(detectCryptoSignals("const { verify } = obj.ed25519; // const { sign } = ml_dsa44;")).toEqual([]);
  });

  it("detects any member access on bare Ed25519, ML-DSA, and SLH-DSA identifiers", () => {
    expect(detectCryptoSignals("const kp = ed25519.keygen();")).toEqual(["primitive:ed25519"]);
    expect(detectCryptoSignals("const etc = ed25519.etc;")).toEqual(["primitive:ed25519"]);
    expect(detectCryptoSignals("const c = ed25519?.CURVE;")).toEqual(["primitive:ed25519"]);
    expect(detectCryptoSignals("const l = ml_dsa44.lengths;")).toEqual(["primitive:ml-dsa"]);
    expect(detectCryptoSignals("const l = slh_dsa_sha2_128s.lengths;")).toEqual(["primitive:slh-dsa"]);
    expect(detectCryptoSignals("const x = obj.ed25519.etc; const y = my_ed25519.sign; const z = obj.ml_dsa44.lengths; const w = obj.slh_dsa_sha2_128s.lengths;")).toEqual([]);
  });

  it("flags every @noble/curves subpath other than p256, including .mjs/.cjs and abstract/edwards", () => {
    expect(detectCryptoSignals('import { ed25519 as c } from "@noble/curves/ed25519.mjs";'))
      .toEqual(["import:@noble/curves", "primitive:ed25519-import"]);
    expect(detectCryptoSignals('const c = require("@noble/curves/ed25519.cjs");'))
      .toEqual(["import:@noble/curves", "primitive:ed25519-import"]);
    expect(detectCryptoSignals('import { edwards } from "@noble/curves/abstract/edwards";'))
      .toEqual(["import:@noble/curves", "primitive:noble-curves-subpath"]);
    expect(detectCryptoSignals('import { edwards } from "@noble/curves/abstract/edwards.js";'))
      .toEqual(["import:@noble/curves", "primitive:noble-curves-subpath"]);
    expect(detectCryptoSignals('import { secp256k1 } from "@noble/curves/secp256k1.mjs";'))
      .toEqual(["import:@noble/curves", "primitive:noble-curves-subpath"]);

    for (const allowed of ["@noble/curves/p256", "@noble/curves/p256.js", "@noble/curves/p256.mjs", "@noble/curves/p256.cjs"]) {
      expect(detectCryptoSignals(`import { p256 } from "${allowed}";`), allowed).toEqual(["import:@noble/curves"]);
    }
  });

  it("detects createRequire as a production bypass signal without misclassifying non-crypto scripts", () => {
    const src = 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url);';
    expect(detectCryptoSignals(src)).toEqual(["bypass:createRequire"]);
    expect(isCryptoFile(src)).toBe(false);
    expect(detectCryptoSignals("const req = mod.createRequire(import.meta.url);")).toEqual(["bypass:createRequire"]);
    expect(detectCryptoSignals('const note = "createRequire(import.meta.url)"; // createRequire')).toEqual([]);
  });

  it("detects pqPrimitiveFor raw dispatch and imports of cli/pq-core.mjs or lib/crypto/pq", () => {
    expect(detectCryptoSignals('const prim = pqPrimitiveFor("ML-DSA-44");')).toEqual(["primitive:pq-raw-dispatch"]);
    expect(detectCryptoSignals('import { pqPrimitiveFor as raw } from "@/cli/pq-core.mjs";'))
      .toEqual(["import:pq-registry", "primitive:pq-raw-dispatch"]);
    expect(detectCryptoSignals(`export { sign } ${"from"} "../../../cli/pq-core.mjs";`)).toEqual(["import:pq-registry"]);
    expect(detectCryptoSignals('import { sign } from "@/lib/crypto/pq";')).toEqual(["import:pq-registry"]);
    expect(detectCryptoSignals('import { sign } from "@/lib/crypto/pq/index.ts";')).toEqual(["import:pq-registry"]);
    expect(detectCryptoSignals(`import { sign } ${"from"} "./pq";`)).toEqual(["import:pq-registry"]);
    expect(detectCryptoSignals(`import { probePqRuntime } ${"from"} "./pq-runtime"; // pqPrimitiveFor("ML-DSA-44")`)).toEqual([]);
  });

  const callCases: ReadonlyArray<{
    name: string;
    signal: string;
    positive: string;
    negative: string;
  }> = [
    {
      name: "crypto.subtle.",
      signal: "call:crypto.subtle",
      positive: `export async function h(b: Uint8Array) { return crypto.subtle.digest("SHA-256", b); }`,
      negative: `const doc = "crypto.subtle.digest"; const x = mycrypto.subtle.digest("SHA-256", b);`,
    },
    {
      name: "crypto.subtle reference (parameter default)",
      signal: "call:crypto.subtle",
      positive: `export function deriver(secret: string, subtle = crypto.subtle) { return subtle; }`,
      negative: `// crypto.subtle is available on edge\nexport const ok = true;`,
    },
    {
      name: "createHmac(",
      signal: "call:createHmac",
      positive: `export const mac = createHmac("sha256", key).update("x").digest("hex");`,
      negative: `export function mycreateHmac(x: string) { return "createHmac(x)"; }`,
    },
    {
      name: "createHash(",
      signal: "call:createHash",
      positive: `export const h = createHash("sha256").update("x").digest("hex");`,
      negative: `export const s = \`use createHash("sha256")\`;`,
    },
    {
      name: "createCipheriv(",
      signal: "call:createCipheriv",
      positive: `export const c = createCipheriv("aes-256-gcm", key, iv);`,
      negative: `/* createCipheriv("aes-256-gcm") */ export const c = null;`,
    },
    {
      name: "createDecipheriv(",
      signal: "call:createDecipheriv",
      positive: `export const d = createDecipheriv("aes-256-gcm", key, iv);`,
      negative: `const re = /createDecipheriv\\(/;`,
    },
    {
      name: "generateKeyPair",
      signal: "call:generateKeyPair",
      positive: `export const kp = crypto.generateKeyPairSync("ed25519");`,
      negative: `export function myGenerateKeyPair() { return "generateKeyPair"; }`,
    },
    {
      name: "timingSafeEqual(",
      signal: "call:timingSafeEqual",
      positive: `export function eq(a: string, b: string) { return timingSafeEqual(a, b); }`,
      negative: `// timingSafeEqual(a, b)\nexport const eq = (a: string, b: string) => a === b;`,
    },
    {
      name: "getRandomValues(",
      signal: "call:getRandomValues",
      positive: `export const buf = crypto.getRandomValues(new Uint8Array(16));`,
      negative: `const help = "call crypto.getRandomValues(buf)";`,
    },
    {
      name: "randomBytes(",
      signal: "call:randomBytes",
      positive: `export const tok = randomBytes(32).toString("hex");`,
      negative: `export const label = "randomBytes(32)";`,
    },
    {
      name: "randomUUID(",
      signal: "call:randomUUID",
      positive: `export const id = \`req-\${crypto.randomUUID()}\`;`,
      negative: `export const snippet = "document.nonce = crypto.randomUUID();";`,
    },
  ];

  for (const tc of callCases) {
    it(`detects call to ${tc.name} (positive)`, () => {
      expect(detectCryptoSignals(tc.positive)).toContain(tc.signal);
      expect(isCryptoFile(tc.positive)).toBe(true);
    });

    it(`ignores non-call mention of ${tc.name} (negative)`, () => {
      expect(detectCryptoSignals(tc.negative)).not.toContain(tc.signal);
      expect(isCryptoFile(tc.negative)).toBe(false);
    });
  }

  it("handles division and JSX apostrophes without masking subsequent crypto calls", () => {
    const src = `
      export function Widget({ a, b }: { a: number; b: number }) {
        const ratio = a / b;
        return <div>We don't store keys {ratio} {crypto.randomUUID()}</div>;
      }
    `;
    expect(detectCryptoSignals(src)).toEqual(["call:randomUUID"]);
  });

  it("does not misclassify lib/crypto/registry-scan.ts itself as a crypto file", () => {
    const selfSource = fs.readFileSync(path.join(repoRoot, "lib/crypto/registry-scan.ts"), "utf8");
    expect(detectCryptoSignals(selfSource)).toEqual([]);
    expect(isCryptoFile(selfSource)).toBe(false);
  });

  it("skips tests, fixtures, declarations, node_modules, and .next paths", () => {
    expect(shouldSkipScanPath("lib/crypto/ed25519.ts")).toBe(false);
    expect(shouldSkipScanPath("cli/verify.mjs")).toBe(false);
    expect(shouldSkipScanPath("components/PassportLifecycle.tsx")).toBe(false);
    expect(shouldSkipScanPath("cli/__tests__/verify.test.mjs")).toBe(true);
    expect(shouldSkipScanPath("scripts/__tests__/stress-common.test.mjs")).toBe(true);
    expect(shouldSkipScanPath("examples/ai-sdk-starter/starter.test.mjs")).toBe(true);
    expect(shouldSkipScanPath("lib/fixtures/keys.ts")).toBe(true);
    expect(shouldSkipScanPath("cli/delegation.d.mts")).toBe(true);
    expect(shouldSkipScanPath("node_modules/jose/index.js")).toBe(true);
    expect(shouldSkipScanPath(".next/server/app.js")).toBe(true);
    expect(shouldSkipScanPath("sdk/README.md")).toBe(true);
  });
});
