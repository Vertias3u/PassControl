// Owner decision 2026-11-24: a public profile has ONE address, /@handle.
// /u/<handle> is only the page's internal home (Next cannot name a folder `@x`);
// requested directly, it must permanently redirect, never serve a duplicate page.
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { middleware } from "@/middleware";

const saved = { url: process.env.NEXT_PUBLIC_SUPABASE_URL, anon: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
beforeEach(() => {
  // A stranger's profile visit must never reach the session gate.
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
});
afterEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = saved.anon;
});

it("redirects /u/<handle> permanently to /@<handle>", async () => {
  for (const [from, to] of [["/u/nas", "/@nas"], ["/u/Some_One", "/@some_one"], ["/u/nas/", "/@nas"]]) {
    const res = await middleware(new NextRequest(`https://passcontrol.vertias.eu${from}`));
    expect(res.status, from).toBe(308);
    expect(new URL(res.headers.get("location")!).pathname, from).toBe(to);
    expect(res.headers.get("set-cookie"), from).toBeNull();
  }
});

it("keeps the query string on the redirect", async () => {
  const res = await middleware(new NextRequest("https://passcontrol.vertias.eu/u/nas?ref=x"));
  expect(res.status).toBe(308);
  expect(new URL(res.headers.get("location")!).search).toBe("?ref=x");
});

it("still serves /@<handle> by rewriting onto the page", async () => {
  const res = await middleware(new NextRequest("https://passcontrol.vertias.eu/@nas"));
  expect(res.status).toBe(200);
  expect(res.headers.get("x-middleware-rewrite")).toMatch(/\/u\/nas$/);
});

it("does not redirect a /u/ path that is not handle-shaped: it falls through to the ordinary gate", async () => {
  // With Supabase settings removed, reaching the gate is observable as its own error.
  for (const p of ["/u/x", "/u/nas/extra", "/u/"]) {
    await expect(middleware(new NextRequest(`https://passcontrol.vertias.eu${p}`)), p).rejects.toThrow(/URL and Key/);
  }
});
