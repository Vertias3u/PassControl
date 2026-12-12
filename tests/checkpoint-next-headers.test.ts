import { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { beforeAll, expect, it } from "vitest";

// Use Next's Node response pipeline in process so the checks need no listening port.
const require = createRequire(import.meta.url);
const { getResolveRoutes } = require("next/dist/server/lib/router-utils/resolve-routes");
const { buildCustomRoute } = require("next/dist/server/lib/router-utils/filesystem");
const { default: loadRoutes } = require("next/dist/lib/load-custom-routes");
const { sendResponse } = require("next/dist/server/send-response");
const { NodeNextRequest, NodeNextResponse } = require("next/dist/server/base-http/node");
const immutable = "public, max-age=31536000, immutable";
const apiDefault = "private, no-store, max-age=0, must-revalidate";
const feed = "/api/public/v1/checkpoints";
let resolve: ReturnType<typeof getResolveRoutes>;

beforeAll(async () => {
  // @ts-expect-error The Next config is plain JavaScript.
  const { default: config } = await import("../next.config.mjs");
  const cfg = { ...config, basePath: "" };
  const routes = await loadRoutes(cfg);
  const fsChecker = {
    buildId: "test",
    headers: routes.headers.map((route: object) => buildCustomRoute("header", route, "", false)),
    redirects: [],
    rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
    getMiddlewareMatchers: () => undefined,
    getItem: async () => undefined,
    getDynamicRoutes: () => [],
    handleLocale: (pathname: string) => ({ pathname }),
  };
  resolve = getResolveRoutes(fsChecker, cfg, { dev: true, hostname: "localhost", port: 3000 }, {}, {}, () => {});
});

async function emittedHeaders(path: string, routeCache: string) {
  const request = new IncomingMessage(new Socket());
  request.url = path;
  request.method = "GET";
  request.headers.host = "localhost";
  const response = new ServerResponse(request);
  const { resHeaders } = await resolve({ req: request, res: response, isUpgradeReq: false, invokedOutputs: new Set() });
  for (const [key, value] of Object.entries(resHeaders)) response.setHeader(key, value as string);
  await sendResponse(new NodeNextRequest(request), new NodeNextResponse(response),
    new Response(null, { headers: { "cache-control": routeCache } }));
  return Object.fromEntries(Object.entries(response.getHeaders())
    .map(([key, value]) => [key, Array.isArray(value) ? value.join(", ") : String(value)]));
}

it.each([feed, feed + "/1", "/api/public/v1/receipts/example/inclusion"])(
  "emits the route cache policy and cross-origin access for %s", async path => {
    for (const cache of [immutable, "no-store"]) {
      expect(await emittedHeaders(path, cache)).toMatchObject({
        "cache-control": cache,
        "cross-origin-resource-policy": "cross-origin",
        "content-security-policy": expect.stringContaining("default-src 'none'"),
      });
    }
  }
);

it.each(["/api", "/api/checkpoints/build", "/api/public/v1/archive/inclusion",
  feed + "/1/other", feed + "-other", "/api/public/v1/receipts/example/inclusion/other",
  "/api/public/v1/receipts/example", "/api/v1/openai/chat/completions"])(
  "preserves the API defaults for %s even when its handler sets Cache-Control", async path => {
    expect(await emittedHeaders(path, immutable)).toMatchObject({
      "cache-control": apiDefault,
      "cross-origin-resource-policy": "same-origin",
      "content-security-policy": expect.stringContaining("default-src 'none'"),
    });
  }
);
