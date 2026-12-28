// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { EventHistogram } from "./system.tsx";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { EventRow, Json, Topic } from "./api.ts";
import { duration } from "./names.ts";
import { ago, Card, copyText, hue, TopicLink, useLive } from "./ui.tsx";
import { currentSpace, spaceParam, to } from "./route.ts";
import { SpaceTag } from "./space.tsx";

/* ------------------------------------------------------------- the gist */

type Obj = { [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const isScalar = (v: Json | undefined) => v === null || ["string", "number", "boolean"].includes(typeof v);

/** What a row shows of a payload; guessed from common field names, since topics do not declare it. */
interface Gist {
  headline: string | null;
  move: [string, string] | null;
  facts: [string, string][];
  routineId: string | null;
  url: string | null;
}

const HEADLINE = ["title", "name", "summary", "message", "subject"];
/** Facts worth a column, in this order, before any other short field. */
const FIRST = ["workflow", "repo", "number", "status", "state", "kind", "key", "by"];

function gist(payload: Json): Gist {
  if (!isObj(payload)) return { headline: JSON.stringify(payload), move: null, facts: [], routineId: null, url: null };
  const used = new Set<string>();
  const str = (k: string) => {
    const v = payload[k];
    return typeof v === "string" && v !== "" ? v : null;
  };
  const take = (k: string) => {
    used.add(k);
    return str(k);
  };

  let move: [string, string] | null = null;
  if (str("from") && str("to")) move = [take("from") as string, take("to") as string];
  else {
    // previousStatus → status, previousState → state, …
    const unprefixed = (k: string) => (k[8] ?? "").toLowerCase() + k.slice(9);
    const prev = Object.keys(payload).find((k) => /^previous[A-Z]/.test(k) && str(k) && str(unprefixed(k)));
    if (prev) move = [take(prev) as string, take(unprefixed(prev)) as string];
  }
  const hk = HEADLINE.find((k) => str(k) && (str(k) as string).length <= 200 && !(str(k) as string).includes("\n"));
  const headline = hk ? take(hk) : null;
  const routineId = take("routineId");
  const url = take("url") ?? take("html_url");
  const short = (k: string) => {
    const v = payload[k];
    if (used.has(k) || !isScalar(v) || v === null || v === "") return false;
    if (typeof v === "string" && (v.length > 48 || v.includes("\n"))) return false;
    // Opaque ids (itemId: PVTI_lAHO…) say little in a list.
    return !(/Id$/.test(k) && typeof v === "string" && v.length > 16);
  };
  const keys = [...FIRST.filter((k) => k in payload), ...Object.keys(payload).filter((k) => !FIRST.includes(k))].filter(short);
  const facts = keys.slice(0, 4).map((k): [string, string] => {
    const v = JSON.stringify(payload[k]);
    const text = typeof payload[k] === "string" ? payload[k] : v;
    return [k, k === "number" ? `#${text}` : text];
  });
  return { headline, move, facts, routineId, url };
}

/* --------------------------------------------------------------- filters */

/** A payload field that must equal a value; `path` is dotted (`data.plan`). */
export interface FieldFilter {
  path: string;
  value: string;
}

function at(payload: Json, path: string): Json | undefined {
  let cur: Json | undefined = payload;
  for (const part of path.split(".")) {
    if (Array.isArray(cur)) cur = cur[Number(part)];
    else if (isObj(cur)) cur = cur[part];
    else return undefined;
  }
  return cur;
}

const matches = (e: EventRow, f: FieldFilter) => {
  if (f.path === "@source") return e.source === f.value;
  const v = at(e.payload, f.path);
  return v !== undefined && (typeof v === "string" ? v : JSON.stringify(v)) === f.value;
};

/* ------------------------------------------------------------ json tree */

function Scalar({ v, onPick }: { v: Json; onPick: (() => void) | undefined }) {
  const [all, setAll] = useState(false);
  const cls = typeof v === "string" ? "text-fg" : typeof v === "number" ? "text-accent" : v === null ? "text-muted italic" : "text-warn";
  if (typeof v === "string" && (v.length > 160 || v.includes("\n"))) {
    return (
      <div className="min-w-0">
        <div className={`whitespace-pre-wrap break-words rounded bg-code px-2 py-1 font-mono text-xs ${all ? "" : "line-clamp-6"}`}>{v}</div>
        <button className="mt-0.5 border-0 bg-transparent p-0 text-xs text-accent" onClick={() => setAll(!all)}>
          {all ? "show less" : `show all ${String(v.split("\n").length)} lines`}
        </button>
      </div>
    );
  }
  const text = typeof v === "string" && v !== "" ? v : JSON.stringify(v);
  if (!onPick) return <span className={`break-all font-mono text-xs ${cls}`}>{text}</span>;
  return (
    <button
      className={`min-w-0 cursor-pointer rounded border-0 bg-transparent px-1 py-0 text-left font-mono text-xs break-all ${cls} hover:bg-[color-mix(in_oklab,var(--accent)_14%,transparent)]`}
      title="show only events with this value"
      onClick={onPick}
    >
      {text}
    </button>
  );
}

function JsonNode({ name, v, path, depth, onPick }: { name: string | null; v: Json; path: string; depth: number; onPick: ((f: FieldFilter) => void) | undefined }) {
  const [open, setOpen] = useState(depth < 2);
  const label = name !== null && <span className="shrink-0 font-mono text-xs text-muted">{name}</span>;
  if (isScalar(v)) {
    return (
      <div className="flex min-w-0 items-baseline gap-2 py-px">
        {label}
        <Scalar v={v} onPick={onPick && path ? () => onPick({ path, value: typeof v === "string" ? v : JSON.stringify(v) }) : undefined} />
      </div>
    );
  }
  const entries: [string, Json][] = Array.isArray(v) ? v.map((x, i) => [String(i), x]) : Object.entries(v as Obj);
  const size = Array.isArray(v) ? `[${String(entries.length)}]` : `{${String(entries.length)}}`;
  return (
    <div className="min-w-0">
      {name !== null && (
        <button className="flex items-baseline gap-1.5 border-0 bg-transparent p-0 py-px text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className="w-2.5 text-[10px] text-muted">{open ? "▾" : "▸"}</span>
          {label}
          <span className="font-mono text-xs text-muted opacity-70">{size}</span>
        </button>
      )}
      {(open || name === null) && entries.length > 0 && (
        <div className={name === null ? "" : "ml-1 border-l border-line pl-3"}>
          {entries.map(([k, x]) => (
            <JsonNode key={k} name={k} v={x} path={path ? `${path}.${k}` : k} depth={depth + 1} onPick={onPick} />
          ))}
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------- rows */

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const DAY = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
const GAP = 10 * 60_000;

function TopicChip({ name }: { name: string }) {
  return <span className={`hue hue-${String(hue(name))} inline-block max-w-full truncate rounded-full px-2 py-px font-mono text-[11px] font-medium`}>{name}</span>;
}

function RoutineChip({ id }: { id: string }) {
  return (
    <a
      href={to(`/routines/${id}`)}
      onClick={(e) => e.stopPropagation()}
      className="rounded bg-chip px-1.5 py-px font-mono text-[11px] text-accent hover:no-underline hover:ring-1 hover:ring-accent"
      title="open routine"
    >
      ↗ {id}
    </a>
  );
}

function EventLine({ e, selected, onSelect }: { e: EventRow; selected: boolean; onSelect: () => void }) {
  const g = gist(e.payload);
  return (
    <li
      id={`event-${String(e.seq)}`}
      onClick={onSelect}
      className={`grid cursor-pointer grid-cols-[4.25rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-0.5 border-l-2 px-3 py-1.5 sm:grid-cols-[4.25rem_9.5rem_minmax(0,1fr)_auto] ${
        selected ? "border-accent bg-[color-mix(in_oklab,var(--accent)_9%,transparent)]" : "border-transparent hover:bg-chip"
      }`}
    >
      <span className="font-mono text-xs text-muted tabular-nums" title={`${new Date(e.at).toLocaleString()} · ${ago(e.at)} · seq ${String(e.seq)}`}>
        {TIME.format(e.at)}
      </span>
      <span className="min-w-0">
        <TopicChip name={e.topic} />
      </span>
      <span className="col-span-2 flex min-w-0 items-baseline gap-x-2 overflow-hidden whitespace-nowrap sm:col-span-1">
        {/* Across spaces, which space it came from; in a space, which events are global. */}
        {(currentSpace() === undefined ? e.space !== null : e.space === null) && (
          <span className="shrink-0">
            <SpaceTag space={e.space} always />
          </span>
        )}
        {g.move && (
          <span className="shrink-0 text-sm">
            <span className="text-muted">{g.move[0]}</span> <span className="text-muted">→</span> <span className="font-medium">{g.move[1]}</span>
          </span>
        )}
        {g.headline && <span className="min-w-[6rem] shrink truncate text-sm font-medium">{g.headline}</span>}
        {g.routineId && (
          <span className="shrink-0">
            <RoutineChip id={g.routineId} />
          </span>
        )}
        {g.facts.length > 0 && (
          <span className="min-w-0 flex-1 truncate text-xs">
            {g.facts.map(([k, v]) => (
              <span key={k} className="mr-2.5">
                <span className="text-muted">{k}</span> <span className="font-mono">{v}</span>
              </span>
            ))}
          </span>
        )}
        {!g.move && !g.headline && !g.facts.length && !g.routineId && <span className="text-xs text-muted">no fields</span>}
      </span>
      <span className="hidden max-w-[10rem] truncate text-right text-xs text-muted sm:block" title={e.source}>
        {e.source}
      </span>
    </li>
  );
}

function Divider({ children }: { children: ReactNode }) {
  return (
    <li className="flex items-center gap-3 px-3 py-1 text-[11px] font-medium uppercase tracking-wide text-muted" aria-hidden>
      <span className="h-px flex-1 bg-line" />
      {children}
      <span className="h-px flex-1 bg-line" />
    </li>
  );
}

function Detail({ e, onPick, onClose }: { e: EventRow; onPick: ((f: FieldFilter) => void) | undefined; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const g = gist(e.payload);
  return (
    <div className="flex min-w-0 flex-col gap-3 p-4">
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <TopicLink name={e.topic} />
            <span className="font-mono text-xs text-muted">#{e.seq}</span>
          </div>
          <div className="text-xs text-muted">
            {new Date(e.at).toLocaleString()} · {ago(e.at)}
          </div>
          <div className="text-xs">
            <span className="text-muted">from </span>
            {onPick ? (
              <button className="border-0 bg-transparent p-0 font-mono text-xs text-accent" title="show only events from this source" onClick={() => onPick({ path: "@source", value: e.source })}>
                {e.source}
              </button>
            ) : (
              <span className="font-mono">{e.source}</span>
            )}
          </div>
        </div>
        <button className="ghost" onClick={onClose} title="close (Esc)">
          ✕
        </button>
      </div>
      {(g.routineId || g.url) && (
        <div className="flex flex-wrap gap-2">
          {g.routineId && <RoutineChip id={g.routineId} />}
          {g.url && (
            <a href={g.url} target="_blank" rel="noreferrer" className="truncate text-xs">
              {g.url} ↗
            </a>
          )}
        </div>
      )}
      <div className="flex items-center justify-between border-t border-line pt-3">
        <span className="text-[11px] font-medium uppercase tracking-wide text-muted">payload</span>
        <button
          className="ghost"
          onClick={() => {
            void copyText(JSON.stringify(e.payload, null, 2)).then((ok) => {
              setCopied(ok);
              setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          {copied ? "copied" : "copy JSON"}
        </button>
      </div>
      <div className="min-w-0">
        <JsonNode name={null} v={e.payload} path="" depth={0} onPick={onPick} />
      </div>
      {onPick && <p className="m-0 text-xs text-muted">Click a value to show only events that share it.</p>}
    </div>
  );
}

function useWide(): boolean {
  const query = "(min-width: 1024px)";
  const [wide, setWide] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

/**
 * Events newest first, one line each, with the time between them where it is
 * long; the selected event's payload opens beside the list (below the row on
 * narrow screens). j/k or the arrow keys move, Esc closes.
 */
export function EventList({
  events,
  selected,
  onSelect,
  onPick,
}: {
  events: EventRow[];
  selected: number | null;
  onSelect: (seq: number | null) => void;
  onPick?: (f: FieldFilter) => void;
}) {
  const wide = useWide();
  const current = events.find((e) => e.seq === selected) ?? null;

  useEffect(() => {
    const on = (ev: KeyboardEvent) => {
      if (ev.target instanceof HTMLElement && ev.target.closest("input, textarea, select")) return;
      if (ev.key === "Escape") {
        onSelect(null);
        return;
      }
      const step = ev.key === "j" || ev.key === "ArrowDown" ? 1 : ev.key === "k" || ev.key === "ArrowUp" ? -1 : 0;
      if (!step || !events.length) return;
      ev.preventDefault();
      const i = events.findIndex((e) => e.seq === selected);
      const next = events[Math.min(events.length - 1, Math.max(0, i === -1 ? 0 : i + step))];
      if (next) {
        onSelect(next.seq);
        document.getElementById(`event-${String(next.seq)}`)?.scrollIntoView({ block: "nearest" });
      }
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [events, selected, onSelect]);

  if (events.length === 0) return <p className="muted pad">No events.</p>;
  const rows: ReactNode[] = [];
  events.forEach((e, i) => {
    const prev = events[i - 1];
    if (!prev || DAY.format(prev.at) !== DAY.format(e.at)) rows.push(<Divider key={`d${String(e.seq)}`}>{DAY.format(e.at)}</Divider>);
    else if (prev.at - e.at > GAP) rows.push(<Divider key={`g${String(e.seq)}`}>{duration(prev.at - e.at)} quiet</Divider>);
    rows.push(<EventLine key={e.seq} e={e} selected={e.seq === selected} onSelect={() => onSelect(e.seq === selected ? null : e.seq)} />);
    if (!wide && e.seq === selected)
      rows.push(
        <li key={`x${String(e.seq)}`} className="border-l-2 border-accent bg-panel">
          <Detail e={e} onPick={onPick} onClose={() => onSelect(null)} />
        </li>,
      );
  });
  return (
    <div className={wide && current ? "grid grid-cols-[minmax(0,1fr)_minmax(0,26rem)]" : ""}>
      <ol className="m-0 list-none p-0 py-1">{rows}</ol>
      {wide && current && (
        <aside className="border-l border-line">
          <div className="sticky top-14 max-h-[calc(100vh-4.5rem)] overflow-y-auto">
            <Detail e={current} onPick={onPick} onClose={() => onSelect(null)} />
          </div>
        </aside>
      )}
    </div>
  );
}

/** A self-contained list, for pages that only show events (a topic's recent ones). */
export function RecentEvents({ events }: { events: EventRow[] }) {
  const [selected, setSelected] = useState<number | null>(null);
  return <EventList events={events} selected={selected} onSelect={setSelected} />;
}

/* ----------------------------------------------------------------- page */

function Facet({ label, count, on, onClick, children }: { label: string; count: number | null; on: boolean; onClick: () => void; children?: ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={on}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs ${
        on ? "border-accent bg-[color-mix(in_oklab,var(--accent)_12%,transparent)] text-fg" : "border-line bg-panel text-muted hover:text-fg"
      }`}
    >
      {children ?? <span className="font-mono">{label}</span>}
      {count !== null && <span className="tabular-nums opacity-70">{count}</span>}
    </button>
  );
}

function counts(xs: string[]): [string, number][] {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function EventsPage() {
  const [topic, setTopic] = useState("");
  const [text, setText] = useState("");
  const [limit, setLimit] = useState(200);
  const [fields, setFields] = useState<FieldFilter[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  /** While set, newer events wait behind a "N new" button so the list holds still. */
  const [cutoff, setCutoff] = useState<number | null>(null);
  const topics = useLive<Topic[]>("/api/topics");
  const { data, error } = useLive<EventRow[]>(`/api/events?limit=${String(limit)}${topic ? `&topic=${encodeURIComponent(topic)}` : ""}${spaceParam("&")}`);
  const all = useMemo(() => data ?? [], [data]);
  const latest = all[0]?.seq ?? 0;

  // Hold the list still while reading: an event is selected or the page is scrolled down.
  useEffect(() => {
    const on = () => {
      if (scrollY > 160) setCutoff((c) => c ?? latest);
      else if (scrollY < 40 && selected === null) setCutoff(null);
    };
    addEventListener("scroll", on, { passive: true });
    return () => removeEventListener("scroll", on);
  }, [latest, selected]);
  const select = (seq: number | null) => {
    setSelected(seq);
    if (seq !== null) setCutoff((c) => c ?? latest);
  };

  const visible = cutoff === null ? all : all.filter((e) => e.seq <= cutoff);
  const waiting = cutoff === null ? 0 : all.filter((e) => e.seq > cutoff).length;
  const needle = text.trim().toLowerCase();
  const filtered = visible.filter((e) => fields.every((f) => matches(e, f)));
  const shown = filtered.filter((e) => !needle || `${e.topic} ${e.source} ${JSON.stringify(e.payload)}`.toLowerCase().includes(needle));
  const pick = (f: FieldFilter) => {
    if (!fields.some((x) => x.path === f.path && x.value === f.value)) setFields([...fields.filter((x) => x.path !== f.path), f]);
  };
  const sources = counts(filtered.map((e) => e.source));
  const topicCounts = new Map(counts(visible.map((e) => e.topic)));
  const topicNames = [...new Set([...topicCounts.keys(), ...(topic ? [topic] : [])])];

  return (
    <Card
      title={
        <span className="flex items-baseline gap-2">
          Events
          <span className="text-xs font-normal text-muted">
            {shown.length === visible.length ? `${String(visible.length)} loaded` : `${String(shown.length)} of ${String(visible.length)}`}
          </span>
          <span className="hidden text-xs font-normal text-muted opacity-70 lg:inline">· click a row for its payload · j/k move · Esc closes</span>
        </span>
      }
      right={
        <div className="flex items-center gap-2">
          <input className="w-56 max-w-[40vw] text-sm" placeholder="search topic, source, payload" value={text} onChange={(e) => setText(e.target.value)} />
          <select className="text-sm" value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
            {[50, 200, 1000].map((n) => (
              <option key={n} value={n}>
                last {n}
              </option>
            ))}
          </select>
        </div>
      }
    >
      <div className="border-b border-line px-3.5 py-2.5">
        <EventHistogram events={all} now={Date.now()} limit={limit} />
      </div>
      <div className="flex flex-col gap-2 border-b border-line px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="w-14 text-[11px] font-medium uppercase tracking-wide text-muted">topic</span>
          <Facet label="all" count={topic ? null : visible.length} on={!topic} onClick={() => setTopic("")}>
            <span>all</span>
          </Facet>
          {topicNames.map((t) => (
            <Facet key={t} label={t} count={topicCounts.get(t) ?? 0} on={topic === t} onClick={() => setTopic(topic === t ? "" : t)}>
              <span className={`hue hue-${String(hue(t))} size-2 rounded-full`} style={{ background: "var(--h)" }} />
              <span className="font-mono">{t}</span>
            </Facet>
          ))}
          {!topic && topics.data && topics.data.length > topicNames.length && (
            <select className="py-0.5 text-xs" value="" onChange={(e) => setTopic(e.target.value)}>
              <option value="">other topics…</option>
              {topics.data
                .filter((t) => !topicCounts.has(t.name))
                .map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.name}
                  </option>
                ))}
            </select>
          )}
        </div>
        {sources.length > 1 || fields.some((f) => f.path === "@source") ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-14 text-[11px] font-medium uppercase tracking-wide text-muted">source</span>
            {sources.map(([s, n]) => {
              const on = fields.some((f) => f.path === "@source" && f.value === s);
              return <Facet key={s} label={s} count={n} on={on} onClick={() => (on ? setFields(fields.filter((f) => f.path !== "@source")) : pick({ path: "@source", value: s }))} />;
            })}
          </div>
        ) : null}
        {fields.filter((f) => f.path !== "@source").length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-14 text-[11px] font-medium uppercase tracking-wide text-muted">where</span>
            {fields
              .filter((f) => f.path !== "@source")
              .map((f) => (
                <button
                  key={f.path}
                  onClick={() => setFields(fields.filter((x) => x !== f))}
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-accent bg-[color-mix(in_oklab,var(--accent)_12%,transparent)] px-2.5 py-0.5 font-mono text-xs"
                  title="remove filter"
                >
                  <span className="text-muted">{f.path} =</span>
                  <span className="truncate">{f.value.length > 60 ? `${f.value.slice(0, 60)}…` : f.value}</span>
                  <span className="text-muted">✕</span>
                </button>
              ))}
            <button className="border-0 bg-transparent p-0 text-xs text-muted hover:text-fg" onClick={() => setFields([])}>
              clear
            </button>
          </div>
        )}
      </div>
      {waiting > 0 && (
        <div className="sticky top-12 z-[1] flex justify-center py-1.5">
          <button
            className="primary rounded-full px-3 py-0.5 text-xs shadow-md"
            onClick={() => {
              setCutoff(null);
              setSelected(null);
              scrollTo({ top: 0, behavior: "smooth" });
            }}
          >
            ↑ {waiting} new event{waiting === 1 ? "" : "s"}
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {data ? <EventList events={shown} selected={selected} onSelect={select} onPick={pick} /> : <p className="muted pad">Loading…</p>}
    </Card>
  );
}
