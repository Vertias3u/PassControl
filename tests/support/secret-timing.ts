import { expect } from "vitest";

type Run = () => unknown;

const SAMPLES = 4;
const MAX_8X_GROWTH = 14;

// Thread CPU time excludes time spent off-core while other test workers run.
// Older Node versions can still sample wall time.
function nowMs(): number {
  if (typeof process.threadCpuUsage !== "function") return performance.now();
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1_000;
}

async function elapsed(run: Run): Promise<number> {
  const start = nowMs();
  await run();
  return nowMs() - start;
}

export async function expectWithinBudget(run: Run, maxMs: number): Promise<void> {
  await run();
  let best = Infinity;
  for (let i = 0; i < SAMPLES; i++) best = Math.min(best, await elapsed(run));
  expect(best, `fastest run: ${best.toFixed(1)} ms`).toBeLessThan(maxMs);
}

export async function expectLinearGrowth(small: Run, large: Run, maxMs: number): Promise<void> {
  await small();
  await large();

  // Alternate which size runs first. The minimum discounts pauses and GC outliers.
  let smallMs = Infinity;
  let largeMs = Infinity;
  for (let i = 0; i < SAMPLES; i++) {
    if (i % 2 === 0) {
      smallMs = Math.min(smallMs, await elapsed(small));
      largeMs = Math.min(largeMs, await elapsed(large));
    } else {
      largeMs = Math.min(largeMs, await elapsed(large));
      smallMs = Math.min(smallMs, await elapsed(small));
    }
  }
  const ratio = largeMs / smallMs;
  const times = `${smallMs.toFixed(1)} ms → ${largeMs.toFixed(1)} ms`;
  expect(ratio, `8x the input cost ${ratio.toFixed(1)}x the time (${times})`).toBeLessThan(MAX_8X_GROWTH);
  expect(largeMs, `fastest runs: ${times}`).toBeLessThan(maxMs);
}
