import { configDefaults, defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Resolve the `@/…` path alias (same as tsconfig `paths`) so tests can import app
// and lib modules the way the app does. Existing relative-import tests are
// unaffected; this only adds resolution for the `@` prefix.
const databaseTests = ["tests/**/*.db.test.{ts,tsx,js,mjs}", "tests/proxy-endpoint-postgrest.test.ts"];
const lane = process.env.PASSCONTROL_TEST_LANE;
if (lane && !["unit", "database"].includes(lane)) throw new Error(`Unknown test lane: ${lane}`);

export default defineConfig({
  test: {
    // Both CI jobs are required: verify runs unit/Redis, rls runs real DB tests.
    ...(lane === "database" ? { include: databaseTests } : {}),
    // The promise lane runs on its own (npm run test:promises); test:release requires it.
    exclude: [...configDefaults.exclude, "tests/promises/**", ...(lane === "unit" ? databaseTests : [])],
    reporters: ["default", "./tests/support/skip-reporter.ts"],
    allowOnly: false,
    // Several security/release tests intentionally spawn npm, bash, and one
    // stubbed psql process per migration. Unbounded file parallelism turns the
    // 5s assertion timeout into a CPU-contention lottery on CI and developer
    // laptops without making the product checks more rigorous.
    maxWorkers: 4,
    testTimeout: 15_000,
    // The instance address passport proofs are checked against (owner 2026-11-24).
    env: { PASSCONTROL_ISSUER: "http://localhost:3000" },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL(".", import.meta.url)),
    },
  },
  // tsconfig sets `jsx: "preserve"` because Next compiles the JSX itself. Vitest
  // has no Next in front of it, so a test that RENDERS a component — rather than
  // grepping its source — cannot parse the .tsx without being told the
  // transform. Additive: no existing test imports a component.
  oxc: {
    jsx: { runtime: "automatic", importSource: "react" },
  },
});
