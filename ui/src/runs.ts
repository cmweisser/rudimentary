// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
// No imports: the tests read this file without the DOM types the rest of the dashboard needs.

/**
 * The routines list, folded: a routine's children (lanes, sub-runs) go under
 * it when it is in the same list, and children whose parent is not there
 * become one group row. Finished routines are bucketed by day.
 */

interface Run {
  id: string;
  parentId: string | null;
  title: string;
  updatedAt: number;
}

export type Entry<R extends Run> = { kind: "run"; run: R; children: R[] } | { kind: "group"; parentId: string; title: string; runs: R[] };

/**
 * The title of a group of children without their parent: the parent's title
 * when known, else the part before " · " that the children share
 * ("silent-home-server-that · Noise" → "silent-home-server-that").
 */
function groupTitle(runs: Run[], known: Map<string, string>, parentId: string): string {
  const k = known.get(parentId);
  if (k) return k;
  const heads = new Set(runs.map((r) => r.title.split(" · ")[0] ?? r.title));
  return heads.size === 1 ? ([...heads][0] ?? "") : (runs[0]?.title ?? parentId);
}

/**
 * `list` in its order, each child under its parent when the parent is in the
 * list too, the others grouped by parent (at the place of the group's first
 * child), a group of one left as a plain row. `known`: titles of parents
 * from elsewhere (another list).
 */
export function foldRuns<R extends Run>(list: R[], known: Map<string, string> = new Map()): Entry<R>[] {
  const here = new Set(list.map((r) => r.id));
  const kids = new Map<string, R[]>();
  for (const r of list) if (r.parentId !== null) kids.set(r.parentId, [...(kids.get(r.parentId) ?? []), r]);
  const out: Entry<R>[] = [];
  const placed = new Set<string>();
  for (const r of list) {
    if (r.parentId !== null && here.has(r.parentId)) continue;
    if (r.parentId !== null) {
      if (placed.has(r.parentId)) continue;
      const runs = kids.get(r.parentId) ?? [r];
      placed.add(r.parentId);
      if (runs.length === 1) out.push({ kind: "run", run: r, children: [] });
      else out.push({ kind: "group", parentId: r.parentId, title: groupTitle(runs, known, r.parentId), runs });
      continue;
    }
    out.push({ kind: "run", run: r, children: kids.get(r.id) ?? [] });
  }
  return out;
}

/** When an entry last moved: its run's, or its newest member's. */
export function entryTime<R extends Run>(e: Entry<R>): number {
  return e.kind === "run" ? Math.max(e.run.updatedAt, ...e.children.map((c) => c.updatedAt)) : Math.max(...e.runs.map((r) => r.updatedAt));
}

/** "Today", "Yesterday", or the date, for the day `t` falls on, as seen at `now` (local time). */
export function dayLabel(t: number, now: number): string {
  const day = (x: number) => new Date(x).toDateString();
  if (day(t) === day(now)) return "Today";
  if (day(t) === day(now - 86_400_000)) return "Yesterday";
  return new Date(t).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

/** Entries bucketed by the day they last moved, in their order. */
export function byDay<R extends Run>(entries: Entry<R>[], now: number): { day: string; entries: Entry<R>[] }[] {
  const out: { day: string; entries: Entry<R>[] }[] = [];
  for (const e of entries) {
    const day = dayLabel(entryTime(e), now);
    const last = out[out.length - 1];
    if (last && last.day === day) last.entries.push(e);
    else out.push({ day, entries: [e] });
  }
  return out;
}

/** Whether a routine matches a search: every word in its title, workflow, key or id. */
export function matches(r: { id: string; title: string; workflow: string; key: string | null }, q: string): boolean {
  const hay = `${r.title} ${r.workflow} ${r.key ?? ""} ${r.id}`.toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}
