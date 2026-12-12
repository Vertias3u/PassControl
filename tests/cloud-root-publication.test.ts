import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
// @ts-expect-error The Next config is plain JavaScript.
import nextConfig from "../next.config.mjs";
// @ts-expect-error The release script is plain JavaScript.
import { checkReleaseIntegrity } from "../scripts/check-release-integrity.mjs";
import { signedPqJws } from "./support/pq-instance-fixture";
import { certifyInstanceKey, deriveKeyPair, deriveRoot, INSTANCE_ALG, jwkThumbprint, publicKeyToJwk, rootJwk } from "../cli/pq-core.mjs";
import { PQ_ANCHOR_PATH } from "../cli/artifact-jwks.mjs";

it("blocks release while the Cloud root ceremony is pending", () => {
  const result = spawnSync(process.execPath, ["scripts/check-release-integrity.mjs"], { encoding: "utf8" });
  const pin = JSON.parse(readFileSync("cli/cloud-root.json", "utf8"));
  if (pin.thumbprint === "") {
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/root ceremony.*publish the anchor.*T0\.3/i);
  } else {
    expect(result.status).toBe(0);
  }
  const fixture = mkdtempSync(join(tmpdir(), "cloud-root-release-"));
  try {
    mkdirSync(join(fixture, "cli"));
    const readme = existsSync("PUBLIC_README.md") ? "PUBLIC_README.md" : "README.md";
    for (const file of ["package.json", readme]) cpSync(file, join(fixture, file));
    const pinFile = join(fixture, "cli/cloud-root.json");
    writeFileSync(pinFile, JSON.stringify({ ...pin, thumbprint: "" }));
    expect(checkReleaseIntegrity(fixture)).toEqual([expect.stringMatching(/T0\.3/)]);
    writeFileSync(pinFile, JSON.stringify({ ...pin, thumbprint: Buffer.alloc(32, 7).toString("base64url") }));
    expect(checkReleaseIntegrity(fixture)).toEqual([]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("serves the optional publication as a public static file and packages it when present", async () => {
  const file = "public" + PQ_ANCHOR_PATH;
  expect(JSON.parse(readFileSync("package.json", "utf8")).files).toContain(file);
  expect(readFileSync("scripts/check-npm-package.mjs", "utf8")).toContain(file);
  expect(await nextConfig.headers()).toContainEqual({
    source: PQ_ANCHOR_PATH, headers: [{ key: "Access-Control-Allow-Origin", value: "*" }],
  });
  expect(existsSync("app" + PQ_ANCHOR_PATH)).toBe(false);
  const { config } = await import("../middleware");
  expect(config.matcher.some(pattern => new RegExp(`^${pattern}$`).test(PQ_ANCHOR_PATH))).toBe(false);
  const { default: MissingPage } = await import("../app/[...missing]/page");
  expect(MissingPage).toThrow(expect.objectContaining({ digest: expect.stringMatching(/;404$/) }));
});

it("uses the embedded Cloud pin only for its configured issuer", async () => {
  const config = JSON.parse(readFileSync("cli/cloud-root.json", "utf8"));
  const rootSeed = Buffer.alloc(48, 71).toString("base64url");
  const root = rootJwk(deriveRoot(rootSeed).publicKey);
  const fixturePin = jwkThumbprint(root);
  const key = deriveKeyPair(INSTANCE_ALG, Buffer.alloc(32, 72));
  const jwk = publicKeyToJwk(key);
  const kid = jwkThumbprint(jwk);
  const now = Math.floor(Date.now() / 1000);
  const keys = [{ ...root, kid: fixturePin, pc_use: "root" }, {
    ...jwk, kid, use: "sig", pc_cert: certifyInstanceKey({
      issuer: config.issuer, rootSeed, key: jwk, use: "instance", nbf: now - 60,
    }),
  }];
  const token = signedPqJws(key, { alg: INSTANCE_ALG, typ: "passcontrol-receipt+jwt", kid }, {
    iss: config.issuer, iat: now, ver: 6, sub: "slh1." + root.pub, jti: "r", agid: "a", prov: "openai",
    mth: "POST", path: "/v1/chat", cost: 0, use: { in: 0, out: 0 }, res: { status: "ok", http: 200 },
    vjti: "v", auth: { kind: "passport", prf: true },
  });
  const explicitPin = Buffer.alloc(32, 8).toString("base64url");

  if (existsSync("conformance/python/pq_core.py")) {
    const python = spawnSync("python3", ["-B", "-c", `
import json
import sys
sys.path.insert(0, "conformance/python")
import stamp
args = json.load(sys.stdin)
assert (stamp.pq_core.DEFAULT_AGENT_ISSUER, stamp.pq_core.CLOUD_ROOT_THUMBPRINT) == (args["issuer"], args["thumbprint"])
for pin, expected in (("", "root_not_pinned"), (args["fixturePin"], "ok")):
    stamp.pq_core.CLOUD_ROOT_THUMBPRINT = pin
    try:
        stamp.verify_artifact(args["token"], "receipt", args["keys"], args["issuer"], {})
        verdict = "ok"
    except stamp.Refusal as error:
        verdict = str(error)
    assert verdict == expected, verdict
`], { input: JSON.stringify({ ...config, fixturePin, token, keys }), encoding: "utf8" });
    expect(python.status, python.stderr).toBe(0);
  }

  for (const thumbprint of ["", fixturePin]) {
    vi.resetModules();
    vi.doMock("../cli/cloud-root.json", () => ({ default: { ...config, thumbprint } }));
    try {
      const { findPinnedRoot } = await import("../cli/pq-artifact-verification.mjs");
      const { DEFAULT_AGENT_ISSUER } = await import("../sdk/door");
      expect(DEFAULT_AGENT_ISSUER).toBe(config.issuer);
      expect(findPinnedRoot(undefined, config.issuer).pin).toBe(thumbprint || undefined);
      expect(findPinnedRoot({}, "https://self-host.example").pin).toBeUndefined();
      expect(findPinnedRoot({ [config.issuer + "/"]: explicitPin }, config.issuer).pin).toBe(explicitPin);
      expect(findPinnedRoot({ [config.issuer]: "invalid" }, config.issuer).pin).toBeNull();

      const sdk = await import("../sdk/verify");
      // @ts-expect-error The standalone CLI module is plain JavaScript.
      const cli = await import("../cli/verify.mjs");
      const fetch = vi.fn(async (url: RequestInfo | URL) => {
        expect(String(url)).toBe(config.issuer + "/.well-known/jwks.json");
        return Response.json({ keys });
      });
      const expected = thumbprint ? { ok: true } : { ok: false, reason: "root_not_pinned" };
      expect(await sdk.verifyReceipt(token, { trustedIssuers: [config.issuer], fetch, checkpoint: false }))
        .toMatchObject(expected);
      expect(await cli.verifyReceipt(token, { issuer: config.issuer, fetch, checkpoint: false }))
        .toMatchObject(expected);
    } finally {
      vi.doUnmock("../cli/cloud-root.json");
    }
  }
});
