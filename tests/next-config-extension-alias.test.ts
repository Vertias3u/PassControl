import { it, expect } from "vitest";
// @ts-expect-error -- next.config.mjs is untyped JavaScript; the test reads only `webpack`.
import nextConfig from "../next.config.mjs";

// The SDK is written for NodeNext (sdk/verify.ts imports "./door.js", which is
// door.ts until npm compiles it). tsc and vitest map .js to .ts; Next's webpack
// does not, so without this alias every page that loads the SDK fails with
// "Module not found: Can't resolve './door.js'" while the whole suite stays green.
it("lets the app bundle NodeNext-style .js imports of TypeScript SDK files", () => {
  const config = (nextConfig as { webpack: (c: unknown) => any }).webpack({ resolve: {}, module: { rules: [] } });
  expect(config.resolve.extensionAlias[".js"]).toEqual([".ts", ".tsx", ".js"]);
});
