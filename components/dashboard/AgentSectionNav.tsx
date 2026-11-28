"use client";

// The agent page's Hold / Watch / Prove tabs (owner, 2026-10-06; PassControl 2.0).
//
// Built on @base-ui/react/tabs for roles, aria and keyboard navigation. Three
// fixed verb segments — Hold, Watch, Prove — never move, with a clip-path
// highlight sliding to the active segment and one sub-row carrying only the
// active group's links.
//
// Progressive enhancement: only the active panel is visible from the first
// server-rendered paint (inactive panels carry `hidden` in SSR HTML so the page
// never opens at ~18,000 px and collapses). A <noscript> style reveals all
// groups when JavaScript is off, and keepMounted keeps every in-page anchor in
// the DOM. Deep links (#agent-identity, #agent-public, #agent-workers, etc.)
// select the group that owns the anchor before paint on mount, open enclosing
// <details>, and scroll to it. Selecting a tab updates the hash (#hold / #watch
// / #prove) via history.replaceState so reload stays on that tab.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Tabs } from "@base-ui/react/tabs";
import { samePageHashOf } from "@/lib/hash-landing";

export interface AgentNavLink {
  href: `#${string}`;
  label: string;
  ariaLabel?: string;
}

export interface AgentNavGroup {
  /** Group identifier (2.0 verbs: "hold" | "watch" | "prove"). */
  id: string;
  label: string;
  links: AgentNavLink[];
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

function decodeHashId(hash: string): string | null {
  if (!hash) return null;
  try {
    const id = decodeURIComponent(hash.replace(/^#/, ""));
    return id || null;
  } catch {
    return null;
  }
}

/** Build the anchor-id → group-id owner map from navGroups. */
export function buildAnchorOwnerMap(groups: readonly AgentNavGroup[]): Map<string, string> {
  const owner = new Map<string, string>();
  for (const group of groups) {
    owner.set(group.id, group.id);
    for (const link of group.links) {
      owner.set(link.href.slice(1), group.id);
    }
  }
  return owner;
}

/**
 * Resolve a URL hash (#watch, #agent-workers, #agent-identity, #agent-public…)
 * to the group id that owns it, or null when unowned.
 */
export function resolveGroupForHash(
  groups: readonly AgentNavGroup[],
  hash: string,
  domLookup?: (id: string) => string | null
): string | null {
  const id = decodeHashId(hash);
  if (!id) return null;
  const owner = buildAnchorOwnerMap(groups);
  const direct = owner.get(id);
  if (direct) return direct;
  return domLookup ? domLookup(id) : null;
}

function domPanelOwner(id: string): string | null {
  if (typeof document === "undefined") return null;
  const target = document.getElementById(id);
  if (!target) return null;
  return target.closest("[data-agent-tab-panel]")?.getAttribute("data-agent-tab-panel") ?? null;
}

function openEnclosingDetailsAndScroll(id: string): void {
  if (typeof document === "undefined") return;
  const target = document.getElementById(id);
  if (!target) return;
  let node: HTMLElement | null = target;
  while (node) {
    if (node instanceof HTMLDetailsElement) {
      node.open = true;
    }
    node = node.parentElement;
  }
  if (typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block: "start", behavior: "instant" });
  }
}

export function AgentSectionNav({
  groups,
  panels,
  initialGroup,
  defaultMounted = false,
}: {
  groups: AgentNavGroup[];
  /** Optional tab panel contents keyed by group.id. */
  panels?: Partial<Record<string, ReactNode>>;
  /** Optional initial active group id (defaults to the first group). */
  initialGroup?: string;
  /** Keep false in production for progressive enhancement; tests may set true to inspect mounted state. */
  defaultMounted?: boolean;
}) {
  const firstId = groups[0]?.id ?? "";
  const validInitial = initialGroup && groups.some((g) => g.id === initialGroup) ? initialGroup : firstId;

  const [mounted, setMounted] = useState(defaultMounted);
  const [activeId, setActiveId] = useState<string>(validInitial);
  const [direction, setDirection] = useState<1 | -1>(1);
  const [instant, setInstant] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);
  const [clip, setClip] = useState<{ left: number; right: number } | null>(null);
  const segmentsRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const pendingScrollIdRef = useRef<string | null>(null);

  const indexOfGroup = useCallback(
    (id: string) => Math.max(0, groups.findIndex((g) => g.id === id)),
    [groups]
  );

  const activeIndex = useMemo(() => indexOfGroup(activeId), [activeId, indexOfGroup]);
  const groupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);

  const selectGroup = useCallback(
    (nextId: string, viaKeyboard: boolean, updateHash: boolean) => {
      if (!groups.some((g) => g.id === nextId)) return;
      if (nextId !== activeIdRef.current) {
        const prevIndex = indexOfGroup(activeIdRef.current);
        const nextIndex = indexOfGroup(nextId);
        setDirection(nextIndex > prevIndex ? 1 : -1);
        setInstant(viaKeyboard);
        setActiveId(nextId);
      }
      if (updateHash && typeof window !== "undefined") {
        try {
          const targetHash = `#${nextId}`;
          if (window.location.hash !== targetHash) {
            window.history.replaceState(null, "", targetHash);
          }
        } catch {
          // Ignore history errors in restricted frames.
        }
      }
    },
    [groups, indexOfGroup]
  );

  // Measure the active segment so the highlight can be clipped to it.
  const measure = useCallback(() => {
    const row = segmentsRef.current;
    const tab = tabRefs.current[indexOfGroup(activeIdRef.current)];
    if (!row || !tab) return;
    const left = tab.offsetLeft;
    setClip({ left, right: row.clientWidth - (left + tab.offsetWidth) });
  }, [indexOfGroup]);

  // Progressive mount + initial hash resolution before first paint.
  useIsomorphicLayoutEffect(() => {
    const hash = window.location.hash;
    const anchorId = decodeHashId(hash);
    const owner = resolveGroupForHash(groups, hash, domPanelOwner);
    if (owner) {
      if (owner !== activeIdRef.current) {
        setInstant(true);
        setActiveId(owner);
      }
      if (anchorId && !groupIds.has(anchorId)) {
        setCurrent(anchorId);
        pendingScrollIdRef.current = anchorId;
      }
    }
    setMounted(true);
  }, [groups, groupIds]);

  useIsomorphicLayoutEffect(() => {
    measure();
  }, [activeId, measure]);

  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  // After switching to the owning tab for a deep link, open enclosing <details> and scroll.
  useEffect(() => {
    const targetId = pendingScrollIdRef.current;
    if (!targetId || !mounted) return;
    pendingScrollIdRef.current = null;
    const raf = window.requestAnimationFrame(() => {
      openEnclosingDetailsAndScroll(targetId);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeId, mounted]);

  // Keep deep links working on hashchange, popstate, and same-page anchor clicks.
  useEffect(() => {
    const landHash = (hash: string, shouldScroll: boolean) => {
      const anchorId = decodeHashId(hash);
      if (!anchorId) return;
      const owner = resolveGroupForHash(groups, hash, domPanelOwner);
      if (!owner) return;
      const isSectionAnchor = !groupIds.has(anchorId);
      if (isSectionAnchor) {
        setCurrent(anchorId);
      }
      if (owner !== activeIdRef.current) {
        if (shouldScroll && isSectionAnchor) {
          pendingScrollIdRef.current = anchorId;
        }
        selectGroup(owner, false, false);
      } else if (shouldScroll && isSectionAnchor) {
        window.requestAnimationFrame(() => openEnclosingDetailsAndScroll(anchorId));
      }
    };

    const onHashChange = () => landHash(window.location.hash, true);
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const hash = samePageHashOf(event, anchor.href, window.location);
      if (!hash) return;
      landHash(hash, true);
    };

    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("popstate", onHashChange);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("popstate", onHashChange);
      document.removeEventListener("click", onClick, true);
    };
  }, [groups, groupIds, selectGroup]);

  // Highlight the active section link within the currently visible tab only.
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const activeGroup = groups[activeIndex] ?? groups[0];
    if (!activeGroup) return;
    const ids = activeGroup.links.map((link) => link.href.slice(1));
    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target.id);
          else visible.delete(entry.target.id);
        }
        let topId: string | null = null;
        let topY = -Infinity;
        for (const id of visible) {
          const y = document.getElementById(id)?.getBoundingClientRect().top ?? -Infinity;
          if (y > topY) {
            topY = y;
            topId = id;
          }
        }
        if (topId) setCurrent(topId);
      },
      { rootMargin: "-170px 0px -55% 0px" }
    );
    for (const id of ids) {
      const section = document.getElementById(id);
      if (section) observer.observe(section);
    }
    return () => observer.disconnect();
  }, [groups, activeIndex]);

  const handleValueChange = useCallback(
    (nextValue: unknown, eventDetails?: { event?: Event }) => {
      const nextId = String(nextValue);
      const evt = eventDetails?.event;
      const viaKeyboard =
        evt?.type === "keydown" ||
        (typeof MouseEvent !== "undefined" && evt instanceof MouseEvent && evt.detail === 0);
      selectGroup(nextId, viaKeyboard, true);
    },
    [selectGroup]
  );

  const group = groups[activeIndex] ?? groups[0]!;
  const clipStyle = clip
    ? ({ "--pc-nav-clip-l": `${clip.left}px`, "--pc-nav-clip-r": `${clip.right}px` } as CSSProperties)
    : undefined;

  return (
    <Tabs.Root
      value={group.id}
      onValueChange={handleValueChange}
      className={panels ? "pc-agent-tabs" : undefined}
    >
      <nav
        className="pc-agent-subnav"
        aria-label="Agent sections"
        data-instant={instant ? "" : undefined}
      >
        <div
          className="pc-agent-nav__segments"
          ref={segmentsRef}
          style={clipStyle}
          data-measured={clip ? "" : undefined}
        >
          <Tabs.List aria-label="Section groups" className="pc-agent-nav__row" activateOnFocus>
            {groups.map((item, index) => (
              <Tabs.Tab
                key={item.id}
                value={item.id}
                ref={(node: HTMLButtonElement | null) => {
                  tabRefs.current[index] = node;
                }}
                id={`pc-agent-nav-tab-${item.id}`}
                className="pc-agent-nav__tab"
              >
                {item.label}
              </Tabs.Tab>
            ))}
          </Tabs.List>
          {/* The highlighted copy, clipped to the active segment. */}
          <div className="pc-agent-nav__row pc-agent-nav__highlight" aria-hidden="true">
            {groups.map((item) => (
              <span key={item.id} className="pc-agent-nav__tab">
                {item.label}
              </span>
            ))}
          </div>
        </div>

        <div
          key={group.id}
          id="pc-agent-nav-links"
          className="pc-agent-nav__links"
          data-direction={direction === 1 ? "forward" : "back"}
        >
          {group.links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              aria-label={link.ariaLabel}
              aria-current={current === link.href.slice(1) ? "location" : undefined}
            >
              {link.label}
            </a>
          ))}
        </div>
      </nav>

      {panels ? (
        <>
          <noscript>
            <style>{".pc-agent-tab-panel[hidden]{display:block!important}"}</style>
          </noscript>
          {groups.map((item) => (
            <Tabs.Panel
              key={item.id}
              value={item.id}
              keepMounted
              id={item.id}
              className="pc-agent-tab-panel scroll-mt-40"
              data-agent-tab-panel={item.id}
            >
              {panels[item.id]}
            </Tabs.Panel>
          ))}
        </>
      ) : null}
    </Tabs.Root>
  );
}
