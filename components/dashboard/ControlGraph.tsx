"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronDown,
  Eye,
  EyeOff,
  Expand,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Radio,
  RotateCcw,
  WifiOff,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import { browserClient } from "@/lib/supabase/client";
import { motionAllowed } from "@/lib/motion";
import {
  DECELERATION_RATE,
  SPRING_RESPONSE,
  clampToBounds,
  criticalSpring,
  decayStep,
  panBounds,
  releaseVelocity,
  resistBeyond,
  type PointerSample,
} from "@/lib/graph-physics";
import type { DepartureRow } from "@/lib/departures";
import { authenticationProofLabel } from "@/lib/first-call-activation";
// The shared label retains "Passport visa" for bearer rows and names the
// stronger proof-per-request value separately; this graph never infers either.
import {
  appendPresentationEventQueue,
  eventFromStoredRow,
  mergeRealtimeStoredEvent,
  presentationOutcomeForStatus,
  presentationSnapshot,
  type ControlGraphAgentDetail,
  type ControlGraphEdge,
  type ControlGraphEvent,
  type ControlGraphNode,
  type ControlGraphSnapshot,
  type PresentationIdentityMode,
} from "@/lib/control-graph";
import { CallDetailDrawer, type CallContext } from "@/components/dashboard/CallDetailDrawer";
import { DashboardTimestamp } from "@/components/dashboard/DashboardTime";
import { DashboardBrand } from "@/components/dashboard/DashboardBrand";

const WIDTH = 960;
const HEIGHT = 620;
export const STAGE_BAND_HEIGHT = 48;
const STAGE_CAPTION_Y = 30;
const PLAY_CENTER_Y = (STAGE_BAND_HEIGHT + HEIGHT) / 2;
export const DENSE_AGENT_LABEL_THRESHOLD = 12;
export const RECENT_EVENT_AGENT_CAP = 3;
const MAX_EVENTS = 40;
const MAX_ANIMATION_QUEUE = 12;
const MIN_ZOOM = 0.55;
const MAX_ZOOM = 2.2;

export interface ControlGraphView {
  x: number;
  y: number;
  k: number;
}

export function zoomViewAtPoint(
  current: ControlGraphView,
  anchor: { x: number; y: number },
  requestedScale: number
): ControlGraphView {
  const k = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, requestedScale));
  const worldX = (anchor.x - current.x) / current.k;
  const worldY = (anchor.y - current.y) / current.k;
  return {
    x: anchor.x - worldX * k,
    y: anchor.y - worldY * k,
    k,
  };
}

type ForceNode = ControlGraphNode & SimulationNodeDatum;
type ForceLink = SimulationLinkDatum<ForceNode> & ControlGraphEdge;

function xTarget(node: ControlGraphNode) {
  if (node.kind === "agent") return 155;
  if (node.kind === "gate") return 470;
  if (node.kind === "credential") return 620;
  return 820;
}

export function nodeRadius(node: ControlGraphNode, agentCount = 1) {
  if (node.kind === "gate") return 46;
  if (node.kind === "credential") return 31;
  if (node.kind === "provider") return 36;
  if (agentCount < DENSE_AGENT_LABEL_THRESHOLD) return 31;
  if (agentCount <= 20) return 16;
  if (agentCount <= 36) return 12;
  if (agentCount <= 56) return 11;
  return 9;
}

function agentColumns(agentCount: number): number[] {
  if (agentCount < DENSE_AGENT_LABEL_THRESHOLD) return [155];
  if (agentCount <= 20) return [105, 205];
  if (agentCount <= 36) return [75, 155, 235];
  if (agentCount <= 56) return [70, 130, 190, 250];
  return [64, 114, 164, 214, 264];
}

export function initialNodePositions(
  nodes: readonly ControlGraphNode[]
): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  const agents = nodes.filter((node) => node.kind === "agent");
  const providers = nodes.filter((node) => node.kind === "provider");
  const dense = agents.length >= DENSE_AGENT_LABEL_THRESHOLD;

  const cols = agentColumns(agents.length);
  const rows = Math.max(1, Math.ceil(agents.length / cols.length));
  const agentTop = dense ? STAGE_BAND_HEIGHT + 38 : STAGE_BAND_HEIGHT + 48;
  const agentBottom = dense ? HEIGHT - 62 : HEIGHT - 80;
  agents.forEach((node, index) => {
    const col = index % cols.length;
    const row = Math.floor(index / cols.length);
    const x = cols[col] ?? 155;
    const y =
      rows === 1
        ? PLAY_CENTER_Y
        : agentTop + row * ((agentBottom - agentTop) / (rows - 1));
    positions.set(node.id, { x, y });
  });

  const providerTop = STAGE_BAND_HEIGHT + 56;
  const providerBottom = HEIGHT - 84;
  providers.forEach((node, index) => {
    const y =
      providers.length === 1
        ? PLAY_CENTER_Y
        : providerTop + index * ((providerBottom - providerTop) / (providers.length - 1));
    positions.set(node.id, { x: 820, y });
  });

  for (const node of nodes) {
    if (positions.has(node.id)) continue;
    positions.set(node.id, { x: xTarget(node), y: PLAY_CENTER_Y });
  }
  return positions;
}

export function recentEventAgentNodeIds(
  events: readonly ControlGraphEvent[],
  activeEvent: ControlGraphEvent | null,
  cap = RECENT_EVENT_AGENT_CAP
): Set<string> {
  const ids = new Set<string>();
  if (activeEvent) ids.add(activeEvent.agentNodeId);
  for (const event of events) {
    if (ids.size >= cap && !ids.has(event.agentNodeId)) break;
    ids.add(event.agentNodeId);
  }
  return ids;
}

export function agentNeedsAttention(
  node: ControlGraphNode,
  detail: ControlGraphAgentDetail | undefined
): boolean {
  if (node.kind !== "agent") return false;
  // Revoked is finished, not something that needs the owner: a fleet collects them, and
  // labelling every one brought back the overlap this rule exists to remove.
  if (node.state === "revoked") return false;
  if (node.state !== "active") return true;
  if (!detail) return false;
  if (detail.emergencyBlocked || Boolean(detail.elevationExpiresAt)) return true;
  if (detail.budgetTokens != null && detail.spentTokens >= detail.budgetTokens) return true;
  if (detail.budgetCents != null && detail.spentMicrocents >= detail.budgetCents * 1_000_000) return true;
  return false;
}

export function shouldShowNodeLabel(input: {
  node: ControlGraphNode;
  agentCount: number;
  selectedNodeId: string | null;
  focusedAgentNodeId: string | null;
  hoveredNodeId: string | null;
  focusedNodeId: string | null;
  recentAgentNodeIds: ReadonlySet<string>;
  agentDetail?: ControlGraphAgentDetail;
}): boolean {
  if (input.node.kind !== "agent") return true;
  if (input.agentCount < DENSE_AGENT_LABEL_THRESHOLD) return true;
  if (input.node.id === input.selectedNodeId) return true;
  if (input.node.id === input.focusedAgentNodeId) return true;
  if (input.node.id === input.hoveredNodeId) return true;
  if (input.node.id === input.focusedNodeId) return true;
  if (input.recentAgentNodeIds.has(input.node.id)) return true;
  return agentNeedsAttention(input.node, input.agentDetail);
}

function agentMetaLabel(node: ControlGraphNode) {
  if (node.state === "armed") return "emergency blocked";
  if (node.state === "suspended") return "suspended";
  if (node.state === "revoked") return "revoked";
  if (node.state === "unknown") return "topology not loaded";
  return "agent identity";
}

function visibleNodeLabel(label: string) {
  return label.length > 22 ? `${label.slice(0, 19)}…` : label;
}

function shortStatus(event: ControlGraphEvent) {
  return event.label.replace("Blocked by ", "").replace(" stored", "");
}

function remainingBrief(expiresAt: string, now: number) {
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes ? `${minutes}m ` : ""}${seconds % 60}s`;
}

function isBaseEdge(edge: ControlGraphEdge) {
  return edge.kind === "identity" || edge.kind === "approval" || edge.kind === "dispatch";
}

function routeDescription(edge: ControlGraphEdge, sourceLabel: string, targetLabel: string) {
  if (edge.kind === "identity") return `${sourceLabel} is governed by PassControl.`;
  if (edge.kind === "approval") return "A call reaches the server-side key only after PassControl allows it.";
  if (edge.kind === "dispatch") return `An allowed call can be dispatched to ${targetLabel}.`;
  if (edge.kind === "scope") return `${sourceLabel} may reach ${targetLabel} for ${edge.models?.join(", ") || "its configured models"}.`;
  if (edge.kind === "elevation") return `${sourceLabel} has temporary break-glass access to ${targetLabel}.`;
  return `${sourceLabel} may fall back to ${targetLabel} at position ${edge.order ?? 1}.`;
}

function routePath(points: Array<{ x?: number; y?: number }>) {
  return points.map((point, index) => `${index ? "L" : "M"}${point.x ?? 0},${point.y ?? 0}`).join(" ");
}

function routeLabel(edge: ControlGraphEdge) {
  const models = edge.models?.join(", ") || "configured models";
  if (edge.kind === "scope") return models;
  if (edge.kind === "fallback") return `fallback ${edge.order ?? 1} · ${models}`;
  return "";
}

export function ControlGraph({
  userId,
  initialSnapshot,
  callContext,
  historyNote,
}: {
  userId: string;
  initialSnapshot: ControlGraphSnapshot;
  callContext: CallContext;
  historyNote?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const simulationRef = useRef<ReturnType<typeof forceSimulation<ForceNode>> | null>(null);
  const nodesRef = useRef<ForceNode[]>([]);
  const queuedRef = useRef<ControlGraphEvent[]>([]);
  const animationQueueRef = useRef<ControlGraphEvent[]>([]);
  const liveEventIdsRef = useRef(new Set<string>());
  const pausedRef = useRef(false);
  const seenRef = useRef(new Set(initialSnapshot.events.map((event) => event.id)));
  const dragRef = useRef<string | null>(null);
  const panRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [tick, setTick] = useState(0);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    initialSnapshot.nodes.find((node) => node.kind === "agent")?.id ?? null
  );
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [selectedRow, setSelectedRow] = useState<DepartureRow | null>(null);
  const [activeEvent, setActiveEvent] = useState<ControlGraphEvent | null>(null);
  const [live, setLive] = useState(false);
  const [paused, setPaused] = useState(false);
  const [queued, setQueued] = useState(0);
  const [presentation, setPresentation] = useState(false);
  const [presentationIdentity, setPresentationIdentity] = useState<PresentationIdentityMode>("anonymous");
  const [reducedMotion, setReducedMotion] = useState(false);
  const [clock, setClock] = useState(0);
  const [view, setView] = useState<ControlGraphView>({ x: 0, y: 0, k: 1 });
  // The view as it is on screen right now. Every animation starts from this,
  // never from where the last one was heading, so the graph can be grabbed and
  // redirected mid-flight (apple-design: interruptibility).
  const viewRef = useRef(view);
  viewRef.current = view;
  const samplesRef = useRef<PointerSample[]>([]);
  const animationRef = useRef<number | null>(null);

  const shown = useMemo(
    () => (presentation ? presentationSnapshot(snapshot, presentationIdentity) : snapshot),
    [presentation, presentationIdentity, snapshot]
  );

  const selectedNode = selectedNodeId ? shown.nodes.find((node) => node.id === selectedNodeId) ?? null : null;
  const activeEventIndex = activeEvent
    ? snapshot.events.findIndex((event) => event.id === activeEvent.id)
    : -1;
  const shownActiveEvent = presentation && activeEventIndex >= 0
    ? shown.events[activeEventIndex] ?? null
    : activeEvent;
  const focusedAgentNodeId = presentation
    ? shownActiveEvent?.agentNodeId ?? shown.nodes.find((node) => node.kind === "agent")?.id ?? null
    : null;
  const visibleEdges = useMemo(() => shown.edges.filter((edge) => {
    if (isBaseEdge(edge) || edge.kind === "elevation") return true;
    if (focusedAgentNodeId) return edge.agentId === shown.nodes.find((node) => node.id === focusedAgentNodeId)?.agentId;
    if (selectedNode?.kind === "agent") return edge.agentId === selectedNode.agentId;
    if (selectedNode?.kind === "provider") return edge.provider === selectedNode.provider && edge.kind === "scope";
    return false;
  }), [focusedAgentNodeId, selectedNode, shown.edges, shown.nodes]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    // The system setting and the self-host Animations switch (lib/motion.ts),
    // which flips data-motion on the dashboard root without a reload.
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReducedMotion(!motionAllowed(rootRef.current));
    sync();
    media.addEventListener("change", sync);
    const app = rootRef.current?.closest(".pc-app");
    const observer = app ? new MutationObserver(sync) : null;
    if (app) observer?.observe(app, { attributes: true, attributeFilter: ["data-motion"] });
    return () => {
      media.removeEventListener("change", sync);
      observer?.disconnect();
      if (animationRef.current !== null) cancelAnimationFrame(animationRef.current);
    };
  }, []);

  useEffect(() => {
    if (!shown.edges.some((edge) => edge.kind === "elevation" && edge.expiresAt)) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [shown.edges]);

  const agentCount = useMemo(
    () => shown.nodes.filter((node) => node.kind === "agent").length,
    [shown.nodes]
  );
  const defaultPositions = useMemo(() => initialNodePositions(shown.nodes), [shown.nodes]);
  const recentAgentNodeIds = useMemo(
    () => recentEventAgentNodeIds(shown.events, shownActiveEvent),
    [shown.events, shownActiveEvent]
  );

  useEffect(() => {
    const dense = agentCount >= DENSE_AGENT_LABEL_THRESHOLD;
    const nodes: ForceNode[] = shown.nodes.map((node) => {
      const old = nodesRef.current.find((candidate) => candidate.id === node.id);
      const target = defaultPositions.get(node.id) ?? { x: xTarget(node), y: PLAY_CENTER_Y };
      return {
        ...node,
        x: old?.x ?? target.x,
        y: old?.y ?? target.y,
        fx: old?.fx,
        fy: old?.fy,
      };
    });
    const byId = new Set(nodes.map((node) => node.id));
    const links: ForceLink[] = visibleEdges
      .filter(isBaseEdge)
      .filter((edge) => byId.has(edge.source) && byId.has(edge.target))
      .map((edge) => ({ ...edge }));
    nodesRef.current = nodes;
    simulationRef.current?.stop();

    const stageBandClamp = () => {
      for (const node of nodes) {
        if (node.fy != null) continue;
        const r = nodeRadius(node, agentCount);
        const minY = STAGE_BAND_HEIGHT + r + 14;
        if ((node.y ?? PLAY_CENTER_Y) < minY) {
          node.y = minY;
          if ((node.vy ?? 0) < 0) node.vy = 0;
        }
      }
    };

    const simulation = forceSimulation(nodes)
      .force(
        "charge",
        forceManyBody<ForceNode>().strength((node) =>
          node.kind === "gate" ? -520 : dense && node.kind === "agent" ? -24 : -250
        )
      )
      .force(
        "collide",
        forceCollide<ForceNode>()
          .radius((node) => nodeRadius(node, agentCount) + (dense && node.kind === "agent" ? 6 : 30))
          .iterations(2)
      )
      .force(
        "link",
        forceLink<ForceNode, ForceLink>(links)
          .id((node) => node.id)
          .distance((link) => (link.kind === "identity" ? 235 : 180))
          .strength(dense ? 0.04 : 0.1)
      )
      .force(
        "x",
        forceX<ForceNode>((node) => defaultPositions.get(node.id)?.x ?? xTarget(node)).strength((node) =>
          dense && node.kind === "agent" ? 0.55 : 0.24
        )
      )
      .force(
        "y",
        forceY<ForceNode>((node) => defaultPositions.get(node.id)?.y ?? PLAY_CENTER_Y).strength((node) =>
          node.kind === "gate" || node.kind === "credential"
            ? 0.3
            : dense && node.kind === "agent"
              ? 0.55
              : 0.15
        )
      )
      .force("stageBand", stageBandClamp)
      .alphaDecay(reducedMotion ? 1 : 0.045)
      .velocityDecay(0.48)
      .on("tick", () => setTick((value) => value + 1));
    simulationRef.current = simulation;
    if (reducedMotion) {
      simulation.tick(1);
      simulation.stop();
      setTick((value) => value + 1);
    }
    return () => {
      simulation.stop();
    };
  }, [agentCount, defaultPositions, reducedMotion, shown.nodes, visibleEdges]);

  useEffect(() => {
    const supabase = browserClient();
    const channel = supabase
      .channel("agent_logs_control_graph")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "agent_logs", filter: `user_id=eq.${userId}` },
        (payload) => {
          const row = payload.new as DepartureRow;
          if (!row?.id || seenRef.current.has(row.id)) return;
          seenRef.current.add(row.id);
          const event = eventFromStoredRow(row);
          liveEventIdsRef.current.add(row.id);
          if (liveEventIdsRef.current.size > MAX_EVENTS) {
            const oldest = liveEventIdsRef.current.values().next().value;
            if (oldest) liveEventIdsRef.current.delete(oldest);
          }
          setSnapshot((current) => mergeRealtimeStoredEvent(current, row, MAX_EVENTS));
          if (pausedRef.current) {
            queuedRef.current = appendPresentationEventQueue(queuedRef.current, event, MAX_EVENTS);
            setQueued(queuedRef.current.length);
          } else {
            setActiveEvent((current) => {
              if (!current) return event;
              animationQueueRef.current = appendPresentationEventQueue(animationQueueRef.current, event, MAX_ANIMATION_QUEUE);
              return current;
            });
          }
        }
      )
      .subscribe((status) => setLive(status === "SUBSCRIBED"));
    return () => {
      supabase.removeChannel(channel);
    };
  }, [userId]);

  useEffect(() => {
    if (!activeEvent) return;
    const timer = window.setTimeout(() => {
      const next = animationQueueRef.current.shift() ?? null;
      setActiveEvent(next);
    }, presentation ? 2300 : 1700);
    return () => window.clearTimeout(timer);
  }, [activeEvent, presentation]);

  useEffect(() => {
    const onFullscreen = () => {
      if (document.fullscreenElement !== rootRef.current && presentation) setPresentation(false);
    };
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => document.removeEventListener("fullscreenchange", onFullscreen);
  }, [presentation]);

  useEffect(() => {
    if (!presentation) return;
    const priorOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key === "Escape" || event.key === "Esc") && !document.fullscreenElement) setPresentation(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = priorOverflow;
    };
  }, [presentation]);

  const nodeMap = useMemo(() => {
    const existing = new Map(nodesRef.current.map((node) => [node.id, node]));
    const map = new Map<string, ForceNode>();
    for (const node of shown.nodes) {
      const liveNode = existing.get(node.id);
      if (liveNode) {
        map.set(node.id, liveNode);
      } else {
        const pos = defaultPositions.get(node.id) ?? { x: xTarget(node), y: PLAY_CENTER_Y };
        map.set(node.id, { ...node, x: pos.x, y: pos.y });
      }
    }
    return map;
  }, [defaultPositions, shown.nodes, tick]);
  const selectedAgent = selectedNode?.agentId ? shown.agents[selectedNode.agentId] : null;
  const selectedProviderAgents = selectedNode?.provider
    ? shown.edges
        .filter((edge) => edge.provider === selectedNode.provider && edge.agentId && edge.kind !== "fallback")
        .map((edge) => shown.agents[edge.agentId!]?.name)
        .filter((name): name is string => Boolean(name))
    : [];

  const pathForEvent = (event: ControlGraphEvent) => {
    const start = nodeMap.get(event.agentNodeId) ?? nodeMap.get("agent:historical");
    const gate = nodeMap.get("gate:passcontrol");
    const credential = nodeMap.get("credential:vault");
    const provider = event.providerNodeId ? nodeMap.get(event.providerNodeId) : null;
    if (!start || !gate) return null;
    const points = [start, gate];
    if ((event.stop === "credential" || event.stop === "provider" || event.stop === "receipt") && credential) points.push(credential);
    if ((event.stop === "provider" || event.stop === "receipt") && provider) points.push(provider);
    return routePath(points);
  };

  const eventPath = shownActiveEvent ? pathForEvent(shownActiveEvent) : null;
  const presentationOutcome = shownActiveEvent
    ? presentationOutcomeForStatus(shownActiveEvent.row.status)
    : null;

  const resume = () => {
    const pending = queuedRef.current;
    queuedRef.current = [];
    setQueued(0);
    setPaused(false);
    setActiveEvent((current) => {
      const [first, ...rest] = pending;
      const waiting = current ? pending : rest;
      animationQueueRef.current = [...animationQueueRef.current, ...waiting].slice(-MAX_ANIMATION_QUEUE);
      return current ?? first ?? null;
    });
  };

  const resetLayout = () => {
    nodesRef.current.forEach((node) => {
      node.fx = null;
      node.fy = null;
    });
    springViewTo({ x: 0, y: 0, k: 1 });
    simulationRef.current?.alpha(0.8).restart();
  };

  const togglePresentation = async () => {
    if (document.fullscreenElement === rootRef.current) {
      await document.exitFullscreen();
      return;
    }
    if (presentation) {
      setPresentation(false);
      setPresentationIdentity("anonymous");
      return;
    }
    setPresentationIdentity("anonymous");
    setPresentation(true);
    setSelectedNodeId(null);
    try {
      await rootRef.current?.requestFullscreen();
    } catch {
      setPresentation(true);
    }
  };

  const viewportPoint = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    const matrix = svg?.getScreenCTM();
    if (!svg || !matrix) return null;
    const point = svg.createSVGPoint();
    point.x = clientX;
    point.y = clientY;
    return point.matrixTransform(matrix.inverse());
  };

  const pointFromPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const point = viewportPoint(event.clientX, event.clientY);
    if (!point) return null;
    return {
      x: (point.x - view.x) / view.k,
      y: (point.y - view.y) / view.k,
    };
  };

  const cancelViewMotion = () => {
    if (animationRef.current !== null) cancelAnimationFrame(animationRef.current);
    animationRef.current = null;
  };

  // Zoom on pinch or ⌘/Ctrl + scroll; a plain scroll moves the PAGE, so the graph never traps
  // someone scrolling past it. Registered natively with passive: false: React attaches wheel
  // listeners as passive, where preventDefault is ignored and the page scrolled AND zoomed.
  const wheelZoomRef = useRef<(event: WheelEvent) => void>(() => {});
  wheelZoomRef.current = (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    cancelViewMotion();
    const anchor = viewportPoint(event.clientX, event.clientY);
    if (!anchor) return;
    setView((current) => zoomViewAtPoint(current, anchor, current.k * Math.exp(-event.deltaY * 0.0015)));
  };
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const listener = (event: WheelEvent) => wheelZoomRef.current(event);
    svg.addEventListener("wheel", listener, { passive: false });
    return () => svg.removeEventListener("wheel", listener);
  }, []);

  /** Settle the view on a critically damped spring: no overshoot, no fixed duration. */
  const springViewTo = (target: ControlGraphView, velocity = { x: 0, y: 0, k: 0 }) => {
    cancelViewMotion();
    if (reducedMotion) {
      setView(target);
      return;
    }
    const from = viewRef.current;
    const omega = (2 * Math.PI) / SPRING_RESPONSE;
    const start = performance.now();
    const frame = (now: number) => {
      const t = (now - start) / 1000;
      const x = criticalSpring(from.x, velocity.x, target.x, omega, t);
      const y = criticalSpring(from.y, velocity.y, target.y, omega, t);
      const k = criticalSpring(from.k, velocity.k, target.k, omega, t);
      const settled =
        Math.abs(x.x - target.x) < 0.05 && Math.abs(y.x - target.y) < 0.05 && Math.abs(k.x - target.k) < 0.0005 &&
        Math.abs(x.v) < 1 && Math.abs(y.v) < 1;
      setView(settled ? target : { x: x.x, y: y.x, k: k.x });
      animationRef.current = settled ? null : requestAnimationFrame(frame);
    };
    animationRef.current = requestAnimationFrame(frame);
  };

  /**
   * After a pan is released: keep the finger's velocity and let it decay like
   * a scroll. Past an edge, momentum bleeds off fast and the view springs back
   * inside, carrying whatever speed it still has.
   */
  const settlePan = (vx: number, vy: number) => {
    cancelViewMotion();
    const boundsNow = () => panBounds(WIDTH, HEIGHT, viewRef.current.k);
    if (reducedMotion) {
      setView((current) => clampToBounds(current, boundsNow()));
      return;
    }
    let x = viewRef.current.x;
    let y = viewRef.current.y;
    let velocityX = vx;
    let velocityY = vy;
    let last = performance.now();
    const frame = (now: number) => {
      const dt = Math.min(32, now - last);
      last = now;
      const bounds = boundsNow();
      const outsideX = x < bounds.minX || x > bounds.maxX;
      const outsideY = y < bounds.minY || y > bounds.maxY;
      ({ x, v: velocityX } = decayStep(x, velocityX, dt, outsideX ? 0.97 : DECELERATION_RATE));
      ({ x: y, v: velocityY } = decayStep(y, velocityY, dt, outsideY ? 0.97 : DECELERATION_RATE));
      const current = { ...viewRef.current, x, y };
      if (Math.abs(velocityX) < 0.02 && Math.abs(velocityY) < 0.02) {
        viewRef.current = current;
        setView(current);
        const inside = clampToBounds(current, bounds);
        if (inside.x !== x || inside.y !== y) springViewTo(inside, { x: velocityX * 1000, y: velocityY * 1000, k: 0 });
        else animationRef.current = null;
        return;
      }
      setView(current);
      animationRef.current = requestAnimationFrame(frame);
    };
    animationRef.current = requestAnimationFrame(frame);
  };

  const zoomAtCenter = (delta: number) => {
    const current = viewRef.current;
    springViewTo(zoomViewAtPoint(current, { x: WIDTH / 2, y: HEIGHT / 2 }, current.k + delta));
  };

  const finishPointerInteraction = () => {
    const wasPanning = panRef.current !== null;
    dragRef.current = null;
    panRef.current = null;
    simulationRef.current?.alphaTarget(0);
    if (!wasPanning) return;
    const { vx, vy } = releaseVelocity(samplesRef.current, performance.now());
    samplesRef.current = [];
    settlePan(vx, vy);
  };

  return (
    <div className="pc-control-graph-wrap">
    <div
      ref={rootRef}
      className="pc-control-graph"
      data-presentation={presentation}
      data-presentation-identity={presentationIdentity}
      data-live={live}
      data-event-active={shownActiveEvent ? "true" : "false"}
      data-event-tone={presentationOutcome?.tone ?? "idle"}
      data-event-stop={presentationOutcome?.stop ?? "idle"}
      data-kill-armed={shown.killArmed ? "true" : "false"}
      data-emergency-blocked-agents={shown.emergencyBlockedCount}
      onKeyDown={(event) => {
        if (presentation && (event.key === "Escape" || event.key === "Esc") && !document.fullscreenElement) {
          setPresentation(false);
        }
      }}
    >
      <div className="pc-control-graph__stage">
      <div className="pc-control-graph__toolbar">
        {presentation ? (
          <div className="pc-control-graph__brand" aria-label="PassControl presentation">
            <DashboardBrand markSize={22} wordmarkSize={15} detail="Control graph" />
          </div>
        ) : null}
        <div className="pc-control-graph__status">
          <span className={live ? "is-live" : "is-offline"} role="status">
            {live ? <Radio aria-hidden="true" /> : <WifiOff aria-hidden="true" />}
            {live ? (paused ? `Paused${queued ? ` · ${queued} new` : ""}` : "Live") : "Live feed unavailable"}
          </span>
          <span>{shown.nodes.filter((node) => node.kind === "agent").length} identities</span>
          <span>{shown.nodes.filter((node) => node.kind === "provider").length} providers</span>
          {shown.killArmed ? <span className="is-killed">Kill switch armed</span> : null}
          {shown.emergencyBlockedCount ? <span className="is-killed">{shown.emergencyBlockedCount} agent emergency-blocked</span> : null}
        </div>
        <div className="pc-control-graph__actions">
          <button type="button" onClick={() => (paused ? resume() : setPaused(true))} disabled={!live}>
            {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}{paused ? "Resume" : "Pause"}
          </button>
          {!presentation ? <button type="button" onClick={() => zoomAtCenter(0.18)} aria-label="Zoom in"><ZoomIn aria-hidden="true" /></button> : null}
          {!presentation ? <button type="button" onClick={() => zoomAtCenter(-0.18)} aria-label="Zoom out"><ZoomOut aria-hidden="true" /></button> : null}
          {!presentation ? <button type="button" onClick={resetLayout}><RotateCcw aria-hidden="true" />Reset</button> : null}
          {presentation ? (
            <button
              type="button"
              aria-pressed={presentationIdentity === "named"}
              onClick={() => setPresentationIdentity((current) => current === "anonymous" ? "named" : "anonymous")}
            >
              {presentationIdentity === "anonymous" ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
              {presentationIdentity === "anonymous" ? "Show names" : "Hide names"}
            </button>
          ) : null}
          <button type="button" className="is-primary" onClick={togglePresentation}>
            {presentation ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            {presentation ? "Exit presentation" : "Presentation mode"}
          </button>
        </div>
      </div>

      <div className="pc-control-graph__layout">
        <div className="pc-control-graph__canvas">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            role="img"
            aria-label="Current agent capability graph and newly recorded governed calls"
            data-view-x={view.x.toFixed(3)}
            data-view-y={view.y.toFixed(3)}
            data-view-scale={view.k.toFixed(3)}
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) return;
              const point = viewportPoint(event.clientX, event.clientY);
              if (!point) return;
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              // Grab from the on-screen value, even mid-glide.
              cancelViewMotion();
              samplesRef.current = [{ x: point.x, y: point.y, t: performance.now() }];
              panRef.current = { x: point.x, y: point.y, originX: viewRef.current.x, originY: viewRef.current.y };
            }}
            onPointerMove={(event) => {
              if (dragRef.current) {
                const node = nodesRef.current.find((candidate) => candidate.id === dragRef.current);
                if (!node) return;
                const point = pointFromPointer(event);
                if (!point) return;
                node.fx = point.x;
                node.fy = point.y;
                simulationRef.current?.alpha(0.28).restart();
                setTick((value) => value + 1);
              } else if (panRef.current) {
                const point = viewportPoint(event.clientX, event.clientY);
                if (!point) return;
                samplesRef.current = [...samplesRef.current.slice(-7), { x: point.x, y: point.y, t: performance.now() }];
                // 1:1 with the pointer inside the bounds; past them, resistance
                // that grows the further it is pulled (rubber-band).
                const bounds = panBounds(WIDTH, HEIGHT, viewRef.current.k);
                const rawX = panRef.current.originX + point.x - panRef.current.x;
                const rawY = panRef.current.originY + point.y - panRef.current.y;
                setView((current) => ({
                  ...current,
                  x: resistBeyond(rawX, bounds.minX, bounds.maxX, WIDTH),
                  y: resistBeyond(rawY, bounds.minY, bounds.maxY, HEIGHT),
                }));
              }
            }}
            onPointerUp={finishPointerInteraction}
            onPointerCancel={finishPointerInteraction}
            onLostPointerCapture={finishPointerInteraction}
          >
            <defs>
              <clipPath id="pc-graph-viewport">
                <rect x="0" y={STAGE_BAND_HEIGHT} width={WIDTH} height={HEIGHT - STAGE_BAND_HEIGHT} />
              </clipPath>
              <filter id="pc-graph-glow"><feGaussianBlur stdDeviation="4" result="blur" /><feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge></filter>
              <marker id="pc-graph-arrow-base" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4L0 8Z" /></marker>
              <marker id="pc-graph-arrow-scope" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4L0 8Z" /></marker>
              <marker id="pc-graph-arrow-elevation" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4L0 8Z" /></marker>
              <marker id="pc-graph-arrow-fallback" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4L0 8Z" /></marker>
            </defs>
            <g clipPath="url(#pc-graph-viewport)">
            <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
              {visibleEdges.map((edge) => {
                const source = nodeMap.get(typeof edge.source === "string" ? edge.source : String(edge.source));
                const target = nodeMap.get(typeof edge.target === "string" ? edge.target : String(edge.target));
                if (!source || !target) return null;
                const focusedAgentId = focusedAgentNodeId
                  ? shown.nodes.find((node) => node.id === focusedAgentNodeId)?.agentId
                  : selectedNode?.kind === "agent" ? selectedNode.agentId : null;
                const hidden = Boolean(focusedAgentId && edge.agentId && edge.agentId !== focusedAgentId);
                const gate = nodeMap.get("gate:passcontrol");
                const credential = nodeMap.get("credential:vault");
                const permissionPath = !isBaseEdge(edge) && gate && credential
                  ? routePath([source, gate, credential, target])
                  : null;
                const marker = edge.kind === "scope"
                  ? "url(#pc-graph-arrow-scope)"
                  : edge.kind === "elevation"
                    ? "url(#pc-graph-arrow-elevation)"
                    : edge.kind === "fallback"
                      ? "url(#pc-graph-arrow-fallback)"
                      : "url(#pc-graph-arrow-base)";
                const label = routeLabel(edge);
                const description = routeDescription(edge, source.label, target.label);
                return <g key={edge.id} data-muted={hidden}>
                  <title>{description}</title>
                  {permissionPath ? (
                    <path className={`pc-control-graph__edge is-${edge.kind}`} data-muted={hidden} d={permissionPath} markerEnd={marker} />
                  ) : (
                    <line className={`pc-control-graph__edge is-${edge.kind}`} data-muted={hidden} x1={source.x} y1={source.y} x2={target.x} y2={target.y} markerEnd={marker} />
                  )}
                  {label ? <text className={`pc-control-graph__route-label is-${edge.kind}`} x={((credential?.x ?? source.x ?? 0) + (target.x ?? 0)) / 2} y={((credential?.y ?? source.y ?? 0) + (target.y ?? 0)) / 2 - 9} textAnchor="middle">{visibleNodeLabel(label)}</text> : null}
                  {edge.kind === "elevation" && edge.expiresAt ? <text className="pc-control-graph__edge-label" x={((source.x ?? 0) + (target.x ?? 0)) / 2} y={((source.y ?? 0) + (target.y ?? 0)) / 2 - 7} textAnchor="middle">break glass · {remainingBrief(edge.expiresAt, clock)}</text> : null}
                </g>;
              })}
              {eventPath && shownActiveEvent && !reducedMotion ? (
                <g className={`pc-control-graph__event is-${shownActiveEvent.tone}`} data-event-state={shownActiveEvent.stop}>
                  <path id={`event-path-${shownActiveEvent.id}`} d={eventPath} />
                  <circle r="7" filter="url(#pc-graph-glow)">
                    <animateMotion dur="1.35s" fill="freeze" path={eventPath} />
                  </circle>
                </g>
              ) : null}
              {shownActiveEvent?.receiptRecorded && shownActiveEvent.providerNodeId && nodeMap.get(shownActiveEvent.providerNodeId) ? <text className="pc-control-graph__receipt-marker" x={(nodeMap.get(shownActiveEvent.providerNodeId)?.x ?? 0) + 44} y={(nodeMap.get(shownActiveEvent.providerNodeId)?.y ?? 0) - 34}>receipt recorded</text> : null}
              {shown.nodes.map((node) => {
                const forceNode = nodeMap.get(node.id);
                if (!forceNode) return null;
                const radius = nodeRadius(node, agentCount);
                const compact = node.kind === "agent" && agentCount >= DENSE_AGENT_LABEL_THRESHOLD;
                const selected = selectedNodeId === node.id;
                const showLabel = shouldShowNodeLabel({
                  node,
                  agentCount,
                  selectedNodeId,
                  focusedAgentNodeId,
                  hoveredNodeId,
                  focusedNodeId,
                  recentAgentNodeIds,
                  agentDetail: node.agentId ? shown.agents[node.agentId] : undefined,
                });
                const activeStage = shownActiveEvent
                  ? node.id === shownActiveEvent.agentNodeId
                    ? "source"
                    : node.kind === "gate"
                      ? shownActiveEvent.stop === "gate" ? "stopped" : "reached"
                      : node.kind === "credential"
                        ? shownActiveEvent.stop === "credential" ? "stopped" : (["provider", "receipt"].includes(shownActiveEvent.stop) ? "reached" : "idle")
                        : node.kind === "provider" && node.id === shownActiveEvent.providerNodeId
                          ? shownActiveEvent.stop === "provider" ? "stopped" : shownActiveEvent.stop === "receipt" ? "reached" : "idle"
                          : "idle"
                  : "idle";
                return (
                  <g
                    key={node.id}
                    className={`pc-control-graph__node is-${node.kind}`}
                    data-node-id={node.id}
                    data-state={node.state}
                    data-selected={selected}
                    data-event-stage={activeStage}
                    data-label-visible={showLabel ? "true" : "false"}
                    transform={`translate(${forceNode.x ?? 0} ${forceNode.y ?? 0})`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.kind} ${node.label}, ${node.state}`}
                    onPointerEnter={() => setHoveredNodeId(node.id)}
                    onPointerLeave={() => setHoveredNodeId((current) => (current === node.id ? null : current))}
                    onFocus={() => setFocusedNodeId(node.id)}
                    onBlur={() => setFocusedNodeId((current) => (current === node.id ? null : current))}
                    onClick={() => setSelectedNodeId(node.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setSelectedNodeId(node.id);
                      }
                    }}
                    onDoubleClick={() => {
                      forceNode.fx = null;
                      forceNode.fy = null;
                      simulationRef.current?.alpha(0.45).restart();
                    }}
                    onPointerDown={(event) => {
                      if (!event.isPrimary || event.button !== 0) return;
                      event.stopPropagation();
                      setSelectedNodeId(node.id);
                      svgRef.current?.setPointerCapture(event.pointerId);
                      dragRef.current = node.id;
                      forceNode.fx = forceNode.x;
                      forceNode.fy = forceNode.y;
                      simulationRef.current?.alphaTarget(0.18).restart();
                    }}
                  >
                    <title>
                      {node.kind === "agent" ? `${node.label} (${agentMetaLabel(node)})` : node.label}
                    </title>
                    <circle r={radius} />
                    <circle className="pc-control-graph__node-ring" r={radius + (compact ? 5 : 7)} />
                    {showLabel ? (
                      <>
                        <text y={radius + (compact ? 15 : 23)} textAnchor="middle">{visibleNodeLabel(node.label)}</text>
                        <text className="pc-control-graph__node-meta" y={radius + (compact ? 27 : 35)} textAnchor="middle">
                          {node.kind === "agent"
                            ? agentMetaLabel(node)
                            : node.kind === "gate"
                              ? "kill · scope · policy · budget"
                              : node.kind === "credential"
                                ? "key stays server-side"
                                : node.state === "ready" ? "key ready" : node.state === "missing" ? "no key" : "topology not loaded"}
                        </text>
                      </>
                    ) : null}
                  </g>
                );
              })}
            </g>
            </g>
            <g className="pc-control-graph__stages" aria-hidden="true" data-stage-band="true">
              <rect className="pc-control-graph__stage-band" x="0" y="0" width={WIDTH} height={STAGE_BAND_HEIGHT} />
              <line className="pc-control-graph__stage-divider" x1="0" y1={STAGE_BAND_HEIGHT} x2={WIDTH} y2={STAGE_BAND_HEIGHT} />
              <text x={view.x + 155 * view.k} y={STAGE_CAPTION_Y} textAnchor="middle">1 · Agent asks</text>
              <text x={view.x + 470 * view.k} y={STAGE_CAPTION_Y} textAnchor="middle">2 · Controls check</text>
              <text x={view.x + 620 * view.k} y={STAGE_CAPTION_Y} textAnchor="middle">3 · Key used here</text>
              <text x={view.x + 820 * view.k} y={STAGE_CAPTION_Y} textAnchor="middle">4 · Provider</text>
            </g>
          </svg>
          {shown.nodes.filter((node) => node.kind === "agent").length === 0 ? (
            <div className="pc-control-graph__empty"><Expand aria-hidden="true" /><strong>No agents yet</strong><span>Create an agent and its capability path will appear here.</span></div>
          ) : shown.events.length === 0 ? (
            <div className="pc-control-graph__waiting">Waiting for a real governed call.</div>
          ) : null}
          <div className="sr-only">
            <h2>Graph relationships</h2>
            <ul>{shown.edges.map((edge) => <li key={edge.id}>{edge.kind}: {shown.nodes.find((node) => node.id === edge.source)?.label} to {shown.nodes.find((node) => node.id === edge.target)?.label}</li>)}</ul>
          </div>
        </div>

        <aside className="pc-control-graph__rail" aria-label="Graph inspector and recent events">
          {presentation ? (
            <section
              className="pc-control-graph__outcome"
              data-outcome-tone={presentationOutcome?.tone ?? "idle"}
              data-stop-boundary={presentationOutcome?.stop ?? "idle"}
            >
              <h3 className="pc-control-graph__rail-title">Latest new stored event</h3>
              {shownActiveEvent && presentationOutcome ? (
                <>
                  <strong>{presentationOutcome.label}</strong>
                  <span>{shown.agents[shownActiveEvent.row.agent_id ?? ""]?.name ?? "Historical identity"}</span>
                  <p>{shownActiveEvent.row.provider ?? "unknown provider"}{shownActiveEvent.row.model ? ` / ${shownActiveEvent.row.model}` : ""}</p>
                  <small>{authenticationProofLabel(shownActiveEvent.row.auth_method)}</small>
                  {shownActiveEvent.receiptRecorded ? <span className="pc-control-graph__receipt-badge">Receipt returned</span> : null}
                </>
              ) : (
                <><strong>Standing by</strong><p>Static lines show configured capability routes. They are not calls.</p></>
              )}
            </section>
          ) : null}
          <section className="pc-control-graph__inspector">
            <h3 className="pc-control-graph__rail-title">Selected object</h3>
            {!selectedNode ? (
              <p className="pc-control-graph__hint">
                Select an agent, gate, key boundary, or provider in the graph to inspect its access and state.
              </p>
            ) : selectedAgent ? (
              <>
                <h2>{selectedAgent.name}</h2>
                <span className="pc-control-graph__state" data-state={selectedAgent.emergencyBlocked ? "armed" : selectedAgent.status}>
                  {selectedAgent.emergencyBlocked
                    ? "Emergency blocked"
                    : `${selectedAgent.status.slice(0, 1).toUpperCase()}${selectedAgent.status.slice(1)}`}
                </span>
                <dl>
                  {!presentation ? <div><dt>Passport suffix</dt><dd><code>{selectedAgent.passportSuffix ? `…${selectedAgent.passportSuffix}` : "Direct-only identity"}</code></dd></div> : null}
                  <div><dt>Normal access</dt><dd>{selectedAgent.scopes.length ? selectedAgent.scopes.map((scope) => `${scope.provider}: ${scope.models.join(", ") || "no models"}`).join(" · ") : "No provider scope"}</dd></div>
                  {!presentation ? <div><dt>Token budget</dt><dd>{selectedAgent.budgetTokens == null ? "Unlimited" : `${selectedAgent.spentTokens.toLocaleString("en-US")} / ${selectedAgent.budgetTokens.toLocaleString("en-US")}`}</dd></div> : null}
                  {!presentation ? <div><dt>Cost budget</dt><dd>{selectedAgent.budgetCents == null ? "Unlimited" : `$${(selectedAgent.spentMicrocents / 100_000_000).toFixed(2)} / $${(selectedAgent.budgetCents / 100).toFixed(2)}`}</dd></div> : null}
                  <div><dt>Live policy</dt><dd>{selectedAgent.policyEnabled ? "Configured" : "No additional policy"}</dd></div>
                  <div><dt>Break glass</dt><dd>{selectedAgent.elevationExpiresAt ? <>Open until <DashboardTimestamp value={selectedAgent.elevationExpiresAt} kind="short" /></> : "Closed"}</dd></div>
                </dl>
                {!presentation ? <div className="pc-control-graph__links"><Link href={`/dashboard/agents/${selectedAgent.id}#agent-identity`}>Identity</Link><Link href={`/dashboard/agents/${selectedAgent.id}#agent-policy`}>Policy</Link><Link href={`/dashboard/agents/${selectedAgent.id}#agent-activity`}>Activity</Link></div> : null}
              </>
            ) : selectedNode.kind === "provider" ? (
              <><h2>{selectedNode.label}</h2><span className="pc-control-graph__state" data-state={selectedNode.state}>{selectedNode.state === "ready" ? "Provider key ready" : selectedNode.state === "missing" ? "Provider key missing" : "Topology not loaded"}</span><p>{selectedProviderAgents.length ? `Reachable by ${[...new Set(selectedProviderAgents)].join(", ")}.` : "No current agent capability reaches this provider."}</p></>
            ) : selectedNode.kind === "credential" ? (
              <><h2>Server-side provider key</h2><span className="pc-control-graph__state" data-state={selectedNode.state}>Credential boundary</span><p>PassControl reaches this stage only after the call passes its checks and reserves budget. The provider key is injected here and never sent back to the agent.</p></>
            ) : (
              <><h2>{selectedNode.label}</h2><span className="pc-control-graph__state" data-state={selectedNode.state}>{selectedNode.state === "armed" ? "Kill switch armed" : "Checking eligible calls"}</span><p>This is the decision point: kill state, suspension, model scope, live policy, rate limit and budget checks run here. A refusal stops here; it never reaches the provider.</p></>
            )}
          </section>

          <section className="pc-control-graph__events">
            <div><h3 className="pc-control-graph__rail-title">Recorded events</h3><span>Newest first · {shown.events.length}</span></div>
            <p className="pc-control-graph__event-key"><span className="is-allowed">Allowed</span><span className="is-blocked">Stopped</span><span className="is-warning">Provider/setup issue</span></p>
            {shown.events.length ? <ol>{shown.events.map((event, index) => {
              const origin = liveEventIdsRef.current.has(snapshot.events[index]?.id ?? "") ? "live" : "stored";
              return (
              <li key={event.id} data-tone={event.tone} data-event-origin={origin} data-stop-boundary={event.stop}>
                <button type="button" disabled={presentation} onClick={() => setSelectedRow(event.row)}>
                  <span>{event.row.provider ?? "unknown"}{event.row.model ? ` / ${event.row.model}` : ""}</span>
                  <strong>{shortStatus(event)}</strong>
                  <small>{presentation ? (origin === "live" ? "Newly recorded" : "Stored event") : <><DashboardTimestamp value={event.row.created_at} kind="time" />{event.receiptRecorded ? " · receipt recorded" : ""}</>}</small>
                </button>
              </li>
            );})}</ol> : <p className="pc-control-graph__hint">No stored calls yet. The graph will stay still until one arrives.</p>}
          </section>
        </aside>
      </div>

      </div>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {shownActiveEvent ? `New governed call: ${shownActiveEvent.label}.` : ""}
      </div>
      {!presentation ? <CallDetailDrawer row={selectedRow} open={Boolean(selectedRow)} onOpenChange={(open) => !open && setSelectedRow(null)} currentShadowRevision={selectedRow?.agent_id ? callContext.shadowRevisions[selectedRow.agent_id] ?? null : null} agentName={selectedRow?.agent_id ? callContext.agentNames[selectedRow.agent_id] ?? null : null} /> : null}
    </div>

    <details className="pc-section pc-disclosure pc-disclosure--inline pc-disclosure--help" data-graph-help>
      <summary className="pc-disclosure__summary">
        <span className="pc-disclosure__text">
          <strong>How it works</strong>
        </span>
        <ChevronDown aria-hidden="true" className="pc-disclosure__chevron" />
      </summary>
      <div className="pc-section__body grid gap-4 text-sm leading-6 text-muted-foreground">
        <div className="pc-control-graph__legend-list" aria-label="How to read the graph">
          <p className="m-0 max-w-prose text-foreground font-medium">
            Lines are possible routes—not calls.
          </p>
          <ul className="pc-control-graph__legend-items">
            <li><span className="pc-control-graph__swatch is-base" aria-hidden="true" />Identity and checked dispatch path</li>
            <li><span className="pc-control-graph__swatch is-scope" aria-hidden="true" />Selected agent&apos;s allowed models</li>
            <li><span className="pc-control-graph__swatch is-elevation" aria-hidden="true" />Temporary break-glass access</li>
            <li><span className="pc-control-graph__swatch is-fallback" aria-hidden="true" />Fallback route</li>
          </ul>
          <p className="m-0 max-w-prose">
            A moving dot appears only when a new stored call arrives.{" "}
            {historyNote ?? "The graph never reconstructs history with today's policy."}
          </p>
        </div>

        <div className="pc-control-graph__explainer">
          <h3>How a call moves</h3>
          <ol>
            <li><strong>Agent asks.</strong><span>Its individual identity enters PassControl.</span></li>
            <li><strong>PassControl checks.</strong><span>Kill switch, suspension, model scope, policy, rate and budget.</span></li>
            <li><strong>PassControl uses the key.</strong><span>The provider key stays on the server and is never returned to the agent.</span></li>
            <li><strong>Provider receives the call.</strong><span>Only after every required check allows it.</span></li>
          </ol>
          <p className="max-w-prose">
            Select an agent in the graph to reveal its allowed-model routes.
          </p>
        </div>
      </div>
    </details>
    </div>
  );
}
