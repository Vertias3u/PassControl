import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { inject } from "vitest";

const directory = join(inject("xdgConfigRoot"), `worker-${process.env.VITEST_WORKER_ID}`);
mkdirSync(directory, { recursive: true, mode: 0o700 });
// Use the process environment so CLI subprocesses inherit the same config root.
process.env.XDG_CONFIG_HOME = directory;
