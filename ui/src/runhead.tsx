// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useRef, type ReactNode } from "react";
import { progressText, type Attention, type RoutineDetail, type Session, type Visit } from "./api.ts";
import { AskLink } from "./asklink.tsx";
import { Glyph, Icon, IdInfo, StackBar, WaitChips, type IconName } from "./glyph.tsx";
import { useInspect } from "./inspect.tsx";
import { duration } from "./names.ts";
import { to } from "./route.ts";
import { SpaceTag } from "./space.tsx";
import { foldPath, heldBy, startedChildren, type Stop } from "./story.ts";
import { Waiting } from "./storyview.tsx";
import { Came, Child, type StoryCtx } from "./visitcard.tsx";
import { routineTone, shortLink, type Tone } from "./vocab.ts";
import { waitLabel } from "./waits.ts";

/**
 * The top of a routine's page, the same on every tab: what it is (title,
 * tags, ids behind ⓘ), where it is now (a status block), how it went in four
 * numbers with bars, and the path it took with its loops folded.
 */

const end = (d: RoutineDetail) => (d.routine.status === "done" || d.routine.status === "cancelled" ? d.routine.updatedAt : Date.now());

/* -------------------------------------------------------------- header */

export function RunHeader({ d }: { d: RoutineDetail }) {
  const r = d.routine;
  const url = r.key && /^https?:\/\//.test(r.key) ? r.key : null;
  return (
    <div className="page-head">
      <a href={to("/routines")} className="muted small">
        ← routines
      </a>
      <div className="run-title">
        <h1>{r.title}</h1>
        <IdInfo
          rows={[
            ["routine", r.id],
            ["key", r.key],
            ["workflow", r.workflow],
            ["state", `${r.state} (visit ${String(r.visit)})`],
            ["parent", d.parent?.id],
          ]}
        />
      </div>
      <div className="run-tags">
        <SpaceTag space={r.space} always />
        <a className="tag" href={to(`/workflows/${encodeURIComponent(r.workflow)}`)}>
          <Icon name="layers" size={12} />
          {r.workflow}
        </a>
        {url ? (
          <a className="tag" href={url} target="_blank" rel="noreferrer">
            <Icon name="link" size={12} />
            {shortLink(url)}
          </a>
        ) : (
          r.key && <span className="tag mono">{r.key}</span>
        )}
        {d.parent && (
          <a className="tag" href={to(`/routines/${d.parent.id}`)} title="the routine that started this one">
            <Icon name="up" size={12} />
            {d.parent.title}
          </a>
        )}
        <span className="flex-1" />
        {r.workflow === "ask" || r.workflow === "chat" ? (
          <a className="button" href={to(`/${r.workflow}/${r.id}`)}>
            open the conversation
          </a>
        ) : (
          <AskLink context={{ routineId: r.id, workflow: r.workflow, state: r.state, visit: r.visit }} label="ask why" />
        )}
      </div>
    </div>
  );
}

/* --------------------------------------------------------- status block */

const LEAD: Record<Tone, string> = { you: "Waiting on you", run: "Working", idle: "Waiting", ok: "Finished", bad: "Failed", off: "Cancelled" };

/** The one thing to do about it now, when it waits on you. */
function action(open: Attention[], show: () => void): ReactNode {
  const a = open[0];
  if (!a) return null;
  if (a.kind === "review")
    return (
      <a className="button primary" href={to(`/review/${a.id}`)}>
        Review
      </a>
    );
  const label = a.kind === "input" ? "Answer" : a.kind === "failure" ? "Fix it" : "Decide";
  return (
    <button type="button" className="primary" onClick={show}>
      {label}
      {open.length > 1 ? ` (${String(open.length)})` : ""}
    </button>
  );
}

/**
 * Where the routine is: a glyph for whose turn it is, the state and how long
 * it has been there, how it came there, what it waits on (grouped), and the
 * one action when that is you. `show` brings the open questions into view.
 */
export function StatusBlock({ d, v, c, show }: { d: RoutineDetail; v: Visit | undefined; c: StoryCtx; show: () => void }) {
  const r = d.routine;
  const tone = routineTone(r);
  const open = d.attention.filter((a) => a.status === "open");
  const pending = v?.waits.filter((w) => w.status === "pending" && !w.key.startsWith("__on/")) ?? [];
  // Spelled out: what a chip cannot say (a child routine, an agent's transcript, a pause).
  const spelled = pending.filter((w) => w.kind === "routine" || w.kind === "session" || w.kind === "hold");
  const since = v ? (v.leftAt ?? v.endedAt ?? Date.now()) - v.enteredAt : null;
  const kids = v ? startedChildren(v) : [];
  return (
    <div className={`status-block status-${tone}`}>
      <span className="status-icon">
        <Glyph tone={tone} />
      </span>
      <div className="status-main">
        <div className="status-lead">{LEAD[tone]}</div>
        <div className="status-state">
          {r.stateTitle}
          {since !== null && (tone === "you" || tone === "run" || tone === "idle") && <span className="muted"> · {duration(since)}</span>}
          {progressText(r.progress) && <span className="progress-tag ml-2">{progressText(r.progress)}</span>}
        </div>
        {v && (
          <div className="status-came">
            <Came v={v} c={c} />
          </div>
        )}
        {r.status === "active" && r.waiting.length > 0 && <WaitChips waits={r.waiting.map((w) => ({ kind: w.kind, label: waitLabel(w), since: w.since }))} />}
        {spelled.length > 0 && (
          <ul className="story-list text-sm">
            {spelled.map((w) => (
              <Waiting key={w.id} w={w} d={d} attention={undefined} />
            ))}
          </ul>
        )}
        {kids.length > 0 && v && (
          <ul className="story-list text-sm">
            {kids.map((id) => (
              <Child key={id} id={id} c={c} v={v} />
            ))}
          </ul>
        )}
        {r.error && <pre className="error text-xs">{r.error}</pre>}
      </div>
      <span className="status-action">{action(open, show)}</span>
    </div>
  );
}

/* --------------------------------------------------------------- stats */

/** The spans of time it waited on you (questions, reviews, decisions) and on its agents. */
export function spans(d: RoutineDetail, list: Visit[]): { you: [number, number][]; agents: [number, number][] } {
  const now = Date.now();
  const you: [number, number][] = [];
  for (const v of list) {
    for (const a of v.attention) {
      if (a.kind === "failure") continue;
      const w = v.waits.find((x) => x.id === a.waitId);
      you.push([a.createdAt, w?.resolvedAt ?? (a.status === "open" ? now : a.createdAt)]);
    }
  }
  const agents = d.sessions.map((s): [number, number] => [s.startedAt, sessionEnd(s, now)]);
  return { you, agents };
}

function sessionEnd(s: Session, now: number): number {
  return s.status === "ended" || s.status === "unknown" ? s.updatedAt : now;
}

const PROFILE_COLORS = ["var(--run)", "var(--color-violet-500)", "var(--color-teal-500)", "var(--color-pink-500)"];

function Stat({ icon, label, value, children }: { icon: IconName; label: string; value: ReactNode; children: ReactNode }) {
  return (
    <div className="stat">
      <span className="stat-k">
        <Icon name={icon} size={12} />
        {label}
      </span>
      <span className="stat-v">{value}</span>
      {children}
    </div>
  );
}

/** How it went, in four numbers with a bar each: time and who held it, visits and repeats, agent sessions by harness, questions to you. */
export function Stats({ d, list }: { d: RoutineDetail; list: Visit[] }) {
  const r = d.routine;
  const to_ = end(d);
  const { you, agents } = spans(d, list);
  const held = heldBy(you, agents, r.createdAt, to_);
  const states = new Set(list.map((v) => v.state)).size;
  const repeats = list.length - states;
  const profiles = [...new Set(d.sessions.map((s) => s.profile || "?"))];
  const cost = d.sessions.reduce((n, s) => n + (s.usage?.costUsd ?? 0), 0);
  const asks = list.flatMap((v) => v.attention.filter((a) => a.kind !== "failure"));
  const openAsks = asks.filter((a) => a.status === "open").length;
  const errors = list.reduce((n, v) => n + v.history.filter((h) => h.kind === "error").length, 0);
  return (
    <div className="stats">
      <Stat icon="clock" label={r.status === "active" || r.status === "failed" ? "Running for" : "Took"} value={duration(to_ - r.createdAt)}>
        <StackBar
          parts={[
            { n: held.you, color: "var(--you)", label: `on you ${duration(held.you)}` },
            { n: held.agents, color: "var(--run)", label: `agents ${duration(held.agents)}` },
            { n: held.other, color: "var(--idle)", label: `other ${duration(held.other)}` },
          ]}
          title={`on you ${duration(held.you)} · agents ${duration(held.agents)} · other (CI, events, code) ${duration(held.other)}`}
        />
      </Stat>
      <Stat
        icon="repeat"
        label="Visits"
        value={
          <>
            {list.length} <small>· {states} states</small>
          </>
        }
      >
        <StackBar
          parts={[
            { n: states, color: "var(--ok)", label: "first visits" },
            { n: repeats, color: "color-mix(in oklab, var(--ok) 35%, transparent)", label: "repeats" },
          ]}
          title={`${String(states)} first visits, ${String(repeats)} repeats`}
        />
      </Stat>
      <Stat
        icon="bot"
        label="Agent sessions"
        value={
          <>
            {d.sessions.length}
            {cost > 0 && <small> · ${cost.toFixed(2)}</small>}
          </>
        }
      >
        <StackBar
          parts={profiles.map((p, i) => ({ n: d.sessions.filter((s) => (s.profile || "?") === p).length, color: PROFILE_COLORS[i % PROFILE_COLORS.length] ?? "var(--run)", label: p }))}
          title={profiles.map((p) => `${p} ${String(d.sessions.filter((s) => (s.profile || "?") === p).length)}`).join(" · ") || "no agent sessions"}
        />
      </Stat>
      <Stat
        icon="user"
        label="Asked you"
        value={
          <>
            {asks.length}
            {openAsks > 0 && <small className="text-warn"> · {openAsks} open</small>}
            {errors > 0 && <small className="error"> · {errors} errors</small>}
          </>
        }
      >
        <StackBar
          parts={[
            { n: openAsks, color: "var(--you)", label: "open" },
            { n: asks.length - openAsks, color: "var(--idle)", label: "answered" },
          ]}
          title={`${String(openAsks)} open, ${String(asks.length - openAsks)} answered`}
        />
      </Stat>
    </div>
  );
}

/* --------------------------------------------------------------- track */

function Station({ s, title, jump, cls }: { s: Stop; title: string; jump: (visit: number) => void; cls: string }) {
  return (
    <li className={`station ${cls}`}>
      <button type="button" onClick={() => jump(s.visit)} title={`visit #${String(s.visit)}`}>
        <span className="station-dot" />
        <span className="station-name">{title}</span>
      </button>
    </li>
  );
}

/** The path as a line of stations; a loop is one bracket with its round count. A station opens its visit in the timeline. */
export function Track({ stops, title, jump, tone }: { stops: Stop[]; title: (s: string) => string; jump: (visit: number) => void; tone: Tone }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [stops.length]);
  const parts = foldPath(stops);
  const cls = (s: Stop) => (s.current ? `station-now station-${tone}` : "");
  return (
    <div className="track" ref={box}>
      <ol aria-label="the states it went through">
        {parts.map((p, i) =>
          p.kind === "stop" ? (
            <Station key={p.stop.visit} s={p.stop} title={title(p.stop.state)} jump={jump} cls={cls(p.stop)} />
          ) : (
            <li key={`loop-${String(i)}`} className="track-loop">
              <ol>
                {p.stops.map((st) => (
                  <Station key={st.state} s={st} title={title(st.state)} jump={jump} cls={cls(st)} />
                ))}
              </ol>
              <span className="track-loop-label">
                <Icon name="repeat" size={11} /> {p.rounds} rounds
              </span>
            </li>
          ),
        )}
      </ol>
    </div>
  );
}

/* -------------------------------------------------- where the time went */

/** Who held it (a bar split three ways), and each agent session as a bar on the routine's time axis; a click opens its transcript. */
export function TimeSpent({ d, list }: { d: RoutineDetail; list: Visit[] }) {
  const inspect = useInspect();
  const r = d.routine;
  const now = Date.now();
  const from = r.createdAt;
  const until = end(d);
  const span = Math.max(1, until - from);
  const { you, agents } = spans(d, list);
  const held = heldBy(you, agents, from, until);
  const sessions = [...d.sessions].sort((a, b) => a.startedAt - b.startedAt);
  // The sessions on their own axis, from the first start to the last end: on the routine's, minutes of work vanish next to days of waiting.
  const g0 = Math.min(...sessions.map((s) => s.startedAt));
  const g1 = Math.max(...sessions.map((s) => sessionEnd(s, now)));
  const gspan = Math.max(1, g1 - g0);
  const pct = (t: number) => `${(((t - g0) / gspan) * 100).toFixed(2)}%`;
  const width = (a: number, b: number) => `max(3px, ${(((b - a) / gspan) * 100).toFixed(2)}%)`;
  const stamp = (t: number) => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return (
    <section className="card">
      <header>
        <h2>Where the time went</h2>
        <span className="muted small">{duration(span)}</span>
      </header>
      <div className="time-spent">
        <div className="held">
          {[
            ["you", held.you, "on you"],
            ["run", held.agents, "agents"],
            ["idle", held.other, "other"],
          ].map(([k, ms, label]) =>
            (ms as number) > 0 ? (
              <i key={k as string} className={`held-${k as string}`} style={{ flex: ms as number }} title={`${label as string} ${duration(ms as number)}`}>
                {(ms as number) / span > 0.12 ? `${label as string} ${duration(ms as number)}` : ""}
              </i>
            ) : null,
          )}
        </div>
        <div className="legend">
          <span>
            <i style={{ background: "var(--you)" }} />
            on you {duration(held.you)}: questions, reviews and decisions open
          </span>
          <span>
            <i style={{ background: "var(--run)" }} />
            agents {duration(held.agents)}
          </span>
          <span>
            <i style={{ background: "var(--idle)" }} />
            other {duration(held.other)}: CI, events, timers, code
          </span>
        </div>
        {sessions.length > 0 && (
          <div className="gantt">
            {sessions.map((s) => {
              const stop = sessionEnd(s, now);
              const bad = s.exitCode !== null && s.exitCode !== 0;
              const role = [s.tags["role"] ?? s.description, s.tags["round"] ? `r${s.tags["round"]}` : ""].filter(Boolean).join(" ");
              const tip = [s.description, `${s.profile}${s.model ? ` · ${s.model}` : ""}`, `${duration(stop - s.startedAt)}${s.status === "ended" ? "" : " so far"}`, s.usage && `ctx ${String(s.usage.context)} · out ${String(s.usage.output)}`, s.usage?.costUsd != null && `$${s.usage.costUsd.toFixed(2)}`, bad && `exit ${String(s.exitCode)}`]
                .filter(Boolean)
                .join("\n");
              return (
                <button key={s.id} type="button" className="gantt-row" title={tip} onClick={() => inspect?.open({ kind: "session", id: s.id, tab: "transcript" })}>
                  <span className="gantt-label">
                    <Icon name="bot" size={12} />
                    {role}
                    <span className="muted">{s.model ?? s.profile}</span>
                  </span>
                  <span className="gantt-lane">
                    <i className={s.status === "ended" ? (bad ? "gantt-bad" : "gantt-done") : "gantt-live"} style={{ left: pct(s.startedAt), width: width(s.startedAt, stop) }} />
                  </span>
                </button>
              );
            })}
            <span />
            <span className="gantt-axis">
              <span>{stamp(g0)}</span>
              <span>{duration(gspan)} of agent work, start to end</span>
              <span>{stamp(g1)}</span>
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
