import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../bin/passcontrol.mjs", import.meta.url));

it("runs the checkpoint builder against the explicit issuer with no credentials", () => {
  const mock = `
    globalThis.fetch = async (url, options) => {
      if (String(url) !== "https://self-host.example/api/checkpoints/build" ||
          options.method !== "POST" || options.headers || options.body ||
          options.redirect !== "error") throw Error("Unexpected request");
      return Response.json({ sealed: 0 });
    };
  `;
  const result = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(mock),
    cli, "checkpoints", "build", "--issuer", "https://self-host.example", "--json",
  ], { encoding: "utf8", timeout: 5000 });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ sealed: 0 });
});
