import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    xdgConfigRoot: string;
  }
}

export default async function setup(project: TestProject) {
  const root = await mkdtemp(join(tmpdir(), "passcontrol-vitest-"));
  project.provide("xdgConfigRoot", root);
  return () => rm(root, { recursive: true, force: true });
}
