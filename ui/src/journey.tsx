import { useEffect, useRef, useState } from "react";
import { progressText, type RoutineDetail, type Workflow } from "./api.ts";
import { type Highlight, moveKey, StateMap } from "./statemap.tsx";
import { duration } from "./names.ts";
import { useInspect } from "./inspect.tsx";
import { StatePanel } from "./statepanel.tsx";
import { ago, Card } from "./ui.tsx";

type Entry = RoutineDetail["history"][number];

interface Step {
  e: Entry;
  /** Number of this move among the routine's moves, from 1. */
  n: number | null;
  /** How long the routine had been in the state this entry leaves. */
  stayed: number | null;
}

/** History oldest first, each move numbered and with the time spent in the state it left. */
function steps(history: Entry[]): Step[] {
  let n = 0;
  let enteredAt: number | null = null;
  return [...history].reverse().map((e) => {
    const moves = e.kind === "transition" || e.kind === "start";
    const stayed = e.kind === "transition" && enteredAt !== null ? e.at - enteredAt : null;
    if (moves) enteredAt = e.at;
    return { e, n: e.kind === "transition" ? ++n : null, stayed };
  });
}

function touches(e: Entry, h: Highlight): boolean {
  if (!h) return false;
  if (h.kind === "state") return e.from === h.name || e.to === h.name;
  return e.from === h.from && e.to === h.to;
}

const KIND: Record<string, string> = {
  error: "text-bad",
  retry: "text-warn",
  cancel: "text-bad",
  start: "text-ok",
};

/** Five columns; on a phone: number, move, when, with the reason (and stay) on a second line. */
const COLS = "grid grid-cols-[1.5rem_minmax(0,1fr)_auto] sm:grid-cols-[2.25rem_minmax(0,1.1fr)_minmax(0,1fr)_4.5rem_4.5rem] items-baseline gap-x-3";

function Row({ step, title, hl, onHover }: { step: Step; title: (s: string | null) => string; hl: Highlight; onHover: (h: Highlight) => void }) {
  const { e, n, stayed } = step;
  const inspect = useInspect();
  const isMove = e.kind === "transition";
  const on = touches(e, hl);
  const dim = hl !== null && !on;
  const when = (
    <span className="text-right text-xs text-muted tabular-nums" title={new Date(e.at).toLocaleString()}>
      {ago(e.at)}
    </span>
  );
  if (isMove || e.kind === "start") {
    return (
      <li
        className={`${COLS} ${isMove && inspect ? "cursor-pointer" : "cursor-default"} rounded-md px-2 py-1.5 transition-[background-color,opacity] ${
          on ? "bg-[color-mix(in_oklab,var(--hl)_18%,transparent)]" : "hover:bg-chip"
        } ${dim ? "opacity-40" : ""}`}
        onMouseEnter={() => onHover(isMove ? { kind: "move", from: e.from ?? "", to: e.to ?? "" } : { kind: "state", name: e.to ?? "" })}
        onMouseLeave={() => onHover(null)}
        {...(isMove && inspect && e.from && e.to ? { onClick: () => inspect.open({ kind: "move", from: e.from ?? "", to: e.to ?? "", visit: n ?? undefined }), title: "what this move handed on" } : {})}
      >
        <span className="text-right font-mono text-xs text-muted">{n === null ? "" : String(n)}</span>
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
          {isMove ? (
            <>
              <span className="text-muted">{title(e.from)}</span>
              <span className="text-muted">→</span>
              <span className="font-medium">{title(e.to)}</span>
            </>
          ) : (
            <>
              <span className="font-medium text-ok">started</span>
              <span className="text-muted">in</span>
              <span className="font-medium">{title(e.to)}</span>
            </>
          )}
        </span>
        <span className="col-start-2 col-end-4 row-start-2 min-w-0 truncate text-xs text-muted sm:col-auto sm:row-auto" title={`${e.message} — by ${e.by}`}>
          {e.message && e.message !== "started" ? e.message : ""}
          <span className="opacity-70">{e.message && e.message !== "started" ? " · " : ""}by {e.by}</span>
          {stayed !== null && <span className="sm:hidden"> · stayed {duration(stayed)}</span>}
        </span>
        <span className="hidden text-right font-mono text-xs tabular-nums sm:block" title={stayed === null ? undefined : `time spent in ${title(e.from)}`}>
          {stayed === null ? "" : duration(stayed)}
        </span>
        {when}
      </li>
    );
  }
  return (
    <li className={`${COLS} px-2 py-1 text-xs ${dim ? "opacity-40" : ""}`}>
      <span />
      <span className="min-w-0 sm:col-span-3">
        <span className={`mr-2 rounded bg-chip px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide ${KIND[e.kind] ?? "text-muted"}`}>{e.kind}</span>
        <span className={e.kind === "error" ? "text-bad" : "text-muted"}>{e.message}</span>
      </span>
      {when}
    </li>
  );
}

/** The state machine with this routine's path through it, beside the history that made the path. */
export function Journey({ wf, routine, history }: { wf: Workflow | null; routine: RoutineDetail["routine"]; history: Entry[] }) {
  const [hl, setHl] = useState<Highlight>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const inspect = useInspect();
  const list = useRef<HTMLOListElement>(null);
  const all = steps(history);
  const traversed = new Map<string, number>();
  for (const { e } of all) if (e.kind === "transition" && e.from && e.to) traversed.set(moveKey(e.from, e.to), (traversed.get(moveKey(e.from, e.to)) ?? 0) + 1);
  const titles = new Map(wf?.states.map((s) => [s.name, s.title]));
  const title = (s: string | null) => (s === null ? "—" : (titles.get(s) ?? s));
  const lastEntered = [...all].reverse().find(({ e }) => e.kind === "transition" || e.kind === "start")?.e.at ?? null;
  const open = routine.status === "active" || routine.status === "failed";
  const moves = all.filter((s) => s.n !== null).length;

  // Start at the latest entry; the list reads oldest first.
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history.length]);

  return (
    <Card
      title="State machine"
      right={
        <span className="text-xs text-muted">
          {moves} move{moves === 1 ? "" : "s"}
          <span className="hidden sm:inline"> · hover a step or a state; click a state for what happened inside, a move or an arrow for what it handed on</span>
        </span>
      }
    >
      <div className="flex flex-col">
        {wf && (
          <div className="min-w-0">
            <StateMap
              wf={wf}
              current={routine.state}
              status={routine.status}
              progress={progressText(routine.progress)}
              traversed={traversed}
              highlight={hl}
              onHoverState={(name) => setHl(name ? { kind: "state", name } : null)}
              onSelectState={setSelected}
              {...(inspect ? { onSelectMove: (from: string, to: string) => inspect.open({ kind: "move", from, to }) } : {})}
              selected={selected}
              legend
            />
          </div>
        )}
        {selected && <StatePanel routineId={routine.id} state={selected} wf={wf} onClose={() => setSelected(null)} />}
        <div className="flex min-w-0 flex-col border-t border-line">
          <div className={`${COLS} hidden border-b border-line px-4 py-1.5 sm:grid text-[11px] font-medium uppercase tracking-wide text-muted`}>
            <span className="text-right">#</span>
            <span>move</span>
            <span>reason</span>
            <span className="text-right">stayed</span>
            <span className="text-right">when</span>
          </div>
          <ol ref={list} className="m-0 flex max-h-[22rem] list-none flex-col overflow-y-auto p-2">
            {all.length === 0 && <li className="p-2 text-muted">No history.</li>}
            {all.map((s) => (
              <Row key={s.e.id} step={s} title={title} hl={hl} onHover={setHl} />
            ))}
          </ol>
          {open && lastEntered !== null && (
            <div
              className="flex items-baseline gap-2 border-t border-line px-4 py-2 text-xs"
              onMouseEnter={() => setHl({ kind: "state", name: routine.state })}
              onMouseLeave={() => setHl(null)}
            >
              <span className={`size-2 self-center rounded-full ${routine.status === "failed" ? "bg-bad" : "bg-accent"}`} />
              <span>
                now in <strong>{title(routine.state)}</strong>
              </span>
              <span className="text-muted">for {duration(Date.now() - lastEntered)}</span>
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
