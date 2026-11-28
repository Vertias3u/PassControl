// Same-page hash clicks on the dashboard must open the collapsed section they
// point at. Next's <Link> calls preventDefault on its click, and React listens on
// `document`, so a bubble-phase listener that ignores prevented clicks never sees
// a Link click at all. The decision is a pure function so it can be tested here.
import { describe, expect, it } from "vitest";
import { samePageHashOf } from "@/lib/hash-landing";

const here = { origin: "https://pc.test", pathname: "/dashboard", href: "https://pc.test/dashboard" };
const click = (over: Partial<{ defaultPrevented: boolean; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) =>
  ({ defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over });

describe("samePageHashOf", () => {
  it("returns the hash of a same-page link even when Next has prevented the click", () => {
    expect(samePageHashOf(click({ defaultPrevented: true }), "/dashboard#spend", here)).toBe("#spend");
  });
  it("ignores other pages, modified clicks and links without a hash", () => {
    expect(samePageHashOf(click(), "/dashboard/approvals#x", here)).toBeNull();
    expect(samePageHashOf(click(), "https://other.test/dashboard#spend", here)).toBeNull();
    expect(samePageHashOf(click({ metaKey: true }), "/dashboard#spend", here)).toBeNull();
    expect(samePageHashOf(click({ button: 1 }), "/dashboard#spend", here)).toBeNull();
    expect(samePageHashOf(click(), "/dashboard", here)).toBeNull();
  });
});
