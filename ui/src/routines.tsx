// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState } from "react";
import type { Routine } from "./api.ts";
import { Age, Glyph, Icon, WaitChips } from "./glyph.tsx";
import { spaceParam, to } from "./route.ts";
import { byDay, entryTime, foldRuns, matches, type Entry } from "./runs.ts";
import { SpaceTag } from "./space.tsx";
import { useLive } from "./ui.tsx";
import { routineTone, shortLink, type Tone } from "./vocab.ts";
import { waitLabel } from "./waits.ts";

/**
 * Routines: one list with three filters (needs you, active, finished) and a
 * search. A row reads glyph, title, workflow with a dot per visit, what it
 * waits on (grouped), age. Children fold under their parent; finished
 * routines come by day.
 */

type Filter = "you" | "active" | "finished";

const plural = (n: number, one: string) => `${String(n)} ${one}${n === 1 ? "" : "s"}`;

const TONE_COLOR: Record<Tone, string> = { you: "var(--you)", run: "var(--run)", idle: "var(--idle)", ok: "var(--ok)", bad: "var(--bad)", off: "var(--line)" };

/** A dot per visit (up to 10), the last in the routine's tone: how far it has come, at a glance. */
function Pips({ r }: { r: Routine }) {
  const n = Math.min(r.visit, 10);
  return (
    <span className="pips" title={`visit ${String(r.visit)}, in ${r.stateTitle}`}>
      {Array.from({ length: n }, (_, i) => (
        <i key={i} className={i === n - 1 ? "pip-now" : ""} style={i === n - 1 ? { background: TONE_COLOR[routineTone(r)] } : undefined} />
      ))}
      {r.visit > 10 && <span className="pips-more">+{r.visit - 10}</span>}
    </span>
  );
}

/** Children as squares in their tones; a click on one opens it. */
function Squares({ runs }: { runs: Routine[] }) {
  return (
    <span className="squares">
      {runs.map((k) => (
        <a key={k.id} href={to(`/routines/${k.id}`)} title={`${k.title} · ${k.stateTitle}`} style={{ ["--g" as string]: TONE_COLOR[routineTone(k)] }} onClick={(e) => e.stopPropagation()} />
      ))}
    </span>
  );
}

function RunRow({ r, kids = [], nested = false }: { r: Routine; kids?: Routine[]; nested?: boolean }) {
  const [open, setOpen] = useState(false);
  const waits = r.waiting.map((w) => ({ kind: w.kind, label: waitLabel(w), since: w.since }));
  const key = r.key ? (/^https?:\/\//.test(r.key) ? shortLink(r.key) : r.key) : null;
  return (
    <>
      <div className={`run-row ${nested ? "run-nested" : ""}`}>
        <Glyph tone={routineTone(r)} />
        <div className="row-main">
          <a className="row-title" href={to(`/routines/${r.id}`)} title={r.id}>
            {r.title}
          </a>
          <div className="row-meta">
            {!nested && <SpaceTag space={r.space} />}
            {key && <span className="mono">{key}</span>}
            {r.status === "active" && r.waiting.length === 0 && <span>{r.error ? `retrying (attempt ${String(r.attempts + 1)})` : "working"}</span>}
            {r.error && <span className="error">{r.error.split("\n")[0]}</span>}
            {kids.length > 0 && (
              <button type="button" className="linkish kids-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
                <Squares runs={kids} /> {kids.length} started <Icon name={open ? "up" : "down"} size={12} />
              </button>
            )}
          </div>
        </div>
        <span className="run-wf">
          <span className="run-wf-name">{r.workflow}</span>
          <span className="run-wf-state">
            <Pips r={r} /> {r.stateTitle}
          </span>
        </span>
        <span className="run-waits">{r.status === "active" && <WaitChips waits={waits} />}</span>
        <Age at={r.updatedAt} />
      </div>
      {open && kids.map((c) => <RunRow key={c.id} r={c} nested />)}
    </>
  );
}

/** Children of a routine that is not in this list: one row, open for the rows. */
function GroupRow({ title, runs }: { title: string; runs: Routine[] }) {
  const [open, setOpen] = useState(false);
  const tones = new Map<Tone, number>();
  for (const r of runs) tones.set(routineTone(r), (tones.get(routineTone(r)) ?? 0) + 1);
  const worst = (["bad", "you", "run", "idle", "off", "ok"] as Tone[]).find((t) => tones.has(t)) ?? "ok";
  const workflows = [...new Set(runs.map((r) => r.workflow))].join(", ");
  const words: Record<Tone, string> = { you: "on you", run: "working", idle: "waiting", ok: "done", bad: "failed", off: "cancelled" };
  return (
    <>
      <div className="run-row run-group">
        <Glyph tone={worst} />
        <div className="row-main">
          <button type="button" className="row-title linkish" aria-expanded={open} onClick={() => setOpen(!open)}>
            {title} · {runs.length} {workflows.endsWith("lane") ? "lanes" : "routines"} <Icon name={open ? "up" : "down"} size={12} />
          </button>
          <div className="row-meta">
            <SpaceTag space={runs[0]?.space} />
            <Squares runs={runs} />
            <span>{[...tones].map(([t, n]) => `${String(n)} ${words[t]}`).join(" · ")}</span>
          </div>
        </div>
        <span className="run-wf">
          <span className="run-wf-name">{workflows}</span>
        </span>
        <span className="run-waits" />
        <Age at={Math.max(...runs.map((r) => r.updatedAt))} />
      </div>
      {open && runs.map((c) => <RunRow key={c.id} r={c} nested />)}
    </>
  );
}

function Rows({ entries }: { entries: Entry<Routine>[] }) {
  return (
    <>
      {entries.map((e) => (e.kind === "run" ? <RunRow key={e.run.id} r={e.run} kids={e.children} /> : <GroupRow key={`g-${e.parentId}`} title={e.title} runs={e.runs} />))}
    </>
  );
}

export function RoutinesPage() {
  const [filter, setFilter] = useState<Filter>(() => (new URLSearchParams(location.hash.split("?")[1] ?? "").get("show") === "finished" ? "finished" : "active"));
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(100);
  const active = useLive<Routine[]>(`/api/routines?status=active,failed${spaceParam("&")}`);
  const done = useLive<Routine[]>(`/api/routines?status=done,cancelled&limit=${String(limit)}${spaceParam("&")}`);
  const now = Date.now();
  const all = [...(active.data ?? []), ...(done.data ?? [])];
  const known = new Map(all.map((r) => [r.id, r.title]));
  const act = (active.data ?? []).filter((r) => matches(r, q));
  const yours = act.filter((r) => routineTone(r) === "you");
  const fin = (done.data ?? []).filter((r) => matches(r, q));
  const error = active.error ?? done.error;
  const pick = (f: Filter) => {
    setFilter(f);
    const [base = ""] = location.hash.split("?");
    history.replaceState(null, "", f === "finished" ? `${base}?show=finished` : base || "#");
  };
  return (
    <>
      <div className="list-bar">
        <div className="seg" role="tablist" aria-label="show">
          {(
            [
              ["you", "Needs you", yours.length],
              ["active", "Active", act.length],
              ["finished", "Finished", fin.length],
            ] as const
          ).map(([f, label, n]) => (
            <button key={f} type="button" role="tab" aria-selected={filter === f} className={filter === f ? "on" : ""} onClick={() => pick(f)}>
              {label} <span className="seg-n">{f === "finished" && (done.data?.length ?? 0) >= limit ? `${String(n)}+` : n}</span>
            </button>
          ))}
        </div>
        <label className="search">
          <Icon name="search" size={14} />
          <input type="search" value={q} placeholder="Filter by title, workflow, PR, id…" onChange={(e) => setQ(e.target.value)} aria-label="filter routines" />
        </label>
      </div>
      {error && <p className="error">{error}</p>}
      {!active.data || !done.data ? (
        <p className="muted">Loading…</p>
      ) : filter === "finished" ? (
        <>
          {byDay(foldRuns(fin, known).sort((a, b) => entryTime(b) - entryTime(a)), now).map((d) => (
            <section key={d.day} className="card run-list">
              <header>
                <h2>{d.day}</h2>
                <span className="muted small">{plural(d.entries.reduce((n, e) => n + (e.kind === "run" ? 1 + e.children.length : e.runs.length), 0), "routine")}</span>
              </header>
              <Rows entries={d.entries} />
            </section>
          ))}
          {fin.length === 0 && <p className="muted pad">Nothing finished{q ? " matches" : ""}.</p>}
          {(done.data.length >= limit) && (
            <button type="button" className="self-center" onClick={() => setLimit(limit + 100)}>
              Load 100 more
            </button>
          )}
        </>
      ) : (
        <section className="card run-list">
          <header>
            <h2>{filter === "you" ? "Waiting on you" : "Active"}</h2>
            <span className="muted small">{plural(filter === "you" ? yours.length : act.length, "routine")}</span>
          </header>
          {(filter === "you" ? yours : act).length === 0 ? <p className="muted pad">Nothing here{q ? " matches" : ""}.</p> : <Rows entries={foldRuns(filter === "you" ? yours : act, known)} />}
        </section>
      )}
    </>
  );
}
