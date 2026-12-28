// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState, type ReactNode } from "react";
import type { RoutineDetail, Visit } from "./api.ts";
import { Age, Glyph } from "./glyph.tsx";
import { duration } from "./names.ts";
import { RoutineTable } from "./routinetable.tsx";
import { asked, type Asked } from "./story.ts";
import type { StoryState } from "./storyview.tsx";
import { to } from "./route.ts";
import { Card } from "./ui.tsx";
import { routineTone, type Tone } from "./vocab.ts";
import { Value } from "./value.tsx";
import type { StoryCtx } from "./visitcard.tsx";

/**
 * The Overview tab of a routine's page (where it is and how it went sit above
 * every tab): what needs you now, every earlier point where it asked a person
 * something with the answer, and the routines it started.
 */

const KIND: Record<string, string> = { approval: "decision", input: "questions", review: "review", failure: "failure" };

interface Point extends Asked {
  v: Visit;
  at: number;
  answeredAt: number | null;
}

function points(list: Visit[]): Point[] {
  return list
    .flatMap((v) =>
      asked(v).map((q) => ({
        ...q,
        v,
        at: q.item.createdAt,
        answeredAt: v.history.find((h) => h.kind === "log" && h.message.startsWith(`${q.item.title}: `))?.at ?? null,
      })),
    )
    .sort((a, b) => a.at - b.at);
}

function PointRow({ p, c }: { p: Point; c: StoryCtx }) {
  const open = p.item.status === "open";
  const answer = p.decision ?? (p.values !== null ? "answered" : p.item.status === "dismissed" ? "dismissed" : open ? null : "resolved");
  const tone = open ? "you" : answer === "dismissed" ? "off" : "ok";
  return (
    <li className="asked-row">
      <Glyph tone={tone} small title={open ? "waiting on you" : (answer ?? "")} />
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <strong className="font-medium">{p.item.title}</strong>
          <span className="text-xs text-muted">
            {KIND[p.item.kind] ?? p.item.kind} in{" "}
            <button className="linkish" onClick={() => c.jump(p.v.visit)}>
              #{p.v.visit} {c.title(p.v.state)}
            </button>
          </span>
        </div>
        {open ? (
          <div className="text-sm">
            <a href="#needs-you" onClick={(e) => (e.preventDefault(), document.getElementById("needs-you")?.scrollIntoView({ behavior: "smooth" }))}>
              waiting for you, above
            </a>
          </div>
        ) : (
          <div className="text-sm">
            <strong>{answer}</strong>
            {p.by && <span className="text-muted"> by {p.by}</span>}
            {p.answeredAt !== null && <span className="text-muted"> after {duration(p.answeredAt - p.at)}</span>}
            {p.comment && <div className="story-quote">{p.comment}</div>}
            {p.values !== null && p.decision === null && (
              <details className="text-xs">
                <summary className="cursor-pointer text-muted">the answers</summary>
                <div className="story-value">
                  <Value v={p.values} depth={1} />
                </div>
              </details>
            )}
          </div>
        )}
      </div>
      <Age at={p.at} />
    </li>
  );
}

const TONE_COLOR: Record<Tone, string> = { you: "var(--you)", run: "var(--run)", idle: "var(--idle)", ok: "var(--ok)", bad: "var(--bad)", off: "var(--line)" };

/** The routines it started: a square each in its tone (a click opens it), counts by tone, and the full table on demand when there are many. */
function Children({ d }: { d: RoutineDetail }) {
  const kids = d.children;
  const [all, setAll] = useState(kids.length <= 5);
  const counts = new Map<Tone, number>();
  for (const k of kids) counts.set(routineTone(k), (counts.get(routineTone(k)) ?? 0) + 1);
  const words: Record<Tone, string> = { you: "on you", run: "working", idle: "waiting", ok: "done", bad: "failed", off: "cancelled" };
  return (
    <Card title={`Started by this routine · ${String(kids.length)}`} right={kids.length > 5 && <button type="button" className="ghost" onClick={() => setAll(!all)}>{all ? "fold" : "show all"}</button>}>
      <div className="kids-strip">
        <span className="dots">
          {kids.map((k) => (
            <a key={k.id} href={to(`/routines/${k.id}`)} title={`${k.title} · ${k.stateTitle}`} style={{ ["--g" as string]: TONE_COLOR[routineTone(k)] }} />
          ))}
        </span>
        <span className="legend">
          {[...counts].map(([t, n]) => (
            <span key={t}>
              <i style={{ background: TONE_COLOR[t] }} />
              {n} {words[t]}
            </span>
          ))}
        </span>
      </div>
      {all && <RoutineTable routines={kids} />}
    </Card>
  );
}

/** `needsYou`: the open questions; `story`: the visits, for the earlier questions. */
export function Overview({ d, story, needsYou }: { d: RoutineDetail; story: StoryState; needsYou: ReactNode }) {
  const r = d.routine;
  const ps = points(story.list);
  return (
    <>
      {needsYou}
      <Card title="Asked before" right={<span className="text-xs text-muted">decisions, questions and reviews, oldest first</span>}>
        {ps.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted">It has not asked anyone anything{r.status === "active" ? " yet" : ""}.</p>
        ) : (
          <ol className="asked-list">
            {ps.map((p) => (
              <PointRow key={p.item.id} p={p} c={story.c} />
            ))}
          </ol>
        )}
      </Card>
      {d.children.length > 0 && <Children d={d} />}
    </>
  );
}
