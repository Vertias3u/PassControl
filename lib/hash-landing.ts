// Land an in-page jump that arrived by client navigation (sprint T4).
//
// The dashboard and agent routes have a loading.tsx, so a Link to
// `/dashboard/agents/<id>#agent-policy-lab` first renders the loading skeleton.
// Next looks for the hash target there, finds nothing, and leaves the page at the
// top; the real sections stream in afterwards and nothing scrolls again. A full
// page load is unaffected (the browser scrolls once the element exists).
//
// This runs when the real page mounts. It scrolls the target into view at once
// (its CSS scroll-margin applies), then keeps it there while content above it
// changes the layout, and lets go at the person's first scroll, key or touch, or
// after HOLD_MS. Instant rather than smooth: a smooth animation started before a
// layout shift heads for a position that no longer holds the target.

const HOLD_MS = 2500;
const LET_GO_ON = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

interface Target {
  scrollIntoView(options: { block: "start"; behavior: "instant" }): void;
}

export interface DetailsNode {
  tagName?: string;
  open?: boolean;
  parentElement: DetailsNode | null;
}

/**
 * Opens every enclosing <details> element (including the target itself if it is
 * one) for an in-page hash so deep links to folded sections land visibly.
 */
export function openEnclosingDetails<T extends DetailsNode>(
  hash: string,
  doc: { getElementById(id: string): T | null }
): T | null {
  let id: string;
  try {
    id = decodeURIComponent(hash.replace(/^#/, ""));
  } catch {
    return null;
  }
  if (!id) return null;
  const target = doc.getElementById(id);
  if (!target) return null;
  let current: DetailsNode | null = target;
  while (current) {
    if (current.tagName?.toUpperCase() === "DETAILS") {
      current.open = true;
    }
    current = current.parentElement;
  }
  return target;
}

export interface HashLandingWindow {
  location: { hash: string };
  document: { getElementById(id: string): Target | null; body: unknown };
  addEventListener(type: string, listener: () => void, options?: { passive?: boolean }): void;
  removeEventListener(type: string, listener: () => void): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  ResizeObserver?: new (callback: () => void) => { observe(target: unknown): void; disconnect(): void };
}

/** Starts holding the hash target in view; returns the function that stops it. */
export function holdHashTarget(win: HashLandingWindow): () => void {
  let id: string;
  try {
    id = decodeURIComponent(win.location.hash.replace(/^#/, ""));
  } catch {
    return () => {};
  }
  const target = id ? win.document.getElementById(id) : null;
  if (!target) return () => {};

  const align = () => target.scrollIntoView({ block: "start", behavior: "instant" });
  align();

  let stopped = false;
  const observer = win.ResizeObserver ? new win.ResizeObserver(() => !stopped && align()) : null;
  observer?.observe(win.document.body);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    observer?.disconnect();
    for (const type of LET_GO_ON) win.removeEventListener(type, stop);
    win.clearTimeout(timer);
  };
  for (const type of LET_GO_ON) win.addEventListener(type, stop, { passive: true });
  const timer = win.setTimeout(stop, HOLD_MS);
  return stop;
}

/**
 * The hash a click should land on, when it is a plain click on a link to this
 * same page; null otherwise.
 *
 * It deliberately does NOT look at `defaultPrevented`. Next's <Link> prevents
 * every click it handles, and React listens on `document`, so a listener that
 * skipped prevented clicks skipped every Link click: the dashboard's collapsed
 * sections never opened from the sidebar.
 */
export function samePageHashOf(
  event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  href: string,
  location: { origin: string; pathname: string; href: string }
): string | null {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  let url: URL;
  try {
    url = new URL(href, location.href);
  } catch {
    return null;
  }
  if (url.origin !== location.origin || url.pathname !== location.pathname || !url.hash) return null;
  return url.hash;
}
