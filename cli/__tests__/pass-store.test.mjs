import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { expect, it } from "vitest";
import { isolatedChildEnv } from "../../tests/support/isolated-child-env.mjs";
import { createFilePassStore } from "../pass-store.mjs";

it("keeps the default pass store outside the real home, including in child processes", async () => {
  const configHome = process.env.XDG_CONFIG_HOME;
  expect(configHome).toBeTruthy();
  const directory = join(realpathSync(configHome), "passcontrol", "passes");
  const fromHome = relative(realpathSync(homedir()), directory);
  expect(isAbsolute(fromHome) || fromHome.startsWith(`..${sep}`)).toBe(true);

  const key = "a".repeat(64);
  const entry = { v: 1, certificate: "test certificate", seed: "test seed" };
  const store = createFilePassStore(directory);
  await store.save(key, entry);
  try {
    expect(await createFilePassStore().load(key)).toEqual(entry);
    const moduleUrl = new URL("../pass-store.mjs", import.meta.url).href;
    const probe = `
      import { homedir } from "node:os";
      import { createFilePassStore } from ${JSON.stringify(moduleUrl)};
      const entry = await createFilePassStore().load(${JSON.stringify(key)});
      console.log(JSON.stringify({ home: homedir(), entry }));
    `;
    const args = ["--input-type=module", "-e", probe];
    const inherited = execFileSync(process.execPath, args, { encoding: "utf8" });
    expect(JSON.parse(inherited).entry).toEqual(entry);
    const minimal = execFileSync(process.execPath, args, { encoding: "utf8", env: isolatedChildEnv() });
    expect(JSON.parse(minimal)).toEqual({ home: configHome, entry });
  } finally {
    await store.clear(key);
  }
});
