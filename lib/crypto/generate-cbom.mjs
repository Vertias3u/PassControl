#!/usr/bin/env node
// Generate a deterministic CycloneDX 1.6 Cryptographic Bill of Materials (CBOM)
// from lib/crypto/registry.ts and package.json. Writes JSON to stdout.
//
// Usage:
//   node lib/crypto/generate-cbom.mjs [--timestamp <ISO-8601>] [--out <file>]
//
// --out writes the file (creating its folder) instead of stdout. `npm run build`
// uses it for public/.well-known/cbom.json, so every deploy serves the CBOM of
// its own tree; the mirror sync uses it for the mirror's cbom.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripTypeScriptTypes } from "node:module";

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const CYCLONEDX_PRIMITIVE = {
  signature: "signature",
  mac: "mac",
  hash: "hash",
  ae: "ae",
  drbg: "drbg",
  comparison: "other",
  "key-agreement": "key-agree",
  other: "other",
};

const ALGORITHM_METADATA = {
  "AES-256-GCM": { primitive: "ae", parameterSetIdentifier: "256", mode: "gcm", nistQuantumSecurityLevel: 5 },
  CSPRNG: { primitive: "drbg" },
  Ed25519: { primitive: "signature", nistQuantumSecurityLevel: 0 },
  ES256: { primitive: "signature", parameterSetIdentifier: "256", nistQuantumSecurityLevel: 0 },
  "HMAC-SHA256": { primitive: "mac", parameterSetIdentifier: "256" },
  HS256: { primitive: "mac", parameterSetIdentifier: "256" },
  "ML-DSA-44": { primitive: "signature", parameterSetIdentifier: "44", nistQuantumSecurityLevel: 2 },
  "P-256": { primitive: "signature", parameterSetIdentifier: "256", nistQuantumSecurityLevel: 0 },
  RS256: { primitive: "signature", nistQuantumSecurityLevel: 0 },
  "SHA-256": { primitive: "hash", parameterSetIdentifier: "256" },
  "SLH-DSA-SHA2-128s": { primitive: "signature", parameterSetIdentifier: "128s", nistQuantumSecurityLevel: 1 },
  "constant-time-compare": { primitive: "other" },
};

function algorithmSlug(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function assertRepoRelativePath(repoRoot, filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error(`Invalid registry file path: ${JSON.stringify(filePath)}`);
  }
  if (path.isAbsolute(filePath) || filePath.includes("\\")) {
    throw new Error(`Registry file path must be POSIX repo-relative: ${filePath}`);
  }
  const normalized = path.posix.normalize(filePath);
  if (normalized === ".." || normalized.startsWith("../") || normalized !== filePath) {
    throw new Error(`Registry file path escapes repository or is non-canonical: ${filePath}`);
  }
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedFile = path.resolve(repoRoot, filePath);
  if (resolvedFile !== resolvedRoot && !resolvedFile.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Registry file path resolves outside repository: ${filePath}`);
  }
  return filePath;
}

export async function loadCryptoRegistry(repoRoot = defaultRepoRoot) {
  const registryPath = path.join(repoRoot, "lib/crypto/registry.ts");
  let mod;
  try {
    mod = await import(pathToFileURL(registryPath).href);
  } catch {
    const tsSource = fs.readFileSync(registryPath, "utf8");
    const jsSource = stripTypeScriptTypes(tsSource, { mode: "strip" });
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(jsSource, "utf8").toString("base64")}`;
    mod = await import(moduleUrl);
  }
  if (!Array.isArray(mod.CRYPTO_REGISTRY)) {
    throw new Error("lib/crypto/registry.ts did not export CRYPTO_REGISTRY array");
  }
  return mod.CRYPTO_REGISTRY;
}

function buildAlgorithmProperties(algorithm, uses) {
  const known = ALGORITHM_METADATA[algorithm];
  if (known) {
    const out = { primitive: known.primitive };
    if (known.parameterSetIdentifier !== undefined) out.parameterSetIdentifier = known.parameterSetIdentifier;
    if (known.mode !== undefined) out.mode = known.mode;
    if (known.nistQuantumSecurityLevel !== undefined) out.nistQuantumSecurityLevel = known.nistQuantumSecurityLevel;
    return out;
  }

  const first = uses[0];
  const primitive = CYCLONEDX_PRIMITIVE[first?.primitive] ?? "other";
  const out = { primitive };
  if (uses.some((use) => !use.quantumSafe)) {
    out.nistQuantumSecurityLevel = 0;
  }
  return out;
}

export async function generateCbom({ repoRoot = defaultRepoRoot, timestamp } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  if (typeof pkg.name !== "string" || !pkg.name || typeof pkg.version !== "string" || !pkg.version) {
    throw new Error("package.json must declare non-empty name and version");
  }

  const registry = await loadCryptoRegistry(repoRoot);
  const sortedUses = [...registry].sort((a, b) => a.id.localeCompare(b.id));

  const byAlgorithm = new Map();
  for (const use of sortedUses) {
    const list = byAlgorithm.get(use.algorithm) ?? [];
    list.push(use);
    byAlgorithm.set(use.algorithm, list);
  }

  const sortedAlgorithms = [...byAlgorithm.keys()].sort((a, b) => a.localeCompare(b));

  const algorithmComponents = sortedAlgorithms.map((algorithm) => {
    const uses = byAlgorithm.get(algorithm);
    const bomRef = `crypto/algorithm/${algorithmSlug(algorithm)}`;
    const quantumSafe = uses.every((u) => u.quantumSafe);
    const libraries = [...new Set(uses.map((u) => u.library))].sort((a, b) => a.localeCompare(b));
    const useIds = uses.map((u) => u.id).sort((a, b) => a.localeCompare(b));

    return {
      type: "cryptographic-asset",
      "bom-ref": bomRef,
      name: algorithm,
      cryptoProperties: {
        assetType: "algorithm",
        algorithmProperties: buildAlgorithmProperties(algorithm, uses),
      },
      properties: [
        { name: "passcontrol:quantumSafe", value: String(quantumSafe) },
        { name: "passcontrol:libraries", value: libraries.join(", ") },
        { name: "passcontrol:uses", value: useIds.join(", ") },
      ],
    };
  });

  const useComponents = sortedUses.map((use) => {
    const files = [...new Set(use.files.map((f) => assertRepoRelativePath(repoRoot, f)))].sort((a, b) =>
      a.localeCompare(b)
    );
    return {
      type: "library",
      "bom-ref": `crypto/use/${use.id}`,
      name: use.id,
      description: use.purpose,
      properties: [
        { name: "passcontrol:algorithm", value: use.algorithm },
        { name: "passcontrol:primitive", value: use.primitive },
        { name: "passcontrol:library", value: use.library },
        { name: "passcontrol:quantumSafe", value: String(use.quantumSafe) },
        ...files.map((file) => ({ name: "passcontrol:file", value: file })),
      ],
    };
  });

  const dependencies = [
    {
      ref: pkg.name,
      dependsOn: sortedUses.map((use) => `crypto/use/${use.id}`),
    },
    ...sortedUses.map((use) => ({
      ref: `crypto/use/${use.id}`,
      dependsOn: [`crypto/algorithm/${algorithmSlug(use.algorithm)}`],
    })),
    ...sortedAlgorithms.map((algorithm) => ({
      ref: `crypto/algorithm/${algorithmSlug(algorithm)}`,
      dependsOn: [],
    })),
  ];

  const metadata = {
    ...(timestamp ? { timestamp } : {}),
    component: {
      type: "application",
      "bom-ref": pkg.name,
      name: pkg.name,
      version: pkg.version,
    },
  };

  return {
    $schema: "http://cyclonedx.org/schema/bom-1.6.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata,
    components: [...algorithmComponents, ...useComponents],
    dependencies,
  };
}

function parseArgs(argv) {
  let timestamp;
  let out;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      out = argv[i + 1];
      if (!out) throw new Error("--out requires a file path");
      i++;
    } else if (arg === "--timestamp") {
      timestamp = argv[i + 1];
      if (!timestamp) throw new Error("--timestamp requires an ISO-8601 value");
      i++;
    } else if (arg.startsWith("--timestamp=")) {
      timestamp = arg.slice("--timestamp=".length);
      if (!timestamp) throw new Error("--timestamp requires an ISO-8601 value");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { timestamp, out };
}

export async function runCbomCli(args) {
  const { timestamp, out } = parseArgs(args);
  const bom = await generateCbom({ timestamp });
  const text = `${JSON.stringify(bom, null, 2)}\n`;
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, text);
  } else {
    process.stdout.write(text);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await runCbomCli(process.argv.slice(2));
}
