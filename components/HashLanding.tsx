"use client";

// Lands an in-page jump that arrived by client navigation, once the page's real
// sections exist (lib/hash-landing.ts says why Next alone does not). Mounted by
// the pages whose route has a loading.tsx and in-page anchors.
// Also opens any collapsed native <details> targeted by the hash (or enclosing
// the target), both on initial mount and on same-page hash changes or clicks.
import { useEffect } from "react";
import { holdHashTarget, openEnclosingDetails, samePageHashOf, type HashLandingWindow } from "@/lib/hash-landing";

function openDetailsForHash(hash: string): HTMLElement | null {
  return openEnclosingDetails(hash, document);
}

export function HashLanding() {
  useEffect(() => {
    let stopHold: () => void = () => {};
    let pendingFrame: number | null = null;

    const land = (hash: string) => {
      stopHold();
      const target = openDetailsForHash(hash);
      if (!target) return;
      if (window.location.hash === hash) {
        stopHold = holdHashTarget(window as unknown as HashLandingWindow);
      } else {
        target.scrollIntoView({ block: "start", behavior: "instant" });
      }
    };

    land(window.location.hash);

    const onHashChange = () => land(window.location.hash);
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const hash = samePageHashOf(event, anchor.href, window.location);
      if (!hash) return;
      const url = { hash };
      const mobileMenu = anchor.closest("details.pc-mobile-nav");
      if (mobileMenu instanceof HTMLDetailsElement) {
        mobileMenu.open = false;
      }
      openDetailsForHash(url.hash);
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      pendingFrame = window.requestAnimationFrame(() => {
        pendingFrame = null;
        land(url.hash);
      });
    };

    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("popstate", onHashChange);
    // Capture phase: runs before Next's Link handler and before its scroll.
    document.addEventListener("click", onClick, true);

    return () => {
      stopHold();
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("popstate", onHashChange);
      document.removeEventListener("click", onClick, true);
    };
  }, []);
  return null;
}
