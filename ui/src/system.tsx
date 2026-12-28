// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { ReactNode } from "react";
import type { EventRow, JobInfo, JobsView, Pool, Topic, TriggerInfo } from "./api.ts";
import { Icon, Ring } from "./glyph.tsx";
import { duration } from "./names.ts";
import { currentSpace, spaceParam, to } from "./route.ts";
import { SpaceTag } from "./space.tsx";
import { eventBins, family, groupJobs, topicFlow } from "./sysdata.ts";
import { hue, scheduleLabel, useLive } from "./ui.tsx";
import { shortAge } from "./vocab.ts";

/**
 * System: the machinery, for when something seems wrong. The overview shows
 * jobs (grouped, with health and the next run), pools as meters, the events
 * of the last day as a histogram, and who publishes and listens to each
 * topic; each panel leads to its full page.
 */

/** The colours of the topic families, in hue() order (the .hue-N classes). */
const HUES = ["sky", "violet", "emerald", "amber", "cyan", "teal", "fuchsia", "orange"].map((c) => `var(--color-${c}-500)`);
export const familyColor = (f: string) => HUES[hue(f)] ?? "var(--muted)";

/** In a space: its own and the global ones; across spaces: all. */
function mine(x: { space: string | null }): boolean {
  const s = currentSpace();
  return s === undefined || x.space === null || x.space === (s === "global" ? null : s);
}

/* ---------------------------------------------------------------- jobs */

/** Healthy (green) or failing (red), with the error on hover. */
function Health({ error }: { error: string | null }) {
  return <span className={`health ${error ? "health-bad" : ""}`} title={error ?? "last run went fine"} />;
}

/** How far to the next run: a ring that fills as it nears, and the time left. */
export function NextRun({ lastAt, nextAt, now }: { lastAt: number | null; nextAt: number | null; now: number }) {
  if (nextAt === null) return <span className="muted small">not scheduled</span>;
  const share = lastAt !== null && nextAt > lastAt ? (now - lastAt) / (nextAt - lastAt) : 0;
  return (
    <span className="next-run" title={`next run ${new Date(nextAt).toLocaleString()}`}>
      <Ring share={share} size={18} />
      {nextAt > now ? shortAge(nextAt - now) : "now"}
    </span>
  );
}

/** One line per job, or per group of the same job on several targets. */
function JobLines({ jobs, triggers, now }: { jobs: JobInfo[]; triggers: TriggerInfo[]; now: number }) {
  return (
    <div className="sys-lines">
      {groupJobs(jobs).map((g) => {
        const first = g[0];
        if (!first) return null;
        const failing = g.filter((j) => j.lastError);
        const next = g.map((j) => j.nextAt).filter((n): n is number => n !== null).sort((a, b) => a - b)[0] ?? null;
        const last = g.find((j) => j.nextAt === next)?.lastAt ?? first.lastAt;
        return (
          <a key={first.name} className="sys-line" href={to("/jobs")} title={first.description}>
            <Health error={failing[0]?.lastError ?? null} />
            <span className="sys-line-name">
              <SpaceTag space={first.space} />
              <strong>{g.length > 1 ? first.job : first.local}</strong>
              {g.length > 1 && <span className="muted">× {g.length}</span>}
              <span className="muted small">{scheduleLabel(first.schedule)}</span>
            </span>
            <span className="muted small tabular-nums">{g.reduce((n, j) => n + j.runs, 0).toLocaleString()} runs</span>
            <NextRun lastAt={last} nextAt={next} now={now} />
          </a>
        );
      })}
      {triggers.length > 0 && (
        <a className="sys-line" href={to("/jobs")}>
          <Health error={triggers.find((t) => t.lastError)?.lastError ?? null} />
          <span className="sys-line-name">
            <strong>{triggers.length} triggers</strong>
            <span className="muted small">{triggers.filter((t) => t.kind === "schedule").length} on a schedule</span>
          </span>
          <span className="muted small">{triggers.reduce((n, t) => n + t.runs, 0)} started</span>
          <span />
        </a>
      )}
    </div>
  );
}

/* ----------------------------------------------------------- capacity */

/** A pool as a bar: what is held against the limit (hatched when there is none), queued beyond it. */
export function PoolMeter({ p }: { p: Pool }) {
  const limit = p.effective.limit;
  const held = p.held.length;
  const share = limit === null ? 0 : limit === 0 ? 1 : Math.min(1, held / limit);
  return (
    <a className="pool-line" href={to("/capacity")} title={p.description}>
      <span className="pool-name">
        <SpaceTag space={p.space} />
        <strong className="mono">{p.local}</strong>
      </span>
      <span className={`pool-bar ${limit === null ? "pool-free" : ""} ${limit !== null && held >= limit ? "pool-full" : ""}`}>
        <i style={{ width: `${String(share * 100)}%` }} />
      </span>
      <span className="mono small pool-num">
        {limit === null ? `${String(held)} · no limit` : `${String(held)}/${String(limit)}`}
        {p.queued.length > 0 && <span className="text-warn"> +{p.queued.length} queued</span>}
      </span>
      <span className="muted small tabular-nums" title="started in the last 24 hours">
        {p.lastDay}
        {p.effective.perDay !== null ? `/${String(p.effective.perDay)}` : ""} · 24h
      </span>
    </a>
  );
}

/* -------------------------------------------------------------- events */

/** Events per hour over the last day, stacked by topic family, with the families as a legend. */
export function EventHistogram({ events, now, limit }: { events: EventRow[]; now: number; limit: number }) {
  const bins = eventBins(events, now);
  const families = [...bins].sort((a, b) => b[1].reduce((x, y) => x + y, 0) - a[1].reduce((x, y) => x + y, 0));
  const totals = Array.from({ length: 24 }, (_, i) => families.reduce((n, [, b]) => n + (b[i] ?? 0), 0));
  const max = Math.max(1, ...totals);
  const oldest = events[events.length - 1]?.at ?? now;
  // The list stops at `limit`: when that cuts the day short, say so.
  const partial = events.length >= limit && now - oldest < 86_400_000;
  return (
    <div className="histo-wrap">
      <div className="histo" role="img" aria-label="events per hour, last 24 hours">
        {totals.map((t, i) => (
          <div key={i} className="histo-col" title={`${String(t)} events, ${String(23 - i)}h ago`}>
            {families.map(([f, b]) => ((b[i] ?? 0) > 0 ? <i key={f} style={{ height: `${String(((b[i] ?? 0) / max) * 100)}%`, background: familyColor(f) }} /> : null))}
          </div>
        ))}
      </div>
      <div className="histo-axis">
        <span>24h ago</span>
        <span>now</span>
      </div>
      <div className="legend">
        {families.map(([f, b]) => (
          <span key={f}>
            <i style={{ background: familyColor(f) }} />
            {f} {b.reduce((x, y) => x + y, 0)}
          </span>
        ))}
        {partial && <span>· only the last {events.length} events, from {duration(now - oldest)} ago</span>}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- topics */

const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Who publishes (left), the topics (middle) and who starts or wakes on them (right), with the links between. */
export function TopicFlow({ topics, jobs }: { topics: Topic[]; jobs: JobInfo[] }) {
  const f = topicFlow(topics, new Map(jobs.map((j) => [j.name, j.job])));
  const row = 26;
  const rows = Math.max(f.sources.length, f.topics.length, f.sinks.length, 1);
  const h = rows * row + 24;
  const W = 760;
  const col = { src: 0, topic: 280, sink: 540 };
  const width = { src: 190, topic: 180, sink: 220 };
  // Each column centred against the tallest.
  const y = (i: number, n: number) => 24 + ((rows - n) * row) / 2 + i * row;
  const pos = new Map<string, { x: number; y: number; w: number }>();
  f.sources.forEach((s, i) => pos.set(s.key, { x: col.src, y: y(i, f.sources.length), w: width.src }));
  f.topics.forEach((t, i) => pos.set(`topic:${t}`, { x: col.topic, y: y(i, f.topics.length), w: width.topic }));
  f.sinks.forEach((s, i) => pos.set(s.key, { x: col.sink, y: y(i, f.sinks.length), w: width.sink }));
  return (
    <div className="flow-wrap">
      <svg className="topic-flow" viewBox={`0 0 ${String(W)} ${String(h)}`} role="img" aria-label="who publishes and who listens to each topic">
        <text x={col.src} y={12} className="flow-head">
          PUBLISHED BY
        </text>
        <text x={col.topic} y={12} className="flow-head">
          TOPIC
        </text>
        <text x={col.sink} y={12} className="flow-head">
          STARTS OR WAKES
        </text>
        {f.edges.map((e) => {
          const a = pos.get(e.from);
          const b = pos.get(e.to);
          if (!a || !b) return null;
          const x1 = a.x + a.w;
          const y1 = a.y + 10;
          const x2 = b.x;
          const y2 = b.y + 10;
          const mid = (x1 + x2) / 2;
          return <path key={`${e.from}>${e.to}`} className="flow-edge" d={`M${String(x1)} ${String(y1)} C${String(mid)} ${String(y1)} ${String(mid)} ${String(y2)} ${String(x2)} ${String(y2)}`} />;
        })}
        {f.sources.map((s) => {
          const p = pos.get(s.key);
          return p ? (
            <g key={s.key} className="flow-node">
              <rect x={p.x} y={p.y} width={p.w} height={20} rx={5} />
              <text x={p.x + 8} y={p.y + 14}>
                {trim(s.label, 22)}
                {s.count > 1 ? ` ×${String(s.count)}` : ""}
              </text>
            </g>
          ) : null;
        })}
        {f.topics.map((t) => {
          const p = pos.get(`topic:${t}`);
          return p ? (
            <a key={t} href={to(`/topics/${encodeURIComponent(t)}`)}>
              <g className="flow-node flow-topic" style={{ ["--h" as string]: familyColor(family(t)) }}>
                <rect x={p.x} y={p.y} width={p.w} height={20} rx={10} />
                <text x={p.x + 10} y={p.y + 14} className="mono">
                  {trim(t, 22)}
                </text>
              </g>
            </a>
          ) : null;
        })}
        {f.sinks.map((s) => {
          const p = pos.get(s.key);
          const wf = s.key.startsWith("workflow:");
          const body = (
            <g className={`flow-node ${wf ? "flow-sink" : ""}`}>
              <rect x={p?.x} y={p?.y} width={p?.w} height={20} rx={5} />
              <text x={(p?.x ?? 0) + 8} y={(p?.y ?? 0) + 14}>
                {wf ? "" : "▸ "}
                {trim(s.label, 28)}
              </text>
            </g>
          );
          return p ? (
            wf ? (
              <a key={s.key} href={to(`/workflows/${encodeURIComponent(s.label)}`)}>
                {body}
              </a>
            ) : (
              <g key={s.key}>{body}</g>
            )
          ) : null;
        })}
      </svg>
      {f.quiet.length > 0 && <p className="muted small flow-quiet">Published, but nothing starts or wakes on them: {f.quiet.join(", ")}</p>}
    </div>
  );
}

/* ------------------------------------------------------------ overview */

function Panel({ icon, title, more, href, children }: { icon: "calendar" | "gauge" | "activity" | "zap"; title: string; more: string; href: string; children: ReactNode }) {
  return (
    <section className="card sys-panel">
      <header>
        <h2 className="flex items-center gap-2">
          <Icon name={icon} size={14} />
          {title}
        </h2>
        <a className="small" href={href}>
          {more}
        </a>
      </header>
      {children}
    </section>
  );
}

export function SystemOverview() {
  const jobs = useLive<JobsView>("/api/jobs");
  const pools = useLive<Pool[]>("/api/pools");
  const topics = useLive<Topic[]>("/api/topics");
  const events = useLive<EventRow[]>(`/api/events?limit=1000${spaceParam("&")}`);
  const now = Date.now();
  const js = jobs.data?.jobs.filter(mine) ?? [];
  const ts = jobs.data?.triggers.filter(mine) ?? [];
  const failing = js.filter((j) => j.lastError).length + ts.filter((t) => t.lastError).length;
  const ps = pools.data?.filter(mine) ?? [];
  const recent = events.data?.slice(0, 6) ?? [];
  return (
    <div className="sys-grid">
      <Panel icon="calendar" title={`Jobs · ${failing ? `${String(failing)} failing` : "all healthy"}`} more="jobs & triggers" href={to("/jobs")}>
        {jobs.data ? <JobLines jobs={js} triggers={ts} now={now} /> : <p className="muted pad">{jobs.error ?? "Loading…"}</p>}
      </Panel>
      <Panel icon="gauge" title="Capacity" more="all pools" href={to("/capacity")}>
        {pools.data ? <div className="sys-lines">{ps.length ? ps.map((p) => <PoolMeter key={p.name} p={p} />) : <p className="muted pad">No pools configured.</p>}</div> : <p className="muted pad">{pools.error ?? "Loading…"}</p>}
      </Panel>
      <Panel icon="activity" title="Events · last 24h" more="all events" href={to("/events")}>
        {events.data ? (
          <div className="sys-pad">
            <EventHistogram events={events.data} now={now} limit={1000} />
            <div className="sys-events">
              {recent.map((e) => (
                <a key={e.seq} href={to("/events")} className="sys-event">
                  <span className="mono muted">{new Date(e.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}</span>
                  <i style={{ background: familyColor(family(e.topic)) }} />
                  <span className="mono">{e.topic}</span>
                  <span className="muted">{e.source}</span>
                </a>
              ))}
            </div>
          </div>
        ) : (
          <p className="muted pad">{events.error ?? "Loading…"}</p>
        )}
      </Panel>
      <Panel icon="zap" title="Topics" more="all topics" href={to("/topics")}>
        {topics.data && jobs.data ? (
          <div className="sys-pad">
            <TopicFlow topics={topics.data} jobs={jobs.data.jobs} />
          </div>
        ) : (
          <p className="muted pad">{topics.error ?? "Loading…"}</p>
        )}
      </Panel>
    </div>
  );
}
