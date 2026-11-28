import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { openrouterCeilingFor } from "@/lib/providers/openrouter-price";

// Whole-repo review 2026-11-25 (Codex b1, Low): the keyless price lookup followed
// redirects, so a listing that answered with a cross-host redirect sent this gateway
// to a host nobody chose. No key rides on it; it is refused anyway.
describe("the OpenRouter price lookup", () => {
  it("never follows a redirect", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.invalid/" } }));
    const cache = { get: async () => null, set: async () => undefined };
    expect(await openrouterCeilingFor("openai/gpt-4o-mini", { fetch: fetch as never, cache: cache as never })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.redirect).toBe("manual");
  });
});
