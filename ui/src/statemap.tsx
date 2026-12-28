// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import type { StateInfo, Workflow } from "./api.ts";

/**
 * A workflow's states as a small left-to-right graph. Columns are the
 * distance from the initial state (breadth first); states nothing reaches
 * (moved to by hand only) go in a last column. Moves forward are arrows
 * between columns; moves back, sideways or to itself loop underneath.
 */

const H = 48;
const COL_GAP = 64;
const ROW_GAP = 18;
const PAD = 12;
/** Room right of the last column, for moves within it. */
const RIGHT = 36;
const LOOP_GAP = 14;
/** Where moves back leave and arrive on a box, below the forward arrows at mid-height. */
const BACK_Y = H * 0.76;
const LANE = 7;
const R = 6;
/**
 * A state with this many ways out or more is a hub (a "took over" that goes
 * back to wherever the routine was): its moves back would loop under the
 * whole map, so they are drawn only when the routine took them, or while the
 * state is hovered or highlighted. They are routed after all the others, so
 * showing them moves nothing else. Its moves forward are always drawn.
 */
const HUB = 5;

interface Node {
  s: StateInfo;
  col: number;
  row: number;
  x: number;
  y: number;
  w: number;
}

let canvas: CanvasRenderingContext2D | null | undefined;

/** Width of `text` as the page will draw it; a guess when there is no canvas. */
function textWidth(text: string, font: string, fallbackPerChar: number): number {
  if (canvas === undefined) canvas = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  if (!canvas) return text.length * fallbackPerChar;
  canvas.font = font;
  return canvas.measureText(text).width;
}

function nodeWidth(s: StateInfo): number {
  const family = typeof document === "undefined" ? "sans-serif" : getComputedStyle(document.body).fontFamily;
  // A hub's badge (↗7) sits right of its title.
  const title = textWidth(s.title, `500 13px ${family}`, 8) + (s.next.length >= HUB ? 28 : 0);
  const name = textWidth(`${s.name}${s.manual ? " · manual" : ""}`, `11px ui-monospace, "SF Mono", Menlo, monospace`, 7);
  return Math.ceil(Math.max(96, title, name) + 22);
}

function layout(wf: Workflow): { nodes: Map<string, Node>; width: number; height: number } {
  const byName = new Map(wf.states.map((s) => [s.name, s]));
  const col = new Map<string, number>([[wf.initial, 0]]);
  const queue = [wf.initial];
  while (queue.length) {
    const cur = queue.shift() as string;
    for (const n of byName.get(cur)?.next ?? []) {
      if (!col.has(n)) {
        col.set(n, (col.get(cur) ?? 0) + 1);
        queue.push(n);
      }
    }
  }
  const reached = Math.max(0, ...col.values());
  for (const s of wf.states) if (!col.has(s.name)) col.set(s.name, reached + 1);

  // Columns in order; inside a column, order by where the states leading here sit (fewer crossings).
  const cols: StateInfo[][] = [];
  for (const s of wf.states) (cols[col.get(s.name) ?? 0] ??= []).push(s);
  const rowOf = new Map<string, number>();
  cols.forEach((states, c) => {
    if (c > 0) {
      const weight = (s: StateInfo) => {
        const from = wf.states.filter((p) => p.next.includes(s.name) && (col.get(p.name) ?? 0) < c).map((p) => rowOf.get(p.name) ?? 0);
        return from.length ? from.reduce((a, b) => a + b, 0) / from.length : Number.MAX_SAFE_INTEGER;
      };
      states.sort((a, b) => weight(a) - weight(b));
    }
    states.forEach((s, i) => rowOf.set(s.name, i));
  });

  const nodes = new Map<string, Node>();
  const rows = Math.max(1, ...cols.map((c) => c.length));
  const height = rows * H + (rows - 1) * ROW_GAP;
  let x = PAD;
  for (const states of cols) {
    if (!states.length) continue;
    const w = Math.max(...states.map(nodeWidth));
    const colHeight = states.length * H + (states.length - 1) * ROW_GAP;
    const top = PAD + (height - colHeight) / 2;
    states.forEach((s, i) => {
      nodes.set(s.name, { s, col: col.get(s.name) ?? 0, row: i, x, y: top + i * (H + ROW_GAP), w });
    });
    x += w + COL_GAP;
  }
  return { nodes, width: x - COL_GAP + RIGHT, height: height + 2 * PAD };
}

const f = (n: number) => String(Math.round(n * 10) / 10);

/** A polyline with rounded corners. */
function rounded(points: [number, number][]): string {
  const [first, ...rest] = points;
  if (!first) return "";
  let d = `M${f(first[0])},${f(first[1])}`;
  rest.forEach((p, i) => {
    const prev = points[i] as [number, number];
    const next = rest[i + 1];
    if (!next) {
      d += ` L${f(p[0])},${f(p[1])}`;
      return;
    }
    // Stop short of the corner, then curve round it.
    const r = Math.min(R, Math.hypot(p[0] - prev[0], p[1] - prev[1]) / 2, Math.hypot(next[0] - p[0], next[1] - p[1]) / 2);
    const a = toward(p, prev, r);
    const b = toward(p, next, r);
    d += ` L${f(a[0])},${f(a[1])} Q${f(p[0])},${f(p[1])} ${f(b[0])},${f(b[1])}`;
  });
  return d;
}

function toward(from: [number, number], to: [number, number], dist: number): [number, number] {
  const len = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
  return [from[0] + ((to[0] - from[0]) / len) * dist, from[1] + ((to[1] - from[1]) / len) * dist];
}

/** What to emphasise: one move (`from` → `to`), or everything touching one state. */
export type Highlight = { kind: "move"; from: string; to: string } | { kind: "state"; name: string } | null;

interface Edge {
  from: string;
  to: string;
  d: string;
  /** Where a count label goes. */
  label: [number, number];
  back: boolean;
  /** Not a declared move: someone forced it. */
  forced: boolean;
}

export const moveKey = (from: string, to: string) => `${from}\u2192${to}`;

export function StateMap({
  wf,
  current,
  status,
  detailed = false,
  traversed,
  highlight = null,
  onHoverState,
  onSelectState,
  onSelectMove,
  selected = null,
  progress = null,
  legend = false,
  breakpoints,
  canMove,
  proposed = null,
  marks,
  exitLabel,
  agents,
}: {
  wf: Workflow;
  current: string;
  status: string;
  /** What the current state says about where it is, shown under its node. */
  progress?: string | null;
  detailed?: boolean;
  /** Moves this routine made, by `moveKey`, with how often. Drawn heavier; undeclared ones are added. */
  traversed?: Map<string, number>;
  highlight?: Highlight;
  onHoverState?: (name: string | null) => void;
  /** Makes the states clickable: the one clicked (again: null). */
  onSelectState?: (name: string | null) => void;
  /** Makes the moves (edges) clickable. */
  onSelectMove?: (from: string, to: string) => void;
  /** The state whose details are shown. */
  selected?: string | null;
  /** Explain the boxes and arrows under the map. */
  legend?: boolean;
  /** States the routine stops before entering: a dot on their edge. */
  breakpoints?: Set<string>;
  /** States the routine may move to from where it is (its state's `next`). */
  canMove?: Set<string>;
  /** The move a held routine chose and waits to make. */
  proposed?: { from: string; to: string } | null;
  /** States to mark by how they touch a data field: the rest fade. */
  marks?: Map<string, "write" | "read">;
  /** The exits a move is, by name: shown on the highlighted moves. */
  exitLabel?: (from: string, to: string) => string | undefined;
  /** States that started agents, with how many roles: a marker in their corner. */
  agents?: Map<string, number>;
}) {
  const { nodes, width, height } = layout(wf);
  const box = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const here = nodes.get(current);
  /** The current state's centre; a number, so a live refresh that does not move it leaves the scroll alone. */
  const centre = here ? here.x + here.w / 2 : null;
  // When the graph is wider than the screen (phones), bring the current state into view.
  useEffect(() => {
    const el = box.current;
    const svg = el?.querySelector("svg");
    if (!el || !svg || centre === null || el.scrollWidth <= el.clientWidth) return;
    el.scrollLeft = centre * (svg.getBoundingClientRect().width / width) - el.clientWidth / 2;
  }, [centre, width]);
  const zoom = useZoom(box, width);
  const colRight = new Map<number, number>();
  for (const n of nodes.values()) colRight.set(n.col, n.x + n.w);
  const bottom = Math.max(...[...nodes.values()].map((n) => n.y + H));
  /** Vertical lanes in the gap right of each column, handed out one by one. */
  const lanes = new Map<number, number>();
  const lane = (c: number) => {
    const k = lanes.get(c) ?? 0;
    lanes.set(c, k + 1);
    return (colRight.get(c) ?? 0) + 12 + k * LANE;
  };
  let channels = 0;
  const route = (from: Node, to: Node, forced: boolean): Edge => {
    const base = { from: from.s.name, to: to.s.name, forced };
    if (to.col > from.col) {
      const sx = from.x + from.w;
      const sy = from.y + H / 2;
      const tx = to.x - 2;
      const ty = to.y + H / 2;
      const mid = (sx + tx) / 2;
      return { ...base, back: false, d: `M${f(sx)},${f(sy)} C${f(mid)},${f(sy)} ${f(mid)},${f(ty)} ${f(tx)},${f(ty)}`, label: [mid, (sy + ty) / 2] };
    }
    const sy = from.y + BACK_Y;
    const ty = to.y + BACK_Y;
    const end: [number, number] = [to.x + to.w + 2, ty];
    if (from === to) {
      // A small loop on the box's right edge.
      const x = from.x + from.w;
      return { ...base, back: true, d: `M${f(x)},${f(from.y + H * 0.3)} C${f(x + 26)},${f(from.y + H * 0.2)} ${f(x + 26)},${f(sy + 4)} ${f(x + 2)},${f(sy)}`, label: [x + 22, from.y + H * 0.5] };
    }
    let pts: [number, number][];
    if (from.col === to.col) {
      // Same column: out the right side, along the gap, back in the right side.
      const x = lane(from.col);
      pts = [[from.x + from.w, sy], [x, sy], [x, ty], end];
    } else if (from.col === to.col + 1) {
      // One column back: through the gap between the two columns.
      const x = lane(to.col);
      pts = [[from.x, sy], [x, sy], [x, ty], end];
    } else {
      // Further back: down the gap left of the source, along the bottom, up the gap right of the target.
      const out = lane(from.col - 1);
      const into = lane(to.col);
      const y = bottom + LOOP_GAP * ++channels;
      pts = [[from.x, sy], [out, sy], [out, y], [into, y], [into, ty], end];
    }
    const a = pts[1] as [number, number];
    const b = pts[2] as [number, number];
    return { ...base, back: true, d: rounded(pts), label: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
  };
  const edges: Edge[] = [];
  const declared = new Set<string>();
  const isHub = (n: Node) => n.s.next.length >= HUB;
  /** A hub's moves are shown while it is hovered or highlighted. */
  const open = (name: string) => hovered === name || (highlight?.kind === "state" && highlight.name === name) || (highlight?.kind === "move" && highlight.from === name);
  const later: [Node, Node][] = [];
  for (const from of nodes.values()) {
    for (const n of from.s.next) {
      const to = nodes.get(n);
      if (!to) continue;
      declared.add(moveKey(from.s.name, n));
      // A hub's moves back loop under the whole map: on demand. Its moves forward stay.
      const isProposed = proposed?.from === from.s.name && proposed.to === n;
      if (isHub(from) && to.col <= from.col && !traversed?.has(moveKey(from.s.name, n)) && !isProposed) {
        if (open(from.s.name)) later.push([from, to]);
        continue;
      }
      edges.push(route(from, to, false));
    }
  }
  for (const key of traversed?.keys() ?? []) {
    if (declared.has(key)) continue;
    const [a, b] = key.split("\u2192");
    const from = nodes.get(a ?? "");
    const to = nodes.get(b ?? "");
    if (from && to) edges.push(route(from, to, true));
  }
  for (const [from, to] of later) edges.push(route(from, to, false));
  const visited = new Set<string>([...(traversed?.keys() ?? [])].flatMap((k) => k.split("\u2192")));
  const lit = (e: Edge) =>
    highlight?.kind === "move" ? e.from === highlight.from && e.to === highlight.to : highlight?.kind === "state" ? e.from === highlight.name || e.to === highlight.name : false;
  const litNode = (name: string) =>
    marks?.has(name) ||
    (highlight?.kind === "move" ? name === highlight.from || name === highlight.to : highlight?.kind === "state" ? name === highlight.name : false);
  const marking = Boolean(marks?.size);
  const svgHeight = channels ? bottom + LOOP_GAP * (channels + 1) : height;
  const id = `arrow-${wf.name.replace(/[^\w-]/g, "")}`;
  const edgeClass = (e: Edge) => {
    const used = traversed?.has(moveKey(e.from, e.to));
    const next = proposed?.from === e.from && proposed.to === e.to;
    return ["edge", e.back ? "edge-back" : "", e.forced ? "edge-forced" : "", used ? "used" : traversed ? "unused" : "", lit(e) ? "lit" : "", next ? "proposed" : ""].join(" ");
  };
  // Lit edges last, so they draw over the others.
  const ordered = [...edges].sort((a, b) => Number(lit(a)) - Number(lit(b)));
  return (
    <div className={`state-graph ${highlight || marking ? "has-highlight" : ""}`}>
      <div className="zoom-row">
        <ZoomControls zoom={zoom} />
      </div>
      <div ref={box} className={`state-viewport ${zoom.k === null ? "" : "zoomed"} ${zoom.dragging ? "dragging" : ""}`} onPointerDown={zoom.onPointerDown}>
      <svg style={zoom.k === null ? { width: "100%", maxWidth: width, ["--w" as string]: width } : { width: width * zoom.k, maxWidth: "none", minWidth: 0 }} viewBox={`0 0 ${String(width)} ${String(svgHeight)}`} role="img" aria-label={`States of ${wf.title}`}>
        <defs>
          {["", "-used", "-lit"].map((v) => (
            <marker key={v} id={`${id}${v}`} viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className={`edge-head${v}`} />
            </marker>
          ))}
        </defs>
        {ordered.map((e) => {
          const used = traversed?.has(moveKey(e.from, e.to));
          return <path key={moveKey(e.from, e.to)} d={e.d} className={edgeClass(e)} markerEnd={`url(#${id}${lit(e) ? "-lit" : used ? "-used" : ""})`} />;
        })}
        {onSelectMove &&
          edges.map((e) => (
            <path key={`hit${moveKey(e.from, e.to)}`} d={e.d} className="edge-hit" onClick={() => onSelectMove(e.from, e.to)}>
              <title>{`${e.from} → ${e.to}: what was handed on`}</title>
            </path>
          ))}
        {[...nodes.values()].map((n) => {
          const cls = [
            "node",
            n.s.terminal ? "terminal" : "",
            n.s.name === current ? `current current-${status}` : "",
            isHub(n) ? "hub" : "",
            visited.has(n.s.name) ? "visited" : "",
            litNode(n.s.name) ? "lit" : "",
            marks?.has(n.s.name) ? `mark-${marks.get(n.s.name) ?? ""}` : "",
            selected === n.s.name ? "selected" : "",
            canMove?.has(n.s.name) ? "can-move" : "",
            proposed?.to === n.s.name ? "proposed" : "",
            onSelectState ? "clickable" : "",
          ].join(" ");
          return (
            <g
              key={n.s.name}
              className={cls}
              transform={`translate(${String(n.x)},${String(n.y)})`}
              onMouseEnter={() => {
                setHovered(n.s.name);
                onHoverState?.(n.s.name);
              }}
              onMouseLeave={() => {
                setHovered(null);
                onHoverState?.(null);
              }}
              {...(onSelectState
                ? {
                    onClick: () => onSelectState(selected === n.s.name ? null : n.s.name),
                    role: "button",
                    tabIndex: 0,
                    onKeyDown: (e: KeyboardEvent) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelectState(selected === n.s.name ? null : n.s.name);
                      }
                    },
                  }
                : {})}
            >
              <title>
                {(n.s.description ? `${n.s.title}: ${n.s.description}` : n.s.title) + (isHub(n) ? `\n${String(n.s.next.length)} ways out; the ones back are shown while you point at it: ${n.s.next.join(", ")}` : "")}
              </title>
              <rect width={n.w} height={H} rx={8} />
              <text x={10} y={20} className="node-title">
                {n.s.title}
              </text>
              <text x={10} y={37} className="node-name">
                {n.s.name}
                {n.s.manual ? " · manual" : ""}
              </text>
              {breakpoints?.has(n.s.name) && (
                <circle cx={0} cy={H / 2} r={5} className="node-breakpoint">
                  <title>breakpoint: the routine stops before it moves here</title>
                </circle>
              )}
              {agents?.has(n.s.name) && (
                <text x={n.w - 8} y={37} textAnchor="end" className="node-agents">
                  ◆{(agents.get(n.s.name) ?? 0) > 1 ? String(agents.get(n.s.name)) : ""}
                  <title>{`runs ${String(agents.get(n.s.name))} agent${agents.get(n.s.name) === 1 ? "" : "s"}`}</title>
                </text>
              )}
              {isHub(n) && (
                <text x={n.w - 8} y={20} textAnchor="end" className="node-hub">
                  ↗{n.s.next.length}
                </text>
              )}
              {progress && n.s.name === current && (
                <text x={n.w / 2} y={H + 14} textAnchor="middle" className="node-progress">
                  {progress}
                </text>
              )}
            </g>
          );
        })}
        {ordered.map((e) => {
          const count = traversed?.get(moveKey(e.from, e.to)) ?? 0;
          if (count < 2) return null;
          return (
            <g key={`n${moveKey(e.from, e.to)}`} className={`edge-count ${lit(e) ? "lit" : ""}`} transform={`translate(${f(e.label[0])},${f(e.label[1])})`}>
              <rect x={-11} y={-8} width={22} height={16} rx={8} />
              <text textAnchor="middle" dy={4}>
                ×{count}
              </text>
            </g>
          );
        })}
        {exitLabel && !marking && ordered.filter(lit).map((e) => <ExitPill key={`x${moveKey(e.from, e.to)}`} e={e} text={exitLabel(e.from, e.to)} />)}
      </svg>
      </div>
      {legend && <Legend routine={traversed !== undefined} hubs={[...nodes.values()].some(isHub)} breakpoints={breakpoints !== undefined} />}
      {detailed && wf.states.some((s) => s.description) && (
        <dl className="state-descs small">
          {wf.states
            .filter((s) => s.description)
            .map((s) => (
              <div key={s.name}>
                <dt>{s.title}</dt>
                <dd className="muted">{s.description}</dd>
              </div>
            ))}
        </dl>
      )}
    </div>
  );
}

/** The exit names on a highlighted move, in a pill at its middle. */
function ExitPill({ e, text }: { e: Edge; text: string | undefined }) {
  if (!text) return null;
  const family = typeof document === "undefined" ? "sans-serif" : getComputedStyle(document.body).fontFamily;
  const w = Math.ceil(textWidth(text, `600 11px ${family}`, 6.5)) + 12;
  return (
    <g className="edge-exit" transform={`translate(${f(e.label[0])},${f(e.label[1])})`}>
      <rect x={-w / 2} y={-9} width={w} height={18} rx={9} />
      <text textAnchor="middle" dy={4}>
        {text}
      </text>
    </g>
  );
}

/** A little sample of a box or an arrow, drawn with the map's own classes. */
function Sample({ children, w = 34 }: { children: ReactNode; w?: number }) {
  return (
    <svg width={w} height={16} viewBox={`0 0 ${String(w)} 16`} aria-hidden="true" className="legend-sample">
      {children}
    </svg>
  );
}

function Box({ cls }: { cls: string }) {
  return (
    <Sample w={26}>
      <g className={`node ${cls}`}>
        <rect x={1.5} y={1.5} width={23} height={13} rx={3.5} />
      </g>
    </Sample>
  );
}

function Breakpoint() {
  return (
    <Sample w={14}>
      <circle cx={7} cy={8} r={5} className="node-breakpoint" />
    </Sample>
  );
}

function Arrow({ cls }: { cls: string }) {
  return (
    <Sample>
      <path d="M2,8 L28,8" className={`edge ${cls}`} />
      <path d="M26,4 L32,8 L26,12 z" className={cls.includes("used") ? "edge-head-used" : "edge-head"} />
    </Sample>
  );
}

/** What the boxes and arrows mean. Routine-only entries show only on a routine's map. */
export function Legend({ routine, hubs, breakpoints = false }: { routine: boolean; hubs: boolean; breakpoints?: boolean }) {
  const item = (sample: ReactNode, text: string) => (
    <span className="legend-item">
      {sample}
      <span>{text}</span>
    </span>
  );
  return (
    <div className="state-legend small muted" aria-label="Legend">
      {item(<Box cls="" />, "a state")}
      {item(<Box cls="terminal" />, "dashed: a final state, the routine ends there")}
      {hubs && item(<Box cls="hub" />, "dashed with ↗N: N ways out; its moves back show while you point at it")}
      {routine && item(<Box cls="current" />, "where the routine is now")}
      {routine && item(<Box cls="visited" />, "a state it has been in")}
      {item(<Arrow cls="" />, "solid: a move forward")}
      {item(<Arrow cls="edge-back" />, "dashed: a move back, or to the same state")}
      {routine && item(<Arrow cls="edge-forced used" />, "dotted: a forced move, not one the workflow declares")}
      {routine && item(<Arrow cls="used" />, "thick: a move this routine made (×N: how often)")}
      {breakpoints && item(<Breakpoint />, "a breakpoint: the routine stops before moving there")}
    </div>
  );
}

/* ------------------------------------------------------------ zoom and pan */

const MIN_ZOOM = 0.3;
const MAX_ZOOM = 3;

interface Zoom {
  /** Scale against the map's own size; null: fit the width (the default). */
  k: number | null;
  dragging: boolean;
  set: (k: number | null, anchor?: { x: number; y: number }) => void;
  /** The scale now, whatever drew it. */
  current: () => number;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
}

/**
 * Zoom with ctrl + wheel (a pinch on a trackpad), around the pointer; drag
 * the background to pan. A plain wheel still scrolls the page.
 */
function useZoom(box: RefObject<HTMLDivElement | null>, width: number): Zoom {
  const [k, setK] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const current = () => {
    const svg = box.current?.querySelector("svg");
    return k ?? (svg ? svg.getBoundingClientRect().width / width : 1);
  };
  const set = (next: number | null, anchor?: { x: number; y: number }) => {
    const el = box.current;
    if (!el || next === null) {
      setK(null);
      return;
    }
    const old = current();
    const nk = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    const ax = anchor?.x ?? el.clientWidth / 2;
    const ay = anchor?.y ?? el.clientHeight / 2;
    const px = el.scrollLeft + ax;
    const py = el.scrollTop + ay;
    setK(nk);
    requestAnimationFrame(() => {
      el.scrollLeft = (px * nk) / old - ax;
      el.scrollTop = (py * nk) / old - ay;
    });
  };
  // A wheel listener that may cancel the page's own zoom has to be non-passive, so not React's.
  const latest = useRef(set);
  latest.current = set;
  const kNow = useRef(current);
  kNow.current = current;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      latest.current(kNow.current() * Math.exp(-e.deltaY * 0.0025), { x: e.clientX - r.left, y: e.clientY - r.top });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [box]);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = box.current;
    if (!el || e.button !== 0) return;
    if ((e.target as Element).closest(".node, .edge-hit")) return;
    if (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) return;
    const start = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    el.setPointerCapture(e.pointerId);
    setDragging(true);
    const move = (m: PointerEvent) => {
      el.scrollLeft = start.left - (m.clientX - start.x);
      el.scrollTop = start.top - (m.clientY - start.y);
    };
    const up = () => {
      setDragging(false);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  return { k, dragging, set, current, onPointerDown };
}

function ZoomControls({ zoom }: { zoom: Zoom }) {
  return (
    <div className="zoom-controls" title="ctrl + wheel (or pinch) to zoom, drag to pan">
      <button onClick={() => zoom.set(zoom.current() / 1.25)} aria-label="zoom out">
        −
      </button>
      <button className="zoom-level" onClick={() => zoom.set(1)} title="actual size">
        {zoom.k === null ? "1:1" : `${String(Math.round(zoom.k * 100))}%`}
      </button>
      <button onClick={() => zoom.set(zoom.current() * 1.25)} aria-label="zoom in">
        +
      </button>
      <button onClick={() => zoom.set(null)} disabled={zoom.k === null} title="fit the width">
        fit
      </button>
    </div>
  );
}
