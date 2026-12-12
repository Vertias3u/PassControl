import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../bin/passcontrol.mjs", import.meta.url));
const file = fileURLToPath(new URL("../../tests/fixtures/checkpoints.json", import.meta.url));
const { issuer, pin, receipt } = JSON.parse(readFileSync(file, "utf8"));

it.each([[false, "Sealing within the hour."], [true, "Post-quantum final."]])(
  "reports finality from verified publication (sealed=%s)",
  (sealed, status) => {
    const mock = `
      import { readFileSync } from "node:fs";
      const v = JSON.parse(readFileSync(${JSON.stringify(file)}, "utf8"));
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname;
        if (path === "/.well-known/jwks.json") return Response.json(v.jwks);
        if (path === "/api/public/v1/receipts/" + v.jti + "/inclusion") {
          return ${sealed} ? Response.json(v.inclusion) : Response.json({ error: { code: "pending" } }, { status: 404 });
        }
        if (path === "/api/public/v1/checkpoints") return Response.json({ checkpoints: [], next_after: null });
        if (path === "/api/public/v1/checkpoints/1") return Response.json({ seq: 1, jws: v.checkpoints.sealed });
        if (path === "/api/public/v1/checkpoints/0") return Response.json({ seq: 0, jws: v.previous });
        throw new Error("unexpected lookup");
      };
    `;
    const result = spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(mock),
      cli, "verify", "receipt", receipt, "--issuer", issuer, "--root-thumbprint", pin,
    ], { encoding: "utf8", timeout: 5000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(status);
  },
);
