import type { ReactNode } from "react";
import type { RoutineDetail, Visit } from "./api.ts";
import { duration } from "./names.ts";
import { asked, type Asked } from "./story.ts";
import { Now, PathStrip, useStory } from "./storyview.tsx";
import { Card } from "./ui.tsx";
import { Value } from "./value.tsx";
import type { StoryCtx } from "./visitcard.tsx";

/**
 * The first tab of a routine's page: the run in a few lines (where it is and
 * why, how it got there, what it amounted to), what needs you now, and every
 * point where it asked a person something, with the answer. The story and the
 * raw data are the other two tabs; `jump` opens the story at a visit.
 */

const KIND: Record<string, string> = { approval: "decision", input: "questions", review: "review", failure: "failure" };

function Facts({ d, list }: { d: RoutineDetail; list: Visit[] }) {
  const r = d.routine;
  const end = r.status === "done" || r.status === "cancelled" ? r.updatedAt : Date.now();
  const states = new Set(list.map((v) => v.state));
  const repeats = list.length - states.size;
  const errors = list.reduce((n, v) => n + v.history.filter((h) => h.kind === "error").length, 0);
  const asks = list.reduce((n, v) => n + v.attention.filter((a) => a.kind !== "failure").length, 0);
  const facts: ReactNode[] = [
    `${r.status === "active" ? "running for" : "took"} ${duration(end - r.createdAt)}`,
    `${String(list.length)} ${list.length === 1 ? "visit" : "visits"} to ${String(states.size)} ${states.size === 1 ? "state" : "states"}${repeats ? `, ${String(repeats)} of them repeats` : ""}`,
    `${String(d.sessions.length)} agent ${d.sessions.length === 1 ? "session" : "sessions"}`,
    ...(d.children.length ? [`${String(d.children.length)} child ${d.children.length === 1 ? "routine" : "routines"}`] : []),
    `${String(asks)} ${asks === 1 ? "question" : "questions"} to you`,
    ...(errors ? [<span key="e" className="text-bad">{errors} {errors === 1 ? "error" : "errors"}</span>] : []),
  ];
  return (
    <p className="overview-facts text-xs text-muted">
      {facts.map((f, i) => (
        <span key={i}>{f}</span>
      ))}
    </p>
  );
}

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
  return (
    <li className={`overview-point ${open ? "overview-point-open" : ""}`}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="value-chip">{KIND[p.item.kind] ?? p.item.kind}</span>
        <strong>{p.item.title}</strong>
        <span className="text-xs text-muted">
          in{" "}
          <button className="linkish" onClick={() => c.jump(p.v.visit)}>
            #{p.v.visit} {c.title(p.v.state)}
          </button>
          {" · "}
          {duration(Date.now() - p.at)} ago
        </span>
      </div>
      {open ? (
        <div className="text-sm">
          <strong className="text-warn">Waiting for you</strong>
          {p.item.options.length > 0 && p.item.kind !== "input" && <span className="text-muted"> ({p.item.options.join(" / ")})</span>}{" "}
          <a href="#needs-you" onClick={(e) => (e.preventDefault(), document.getElementById("needs-you")?.scrollIntoView({ behavior: "smooth" }))}>
            answer above
          </a>
        </div>
      ) : (
        <div className="text-sm">
          <span className="text-muted">Answer: </span>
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
    </li>
  );
}

/** `needsYou`: the open questions' cards; `jump`: open the story at a visit. */
export function Overview({ d, needsYou, jump }: { d: RoutineDetail; needsYou: ReactNode; jump: (visit: number) => void }) {
  const { list, loaded, error, c, stops, current } = useStory(d, jump);
  if (error) return <p className="error">{error}</p>;
  if (!loaded) return <p className="muted">Loading…</p>;
  const r = d.routine;
  const ps = points(list);
  return (
    <>
      <div className="overview-short">
        <Now d={d} v={current} c={c} />
        <Facts d={d} list={list} />
        <PathStrip stops={stops} title={(s) => c.title(s)} jump={jump} failed={r.status === "failed"} />
      </div>
      {needsYou}
      <Card title="Where it asked you" right={<span className="text-xs text-muted">decisions, questions and reviews, oldest first</span>}>
        {ps.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted">It has not asked anyone anything{r.status === "active" ? " yet" : ""}.</p>
        ) : (
          <ol className="overview-points">
            {ps.map((p) => (
              <PointRow key={p.item.id} p={p} c={c} />
            ))}
          </ol>
        )}
      </Card>
    </>
  );
}
