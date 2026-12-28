// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
// No imports: the tests read this file without the DOM types the rest of the dashboard needs.

/**
 * The dashboard's visual vocabulary, as data: which tone a routine or an
 * attention item gets, how old is old, how waits group, and what a decision's
 * body says about each option. The components that draw them are in glyph.tsx.
 */

/** What a glyph's colour says: on you, an agent at work, waiting on something else, done, failed, ended without finishing. */
export type Tone = "you" | "run" | "idle" | "ok" | "bad" | "off";

/** What an attention item asks of you. */
export type AskKind = "read" | "answer" | "decide" | "failed";

const DAY = 86_400_000;

/** Under a day: quiet. Up to a week: warm. Older: stale. */
export function ageLevel(ms: number): "fresh" | "warm" | "stale" {
  return ms < DAY ? "fresh" : ms < 7 * DAY ? "warm" : "stale";
}

/** 49m, 11h, 4d: the age without "ago". */
export function shortAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${String(s)}s`;
  if (s < 3600) return `${String(Math.round(s / 60))}m`;
  if (s < 86400) return `${String(Math.round(s / 3600))}h`;
  return `${String(Math.round(s / 86400))}d`;
}

export function askKind(kind: "approval" | "failure" | "input" | "review"): AskKind {
  return kind === "review" ? "read" : kind === "input" ? "answer" : kind === "failure" ? "failed" : "decide";
}

const YOURS = new Set(["approval", "input", "review", "manual"]);

/** A routine's tone: done, failed or ended by its status; while active, on you when a wait is yours, otherwise working or waiting. */
export function routineTone(r: { status: string; waiting: { kind: string }[]; sessions: { status: string }[] }): Tone {
  if (r.status === "failed") return "bad";
  if (r.status === "done") return "ok";
  if (r.status === "cancelled") return "off";
  if (r.waiting.some((w) => YOURS.has(w.kind))) return "you";
  if (r.sessions.some((s) => s.status !== "ended") || r.waiting.length === 0) return "run";
  return "idle";
}

export interface WaitGroup {
  label: string;
  /** Yours (a decision, answers, a review), or something else's. */
  yours: boolean;
  count: number;
  /** The earliest of the group. */
  since: number;
}

/** Waits with the same label become one group with a count; yours first, then by how many. */
export function groupWaits(waits: { kind: string; label: string; since: number }[]): WaitGroup[] {
  const groups = new Map<string, WaitGroup>();
  for (const w of waits) {
    const g = groups.get(w.label);
    if (g) {
      g.count++;
      g.since = Math.min(g.since, w.since);
    } else groups.set(w.label, { label: w.label, yours: YOURS.has(w.kind), count: 1, since: w.since });
  }
  return [...groups.values()].sort((a, b) => Number(b.yours) - Number(a.yours) || b.count - a.count);
}

/** github.com/owner/repo/pull/24 → "repo #24"; any other URL → its host and path, shortened. */
export function shortLink(url: string): string {
  const gh = /^https?:\/\/github\.com\/[^/]+\/([^/]+)\/(?:pull|issues)\/(\d+)/.exec(url);
  if (gh) return `${gh[1] ?? ""} #${gh[2] ?? ""}`;
  const plain = url.replace(/^https?:\/\//, "");
  return plain.length > 40 ? `${plain.slice(0, 39)}…` : plain;
}

/**
 * The first line of an attention body as a link and a sentence: the link it
 * opens with ("[url](url)"), and what is left without markdown.
 * "[https://github.com/o/backend/pull/69](…) · The tests do not cover it" →
 * { link: { href, label: "backend #69" }, text: "The tests do not cover it" }.
 */
export function leadOf(body: string): { link: { href: string; label: string } | null; text: string } {
  const line = body.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ?? "";
  const url = /\]\((https?:\/\/[^)\s]+)\)/.exec(line)?.[1] ?? /(https?:\/\/[^\s)]+)/.exec(line)?.[1] ?? null;
  const text = line
    .replace(/\[([^\]]*)\]\([^)]*\)/g, url ? "" : "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`]/g, "")
    .replace(/^[\s·:,-]+|[\s·:,-]+$/g, "")
    .replace(/\s{2,}/g, " ");
  return { link: url ? { href: url, label: shortLink(url) } : null, text };
}

/**
 * What a plain approval's body says about each option, from its bullets
 * ("- **start over**: fetch the PR again…"), and the body without them. An
 * option the body does not explain gets no note; a body with no such
 * bullets comes back whole.
 */
export function optionNotes(body: string, options: string[]): { notes: Record<string, string>; rest: string } {
  const notes: Record<string, string> = {};
  const wanted = new Map(options.map((o) => [o.toLowerCase(), o]));
  const kept: string[] = [];
  for (const line of body.split("\n")) {
    const m = /^\s*[-*]\s+\*\*([^*]+)\*\*\s*[:–—-]\s*(.+)$/.exec(line);
    const name = m ? wanted.get((m[1] ?? "").trim().toLowerCase()) : undefined;
    if (m && name !== undefined) notes[name] = (m[2] ?? "").trim();
    else kept.push(line);
  }
  const rest = kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { notes, rest };
}

/** How many of `times` fall in each of the last `hours` hours up to `now`, oldest first. */
export function hourBins(times: number[], now: number, hours = 24): number[] {
  const bins: number[] = Array.from({ length: hours }, () => 0);
  for (const t of times) {
    const back = Math.floor((now - t) / 3_600_000);
    if (back >= 0 && back < hours) bins[hours - 1 - back] = (bins[hours - 1 - back] ?? 0) + 1;
  }
  return bins;
}

/**
 * A decision's body for under its row: without the opening link line (the row
 * shows it already) and without a closing "Or:" that led into the option
 * bullets, now that the options are cards.
 */
export function decisionIntro(rest: string): string {
  const paras = rest.split(/\n\s*\n/);
  const first = paras[0]?.trim() ?? "";
  const body = leadOf(first).link && !first.includes("\n") ? paras.slice(1) : paras;
  return body
    .join("\n\n")
    .replace(/\s*\bOr:\s*$/, "")
    .trim();
}
