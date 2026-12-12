import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CRYPTO_REGISTRY } from "@/lib/crypto/registry";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const generatorPath = path.join(repoRoot, "lib/crypto/generate-cbom.mjs");
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
  name: string;
  version: string;
};

function runGenerator(args: string[] = []): string {
  return execFileSync(process.execPath, [generatorPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

describe("CycloneDX 1.6 CBOM generator", () => {
  it("emits valid CycloneDX 1.6 metadata derived from package.json", () => {
    const raw = runGenerator();
    const bom = JSON.parse(raw) as {
      bomFormat: string;
      specVersion: string;
      version: number;
      metadata: {
        timestamp?: string;
        component: { type: string; name: string; version: string; "bom-ref": string };
      };
    };

    expect(bom.bomFormat).toBe("CycloneDX");
    expect(bom.specVersion).toBe("1.6");
    expect(bom.version).toBe(1);
    expect(bom.metadata.timestamp).toBeUndefined();
    expect(bom.metadata.component).toEqual({
      type: "application",
      "bom-ref": pkg.name,
      name: pkg.name,
      version: pkg.version,
    });
  });

  it("includes every distinct registry algorithm exactly once as a cryptographic-asset", () => {
    const bom = JSON.parse(runGenerator()) as {
      components: Array<{
        type: string;
        "bom-ref": string;
        name: string;
        cryptoProperties?: {
          assetType: string;
          algorithmProperties: {
            primitive: string;
            parameterSetIdentifier?: string;
            nistQuantumSecurityLevel?: number;
          };
        };
      }>;
    };

    const expectedAlgorithms = [...new Set(CRYPTO_REGISTRY.map((entry) => entry.algorithm))].sort((a, b) =>
      a.localeCompare(b)
    );
    const cryptoAssets = bom.components.filter((component) => component.type === "cryptographic-asset");
    const actualAlgorithms = cryptoAssets.map((component) => component.name);

    expect(actualAlgorithms).toEqual(expectedAlgorithms);
    expect(new Set(actualAlgorithms).size).toBe(expectedAlgorithms.length);

    for (const asset of cryptoAssets) {
      expect(asset.cryptoProperties?.assetType).toBe("algorithm");
      expect(typeof asset.cryptoProperties?.algorithmProperties.primitive).toBe("string");
    }

    const byName = new Map(cryptoAssets.map((asset) => [asset.name, asset]));
    expect(byName.get("Ed25519")?.cryptoProperties?.algorithmProperties.nistQuantumSecurityLevel).toBe(0);
    expect(byName.get("ES256")?.cryptoProperties?.algorithmProperties.nistQuantumSecurityLevel).toBe(0);
    if (expectedAlgorithms.includes("P-256")) {
      expect(byName.get("P-256")?.cryptoProperties?.algorithmProperties.nistQuantumSecurityLevel).toBe(0);
    }
    expect(byName.get("AES-256-GCM")?.cryptoProperties?.algorithmProperties.parameterSetIdentifier).toBe("256");
    expect(byName.get("SHA-256")?.cryptoProperties?.algorithmProperties.parameterSetIdentifier).toBe("256");
  });

  it("links every registry use and repo-relative file to its algorithm without leaking external paths", () => {
    const raw = runGenerator();
    expect(raw).not.toContain(repoRoot);
    expect(raw).not.toContain("/Users/");
    expect(raw).not.toContain("/home/");

    const bom = JSON.parse(raw) as {
      components: Array<{
        type: string;
        "bom-ref": string;
        name: string;
        description?: string;
        properties?: Array<{ name: string; value: string }>;
      }>;
      dependencies: Array<{ ref: string; dependsOn: string[] }>;
    };

    const assetRefs = new Set(
      bom.components.filter((c) => c.type === "cryptographic-asset").map((c) => c["bom-ref"])
    );
    const useComponents = new Map(
      bom.components.filter((c) => c["bom-ref"].startsWith("crypto/use/")).map((c) => [c.name, c])
    );
    const depsByRef = new Map(bom.dependencies.map((d) => [d.ref, d.dependsOn]));

    expect(useComponents.size).toBe(CRYPTO_REGISTRY.length);
    for (const entry of CRYPTO_REGISTRY) {
      const comp = useComponents.get(entry.id);
      expect(comp, `missing use component for ${entry.id}`).toBeDefined();
      expect(comp?.description).toBe(entry.purpose);

      const fileProps = (comp?.properties ?? [])
        .filter((prop) => prop.name === "passcontrol:file")
        .map((prop) => prop.value);
      expect(fileProps.length).toBeGreaterThan(0);

      for (const file of fileProps) {
        expect(path.isAbsolute(file)).toBe(false);
        expect(file.startsWith("..")).toBe(false);
        const resolved = path.resolve(repoRoot, file);
        expect(resolved.startsWith(`${repoRoot}${path.sep}`)).toBe(true);
        expect(fs.existsSync(resolved)).toBe(true);
      }

      const targetRefs = depsByRef.get(`crypto/use/${entry.id}`) ?? [];
      expect(targetRefs.length).toBe(1);
      expect(assetRefs.has(targetRefs[0]!)).toBe(true);
    }
  });

  it("is byte-for-byte deterministic across runs and accepts an optional --timestamp", () => {
    const first = runGenerator();
    const second = runGenerator();
    expect(first).toBe(second);

    const stamped = JSON.parse(runGenerator(["--timestamp", "2026-12-07T00:00:00Z"])) as {
      metadata: { timestamp?: string };
    };
    expect(stamped.metadata.timestamp).toBe("2026-12-07T00:00:00Z");
  });
});

// 2.1.0 publishes the CBOM (owner D9, 2026-12-06): every build generates
// public/.well-known/cbom.json from the deployed tree's own registry, so Cloud and
// each self-host serve the crypto their own code uses. The mirror's cbom.json is
// checked in scripts/__tests__/mirror-cbom.test.mjs. Never typed by hand, never committed.
describe("CBOM publication", () => {
  it("--out writes the same CBOM to a file, creating its folder, and prints nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cbom-out-"));
    try {
      const target = path.join(dir, "nested", ".well-known", "cbom.json");
      const printed = runGenerator(["--out", target]);
      expect(printed).toBe("");
      expect(fs.readFileSync(target, "utf8")).toBe(runGenerator());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("every build generates /.well-known/cbom.json before next build", () => {
    const scripts = (JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(scripts.build).toBe("node lib/crypto/generate-cbom.mjs --out public/.well-known/cbom.json && next build");
  });

  it("the generated file is ignored by git, so no stale copy is committed", () => {
    // Ask git about this tree's .gitignore in a scratch repository, so the check also
    // runs where the tree is not a git checkout (the mirror's pre-publish gate).
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cbom-ignore-"));
    fs.copyFileSync(path.join(repoRoot, ".gitignore"), path.join(scratch, ".gitignore"));
    execFileSync("git", ["init", "-q"], { cwd: scratch });
    const ignored = execFileSync("git", ["check-ignore", "public/.well-known/cbom.json"], { cwd: scratch, encoding: "utf8" });
    fs.rmSync(scratch, { recursive: true, force: true });
    expect(ignored.trim()).toBe("public/.well-known/cbom.json");
  });

});
