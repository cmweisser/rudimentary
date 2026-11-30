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
  const title = textWidth(s.title, `500 13px ${family}`, 8);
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

export function StateMap({ wf, current, status, detailed = false }: { wf: Workflow; current: string; status: string; detailed?: boolean }) {
  const { nodes, width, height } = layout(wf);
  const forward: string[] = [];
  const back: string[] = [];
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
  for (const from of nodes.values()) {
    for (const n of from.s.next) {
      const to = nodes.get(n);
      if (!to) continue;
      if (to.col > from.col) {
        const sx = from.x + from.w;
        const sy = from.y + H / 2;
        const tx = to.x - 2;
        const ty = to.y + H / 2;
        const mid = (sx + tx) / 2;
        forward.push(`M${f(sx)},${f(sy)} C${f(mid)},${f(sy)} ${f(mid)},${f(ty)} ${f(tx)},${f(ty)}`);
        continue;
      }
      const sy = from.y + BACK_Y;
      const ty = to.y + BACK_Y;
      const end: [number, number] = [to.x + to.w + 2, ty];
      if (from === to) {
        // A small loop on the box's right edge.
        const x = from.x + from.w;
        back.push(`M${f(x)},${f(from.y + H * 0.3)} C${f(x + 26)},${f(from.y + H * 0.2)} ${f(x + 26)},${f(sy + 4)} ${f(x + 2)},${f(sy)}`);
      } else if (from.col === to.col) {
        // Same column: out the right side, along the gap, back in the right side.
        const x = lane(from.col);
        back.push(rounded([[from.x + from.w, sy], [x, sy], [x, ty], end]));
      } else if (from.col === to.col + 1) {
        // One column back: through the gap between the two columns.
        const x = lane(to.col);
        back.push(rounded([[from.x, sy], [x, sy], [x, ty], end]));
      } else {
        // Further back: down the gap left of the source, along the bottom, up the gap right of the target.
        const out = lane(from.col - 1);
        const into = lane(to.col);
        const y = bottom + LOOP_GAP * ++channels;
        back.push(rounded([[from.x, sy], [out, sy], [out, y], [into, y], [into, ty], end]));
      }
    }
  }
  const svgHeight = channels ? bottom + LOOP_GAP * (channels + 1) : height;
  const id = `arrow-${wf.name.replace(/[^\w-]/g, "")}`;
  return (
    <div className="state-graph">
      <svg style={{ width: "100%", maxWidth: width, minWidth: Math.min(width, 560) }} viewBox={`0 0 ${String(width)} ${String(svgHeight)}`} role="img" aria-label={`States of ${wf.title}`}>
        <defs>
          <marker id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="edge-head" />
          </marker>
        </defs>
        {forward.map((d, i) => (
          <path key={`f${String(i)}`} d={d} className="edge" markerEnd={`url(#${id})`} />
        ))}
        {back.map((d, i) => (
          <path key={`b${String(i)}`} d={d} className="edge edge-back" markerEnd={`url(#${id})`} />
        ))}
        {[...nodes.values()].map((n) => {
          const cls = ["node", n.s.terminal ? "terminal" : "", n.s.name === current ? `current current-${status}` : ""].join(" ");
          return (
            <g key={n.s.name} className={cls} transform={`translate(${String(n.x)},${String(n.y)})`}>
              <title>{n.s.description ? `${n.s.title}: ${n.s.description}` : n.s.title}</title>
              <rect width={n.w} height={H} rx={8} />
              <text x={10} y={20} className="node-title">
                {n.s.title}
              </text>
              <text x={10} y={37} className="node-name">
                {n.s.name}
                {n.s.manual ? " · manual" : ""}
              </text>
            </g>
          );
        })}
      </svg>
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
