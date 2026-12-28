// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useRef, useState } from "react";
import { api, progressText, type Json, type RoutineDetail, type Workflow } from "./api.ts";
import { type Highlight, moveKey, StateMap } from "./statemap.tsx";
import { duration } from "./names.ts";
import { useInspect } from "./inspect.tsx";
import { StatePanel } from "./statepanel.tsx";
import { ago, Card, Menu, useAction } from "./ui.tsx";
import { waitLabel } from "./waits.ts";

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
  const [act, actError, busy] = useAction();
  const post = (path: string, body: object = {}) => act(() => api(`/api/routines/${routine.id}/${path}`, body));
  const held = routine.waiting.find((w) => w.kind === "hold");
  const proposed = held ? { from: str(held.spec, "from") || routine.state, to: str(held.spec, "to") } : null;
  const canMove = new Set(open ? (wf?.states.find((x) => x.name === routine.state)?.next ?? []) : []);
  const breakpoints = new Set(routine.control.breakpoints);
  const setBreakpoint = (name: string, on: boolean) => post("control", { breakpoints: on ? [...breakpoints, name] : [...breakpoints].filter((b) => b !== name) });
  const moveTo = (name: string) => {
    if (proposed?.to === name) {
      post("continue");
      return;
    }
    const declared = canMove.has(name);
    const why = open ? `${title(routine.state)} does not declare a move to ${title(name)}.` : `The routine is ${routine.status}; moving it reopens it.`;
    if (!declared && !window.confirm(`${why} Force the move?`)) return;
    post("transition", { to: name, force: !declared });
  };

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
      <div className="journey-bar">
        <label className="toggle" title="stop before every move the workflow makes, so you can continue it or move it elsewhere">
          <input type="checkbox" checked={routine.control.step} disabled={busy} onChange={(e) => post("control", { step: e.target.checked })} /> step mode
        </label>
        {breakpoints.size > 0 && (
          <span className="text-xs text-muted">
            <span className="text-bad">●</span> {breakpoints.size} breakpoint{breakpoints.size === 1 ? "" : "s"}{" "}
            <button className="linkish" disabled={busy} onClick={() => post("control", { breakpoints: [] })}>
              clear
            </button>
          </span>
        )}
        {routine.waiting.length > 0 && !held && <span className="truncate text-xs text-muted">waiting on {routine.waiting.map(waitLabel).join(", ")}</span>}
        <span className="flex-1" />
        {routine.status === "failed" && (
          <button className="primary" disabled={busy} onClick={() => post("retry")}>
            retry {title(routine.state)}
          </button>
        )}
        <span className="text-xs text-muted" title="higher goes first when routines queue for pool slots">
          priority {routine.priority}
        </span>
        <Menu
          title="more"
          items={[
            open && {
              label: `run ${title(routine.state)} again from scratch`,
              title: "enter the state anew: a new visit, nothing reused, its agents start afresh; sessions of this visit still running are stopped",
              disabled: busy,
              onSelect: () => post("rerun"),
            },
            open && { label: "raise priority", disabled: busy, onSelect: () => post("priority", { priority: routine.priority + 1 }) },
            open && { label: "lower priority", disabled: busy, onSelect: () => post("priority", { priority: routine.priority - 1 }) },
            open && {
              label: <span className="text-bad">cancel the routine</span>,
              disabled: busy,
              onSelect: () => {
                if (window.confirm("Cancel this routine? Its waits, pool slots and running agent sessions stop.")) post("cancel");
              },
            },
          ]}
        />
      </div>
      {held && proposed && (
        <div className="hold-banner">
          <span>
            ⏸ Paused before moving <strong>{title(proposed.from)}</strong> → <strong>{title(proposed.to)}</strong>
            {str(held.spec, "reason") && <span className="text-muted"> · {str(held.spec, "reason")}</span>}
          </span>
          <button className="primary" disabled={busy} onClick={() => post("continue")}>
            continue to {title(proposed.to)}
          </button>
          <span className="text-xs text-muted">or click another state and move it there</span>
        </div>
      )}
      {actError && <p className="error px-4">{actError}</p>}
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
              breakpoints={breakpoints}
              canMove={canMove}
              proposed={proposed}
              legend
            />
          </div>
        )}
        {selected && (
          <StatePanel
            routineId={routine.id}
            state={selected}
            wf={wf}
            onClose={() => setSelected(null)}
            actions={
              <>
                {selected === routine.state && open ? (
                  <span className="text-xs text-muted">{proposed ? "the routine is held here" : "the routine is here"}</span>
                ) : wf?.states.some((x) => x.name === selected) ? (
                  <button
                    className={proposed?.to === selected || canMove.has(selected) ? "primary" : ""}
                    disabled={busy}
                    title={canMove.has(selected) ? `a move ${title(routine.state)} declares` : "not a move the workflow declares: forced"}
                    onClick={() => moveTo(selected)}
                  >
                    {proposed?.to === selected ? "continue here" : canMove.has(selected) ? "move here" : "force move here"}
                  </button>
                ) : null}
                <button
                  className="ghost"
                  disabled={busy}
                  title="stop the routine before it moves into this state"
                  onClick={() => setBreakpoint(selected, !breakpoints.has(selected))}
                >
                  {breakpoints.has(selected) ? (
                    <>
                      <span className="text-bad">●</span> remove breakpoint
                    </>
                  ) : (
                    "○ breakpoint"
                  )}
                </button>
              </>
            }
          />
        )}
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

const str = (v: Json, key: string): string => {
  const x = v && typeof v === "object" && !Array.isArray(v) ? v[key] : undefined;
  return typeof x === "string" ? x : "";
};
