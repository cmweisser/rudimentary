// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useState } from "react";
import type { Attention, JobsView, Overview, Pool, SpacesView } from "./api.ts";
import { AttentionRow, SessionRow } from "./attention.tsx";
import { Icon, Ring, Spark, StackBar, Tile } from "./glyph.tsx";
import { PoolsTable } from "./pools.tsx";
import { currentSpace, spaceParam, to } from "./route.ts";
import { RoutineTable } from "./routinetable.tsx";
import { SpaceCards, SpaceTag } from "./space.tsx";
import { ago, Card, useLive } from "./ui.tsx";
import { askKind, hourBins, routineTone, shortAge, type AskKind } from "./vocab.ts";

/**
 * Now: how things stand in four tiles, then everything that needs you, one
 * row each, then the spaces (or, in a space, what runs there), and what is
 * broken or full when something is.
 */

/** The time, again every `ms`: for countdowns and ages that should move on their own. */
function useNow(ms = 30_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** A pool that matters right now: something waits for it, or it is used up. */
function busy(p: Pool): boolean {
  const full = (used: number, of: number | null) => of !== null && used >= of;
  return p.queued.length > 0 || full(p.held.length, p.effective.limit) || full(p.lastHour, p.effective.perHour) || full(p.lastDay, p.effective.perDay);
}

/**
 * In a space, what is the space's and what is shared (global); across all
 * spaces, everything. Pools, jobs and triggers are filtered here, routines
 * and events by the API.
 */
export function inView(x: { space: string | null }): boolean {
  const s = currentSpace();
  return s === undefined || x.space === null || x.space === (s === "global" ? null : s);
}

type Filter = "all" | AskKind;
const KINDS: { k: AskKind; label: string; icon: "eye" | "msg" | "scale" | "alert"; color: string }[] = [
  { k: "read", label: "Read", icon: "eye", color: "var(--accent)" },
  { k: "answer", label: "Answer", icon: "msg", color: "var(--you)" },
  { k: "decide", label: "Decide", icon: "scale", color: "var(--color-violet-500)" },
  { k: "failed", label: "Failed", icon: "alert", color: "var(--bad)" },
];
const ORDER: AskKind[] = ["failed", "decide", "read", "answer"];

export function NowPage({ spaces }: { spaces: SpacesView | undefined }) {
  const { data, error } = useLive<Overview>(`/api/overview${spaceParam("?")}`);
  const pools = useLive<Pool[]>("/api/pools");
  const jobs = useLive<JobsView>("/api/jobs");
  const [filter, setFilter] = useState<Filter>("all");
  const now = useNow();
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;

  // Across several spaces the overview shows each space's state, not a mixed list of everyone's routines.
  const overview = spaces !== undefined && spaces.spaces.length > 0 && currentSpace() === undefined ? spaces : undefined;
  const { items, sessions } = data.attention;
  const byKind = (k: AskKind) => items.filter((i) => askKind(i.kind) === k);
  const count = items.length + sessions.length;
  const oldest = Math.min(...items.map((i) => i.createdAt), ...sessions.map((s) => s.attentionAt ?? now));

  const running = data.active.filter((r) => r.status === "active");
  const failed = data.active.filter((r) => r.status === "failed");
  const tones = { you: 0, run: 0, idle: 0 };
  for (const r of running) {
    const t = routineTone(r);
    if (t === "you" || t === "run" || t === "idle") tones[t]++;
  }
  const spaceCount = new Set(data.active.map((r) => r.space ?? "")).size;

  const dayAgo = now - 86_400_000;
  const finished = data.finished ?? data.recent.filter((r) => r.updatedAt >= dayAgo).map((r) => ({ at: r.updatedAt, status: r.status }));
  const cancelled = finished.filter((f) => f.status === "cancelled").length;

  const viewJobs = jobs.data?.jobs.filter(inView) ?? [];
  const viewTriggers = jobs.data?.triggers.filter(inView) ?? [];
  const broken = [
    ...viewJobs.filter((j) => j.lastError).map((j) => ({ what: `job ${j.local}`, space: j.space, error: j.lastError ?? "", at: j.lastAt })),
    ...viewTriggers.filter((t) => t.lastError).map((t) => ({ what: `trigger ${t.local}`, space: t.space, error: t.lastError ?? "", at: t.lastAt })),
  ];
  const next = viewJobs.filter((j) => j.nextAt !== null).sort((a, b) => (a.nextAt ?? 0) - (b.nextAt ?? 0))[0];
  const share = next?.nextAt && next.lastAt ? (now - next.lastAt) / (next.nextAt - next.lastAt) : 0;
  const tight = pools.data?.filter(inView).filter(busy) ?? [];

  const shown = [...items]
    .filter((i) => filter === "all" || askKind(i.kind) === filter)
    .sort((a, b) => ORDER.indexOf(askKind(a.kind)) - ORDER.indexOf(askKind(b.kind)) || a.createdAt - b.createdAt);

  return (
    <>
      <div className="tiles">
        <Tile icon="user" label="Needs you">
          <span className={`tile-v ${count > 0 ? "tile-you" : ""}`}>
            {count}
            {count > 0 && <small>oldest {shortAge(now - oldest)}</small>}
          </span>
          <StackBar parts={[...KINDS.map((x) => ({ n: byKind(x.k).length, color: x.color, label: x.label })), { n: sessions.length, color: "var(--run)", label: "agents" }]} />
          <span className="legend">
            {KINDS.filter((x) => byKind(x.k).length > 0).map((x) => (
              <span key={x.k}>
                <i style={{ background: x.color }} />
                {byKind(x.k).length} {x.label.toLowerCase()}
              </span>
            ))}
            {sessions.length > 0 && (
              <span>
                <i style={{ background: "var(--run)" }} />
                {sessions.length} agent{sessions.length === 1 ? "" : "s"}
              </span>
            )}
            {count === 0 && <span>nothing waiting</span>}
          </span>
        </Tile>
        <Tile icon="play" label="Running" href={to("/routines")}>
          <span className="tile-v">
            {running.length}
            {overview && <small>in {spaceCount} space{spaceCount === 1 ? "" : "s"}</small>}
            {failed.length > 0 && <small className="error">{failed.length} failed</small>}
          </span>
          <StackBar
            parts={[
              { n: tones.you, color: "var(--you)", label: "on you" },
              { n: tones.run, color: "var(--run)", label: "working" },
              { n: tones.idle, color: "var(--idle)", label: "waiting on events" },
              { n: failed.length, color: "var(--bad)", label: "failed" },
            ]}
          />
          <span className="legend">
            <span>
              <i style={{ background: "var(--you)" }} />
              {tones.you} on you
            </span>
            <span>
              <i style={{ background: "var(--run)" }} />
              {tones.run} working
            </span>
            <span>
              <i style={{ background: "var(--idle)" }} />
              {tones.idle} waiting
            </span>
          </span>
        </Tile>
        <Tile icon="check" label="Finished · 24h" href={to("/routines")}>
          <span className="tile-v">
            {finished.length}
            {cancelled > 0 && <small>{cancelled} cancelled</small>}
          </span>
          <Spark
            values={hourBins(
              finished.map((f) => f.at),
              now,
            )}
            title="routines finished per hour, last 24 hours"
          />
        </Tile>
        <Tile icon="zap" label="Jobs" href={to("/jobs")}>
          <span className="tile-ring">
            {next?.nextAt ? <Ring share={share} /> : null}
            <span className="tile-v">
              {next?.nextAt ? (next.nextAt > now ? shortAge(next.nextAt - now) : "now") : "—"}
              <small>{next?.nextAt ? `next: ${next.local}` : "nothing scheduled"}</small>
            </span>
          </span>
          <span className="legend">
            <span>
              <i style={{ background: "var(--ok)" }} />
              {viewJobs.length + viewTriggers.length - broken.length} healthy
            </span>
            <span className={broken.length > 0 ? "error" : ""}>
              <i style={{ background: broken.length > 0 ? "var(--bad)" : "var(--line)" }} />
              {broken.length} failing
            </span>
          </span>
        </Tile>
      </div>

      <section className="card" id="needs-you">
        <header>
          <h2>
            Needs you {count > 0 && <span className="count">{count}</span>}
          </h2>
          {items.length > 0 && (
            <div className="chips" role="group" aria-label="show">
              <button type="button" className={`chip ${filter === "all" ? "on" : ""}`} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
                All {items.length}
              </button>
              {KINDS.filter((x) => byKind(x.k).length > 0).map((x) => (
                <button key={x.k} type="button" className={`chip ${filter === x.k ? "on" : ""}`} aria-pressed={filter === x.k} onClick={() => setFilter(filter === x.k ? "all" : x.k)}>
                  <Icon name={x.icon} size={12} />
                  {x.label} {byKind(x.k).length}
                </button>
              ))}
            </div>
          )}
        </header>
        {count === 0 && <p className="muted pad">Nothing is waiting for you.</p>}
        {shown.map((i: Attention) => (
          <AttentionRow key={i.id} item={i} />
        ))}
        {filter === "all" && sessions.map((s) => <SessionRow key={s.id} s={s} />)}
      </section>

      {overview ? (
        <section className="flex flex-col gap-2">
          <h2 className="section-title">Spaces</h2>
          <SpaceCards view={overview} />
        </section>
      ) : (
        <Card title="Running now">
          <RoutineTable routines={data.active} />
        </Card>
      )}

      {broken.length > 0 && (
        <Card title="Failing jobs and triggers" right={<a href={to("/jobs")} className="small">all jobs</a>}>
          {broken.map((b) => (
            <div key={b.what} className="item">
              <div className="item-head">
                <SpaceTag space={b.space} always={b.space !== null} />
                <strong>{b.what}</strong>
                <span className="muted small">{ago(b.at)}</span>
              </div>
              <div className="error small">{b.error}</div>
            </div>
          ))}
        </Card>
      )}
      {tight.length > 0 && (
        <Card title="Capacity: full or queued" right={<a href={to("/capacity")} className="small">all pools</a>}>
          <PoolsTable pools={tight} reload={pools.reload} />
        </Card>
      )}
    </>
  );
}
