import { expect, it } from "vitest";
import { forwardableRequestHeaders } from "../sidecar.mjs";

it("copies end-to-end request fields and leaves connection metadata behind", () => {
  expect(forwardableRequestHeaders({
    connection: "Keep-Alive, X-Local-Trace, x-local-option",
    "x-local-trace": "local",
    "x-local-option": "local",
    "transfer-encoding": "chunked",
    te: "trailers",
    trailer: "Server-Timing",
    upgrade: "example",
    "proxy-connection": "keep-alive",
    "keep-alive": "timeout=5",
    "content-type": "application/json",
    "x-request-id": "test-request",
  })).toEqual({
    "content-type": "application/json",
    "x-request-id": "test-request",
  });
});
