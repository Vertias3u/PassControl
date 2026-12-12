import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { ModuleKind, transpileModule } from "typescript";
import { GET } from "@/app/llms.txt/route";
import { PROVIDERS } from "@/lib/providers";
import { providerDisplayName } from "@/lib/model-display";
import { RELEASE_SERIES } from "@/lib/version";

describe("llms.txt product description", () => {
  it("names every supported provider using the shared display labels", async () => {
    const text = await GET().text();
    const line = text.split("\n").find((line) => line.startsWith("- Providers: "));
    expect(line).toBeDefined();
    expect(line?.slice("- Providers: ".length).replace(/\.$/, "").split(", "))
      .toEqual(PROVIDERS.map(providerDisplayName));
  });

  it("explains local servers and the operator gate", async () => {
    const text = await GET().text();
    expect(text).toContain("OpenAI-compatible local servers such as Ollama / LM Studio");
    expect(text).toContain("self-hosting with operator opt-in");
  });

  it("describes shipped worker, subscription, guard, receipt and stop features before limits", async () => {
    const text = await GET().text();
    const section = text.split("## What it does\n")[1]?.split("## Capabilities and limits")[0];
    expect(section).toBeDefined();
    for (const feature of [
      "Delegate to worker agents", "Claude Code subscription mode", "tool rules",
      '"Ask me first"', "Injection guard", "Signed receipts", "public verifiers",
      "Kill switch and suspension",
    ]) {
      expect(section).toContain(feature);
    }
    expect(text).toContain("default fail-open; an operator can choose fail-closed.");
    expect(text).not.toContain("curate:");
  });

  it("keeps a working self-host response after the script's marker transforms", async () => {
    // Mirror only the two source transforms at curate-public.sh:930 and :956–968.
    // Never run the curation script or write a curated tree in this test.
    const mark = "curate:";
    const source = readFileSync(new URL("../app/llms.txt/route.ts", import.meta.url), "utf8")
      .replace(new RegExp(`^[^\\n]*${mark}private-start.*?${mark}private-end[^\\n]*\\n`, "gms"), "");
    let inside = false;
    const curated = source.split("\n").flatMap((line) => {
      if (line.includes(`${mark}public-only-start`)) { inside = true; return []; }
      if (line.includes(`${mark}public-only-end`)) { inside = false; return []; }
      return [inside ? line.replace(/^(\s*)(?:\/\/ ?|# ?|-- ?)/, "$1") : line];
    }).join("\n");
    const exports: { GET?: () => Response } = {};
    const modules: Record<string, unknown> = {
      "@/lib/providers": { PROVIDERS },
      "@/lib/model-display": { providerDisplayName },
      "@/lib/version": { RELEASE_SERIES },
    };
    runInNewContext(transpileModule(curated, { compilerOptions: { module: ModuleKind.CommonJS } }).outputText, {
      exports, Response,
      require: (id: string) => {
        if (!(id in modules)) throw new Error(`Unexpected curated import: ${id}`);
        return modules[id];
      },
    });
    expect(exports.GET).toBeTypeOf("function");
    const text = await exports.GET!().text();
    const section = text.split("## What it does\n")[1]?.split("## Capabilities and limits")[0];
    expect(section?.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(6);
    expect(text).toContain(PROVIDERS.map(providerDisplayName).join(", "));
    expect(text).toContain("default fail-open; an operator can choose fail-closed. Persistence/no-eviction matters.");
    expect(text).not.toMatch(/\(Cloud\)|\/proofs|\/updates|PassControl Cloud runs|curate:/);
  });
});
