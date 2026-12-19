import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { progressText, type Attention, type Json, type RoutineDetail, type Visit } from "./api.ts";
import { OpenButton } from "./inspect.tsx";
import { duration } from "./names.ts";
import { to } from "./route.ts";
import { contractOf, fieldHistory, pathStops, startedChildren, type FieldStep, type Stop } from "./story.ts";
import { Card, useLive } from "./ui.tsx";
import { Value } from "./value.tsx";
import { Came, Child, VisitCard, type StoryCtx } from "./visitcard.tsx";
import { waitLabel } from "./waits.ts";

/**
 * The routine's run as a story, the default view of its page: where it went
 * (the path), where it is and what it waits on (now), each visit as a card, and
 * where each data field's value came from.
 */

export function PathStrip({ stops, title, jump, failed }: { stops: Stop[]; title: (s: string) => string; jump: (visit: number) => void; failed: boolean }) {
  const strip = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = strip.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [stops.length]);
  return (
    <ol ref={strip} className="story-path" aria-label="the states it went through">
      {stops.map((s, i) => (
        <li key={s.visit}>
          {i > 0 && <span className={`story-arrow ${s.again ? "text-warn" : ""}`}>{s.again ? "↺" : "→"}</span>}
          <button
            className={`story-stop ${s.current ? (failed ? "story-stop-failed" : "story-stop-current") : ""}`}
            onClick={() => jump(s.visit)}
            title={`visit #${String(s.visit)}${s.nth > 1 ? `, ${String(s.nth)} times here` : ""}`}
          >
            {title(s.state)}
            {s.nth > 1 && <sup className="text-warn"> ×{s.nth}</sup>}
          </button>
        </li>
      ))}
    </ol>
  );
}

const str = (v: Json, k: string): string => {
  const x = v && typeof v === "object" && !Array.isArray(v) ? v[k] : undefined;
  return typeof x === "string" ? x : "";
};

/** One thing the current visit waits on, in a sentence, with where to act on it. */
function Waiting({ w, d, attention }: { w: Visit["waits"][number]; d: RoutineDetail; attention: Attention | undefined }) {
  const title = (s: string) => d.workflow?.states.find((x) => x.name === s)?.title ?? s;
  if (attention) {
    const href = attention.kind === "input" ? to(`/answer/${attention.id}`) : attention.kind === "review" ? to(`/review/${attention.id}`) : null;
    return (
      <li>
        <strong className="text-warn">Waiting for you</strong> to {attention.kind === "input" ? "answer" : attention.kind === "review" ? "review" : "decide"}: <strong>{attention.title}</strong>
        {attention.options.length > 0 && attention.kind !== "input" && <span className="text-muted"> ({attention.options.join(" / ")})</span>}{" "}
        {href ? (
          <a href={href}>open it</a>
        ) : (
          <a href="#needs-you" onClick={(e) => (e.preventDefault(), document.getElementById("needs-you")?.scrollIntoView({ behavior: "smooth" }))}>
            decide below
          </a>
        )}
        {attention.body && (
          <div className="story-quote">
            <Value v={attention.body} />
          </div>
        )}
      </li>
    );
  }
  if (w.kind === "routine") {
    const id = str(w.spec, "routineId");
    const child = d.children.find((c) => c.id === id);
    return (
      <li>
        Waiting for the routine <a href={to(`/routines/${id}`)}>{child?.title ?? id}</a>
        {child && (
          <span className="text-muted">
            {" "}
            ({child.status}, in {child.stateTitle}
            {child.waiting.length ? `, waiting on ${child.waiting.map(waitLabel).join(", ")}` : ""})
          </span>
        )}
      </li>
    );
  }
  if (w.kind === "session") {
    const s = d.sessions.find((x) => x.id === str(w.spec, "sessionId"));
    return (
      <li>
        Waiting for the agent <strong>{s?.tags["role"] ?? s?.description ?? "session"}</strong> to finish{s ? <span className="text-muted"> ({s.status}, started {duration(Date.now() - s.startedAt)} ago)</span> : null}{" "}
        {s && <OpenButton what={{ kind: "session", id: s.id, tab: "transcript" }} label="transcript" />}
      </li>
    );
  }
  if (w.kind === "hold") {
    return (
      <li>
        <strong className="text-warn">Paused</strong> before moving {title(str(w.spec, "from"))} → {title(str(w.spec, "to"))} (step mode or a breakpoint): continue it from the state machine view
      </li>
    );
  }
  return (
    <li>
      Waiting for {waitLabel({ id: w.id, kind: w.kind, spec: w.spec, dueAt: null, progress: w.progress, since: w.createdAt })}
      <span className="text-muted"> · since {duration(Date.now() - w.createdAt)}</span>
    </li>
  );
}

/** Where the routine is and why, in plain words. */
export function Now({ d, v, c }: { d: RoutineDetail; v: Visit | undefined; c: StoryCtx }) {
  const r = d.routine;
  const pending = v?.waits.filter((w) => w.status === "pending" && !w.key.startsWith("__on/")) ?? [];
  const lead =
    r.status === "done" ? "Finished in" : r.status === "cancelled" ? "Cancelled in" : r.status === "failed" ? "Failed in" : pending.length ? "Stopped in" : "Working in";
  const since = v ? (v.leftAt ?? v.endedAt ?? Date.now()) - v.enteredAt : null;
  return (
    <div className={`story-now ${r.status === "failed" ? "story-now-bad" : pending.some((w) => d.attention.some((a) => a.waitId === w.id && a.status === "open")) ? "story-now-warn" : ""}`}>
      <div className="text-base">
        {lead} <strong>{r.stateTitle}</strong>
        {since !== null && r.status !== "done" && r.status !== "cancelled" && <span className="text-muted"> for {duration(since)}</span>}
        {progressText(r.progress) && <span className="progress-tag ml-2">{progressText(r.progress)}</span>}
      </div>
      {v && (
        <div className="text-sm">
          <span className="text-muted">Why here: </span>
          <Came v={v} c={c} />
        </div>
      )}
      {r.status === "failed" && r.error && <pre className="error text-xs">{r.error}</pre>}
      {v && startedChildren(v).length > 0 && (
        <div className="text-sm">
          <span className="text-muted">Started here:</span>
          <ul className="story-list mt-1">
            {startedChildren(v).map((id) => (
              <Child key={id} id={id} c={c} v={v} />
            ))}
          </ul>
        </div>
      )}
      {pending.length > 0 && (
        <ul className="story-list text-sm">
          {pending.map((w) => (
            <Waiting key={w.id} w={w} d={d} attention={d.attention.find((a) => a.waitId === w.id && a.status === "open")} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** Every field of the data now, with the visit that last wrote it, and its whole trail on demand. */
function Origins({ data, history, c }: { data: Json; history: Map<string, FieldStep[]>; c: StoryCtx }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const fields = Object.entries(data);
  if (fields.length === 0) return null;
  return (
    <Card title="Where the data came from" right={<span className="text-xs text-muted">the visit that last wrote each field</span>}>
      <ul className="story-origins">
        {fields.map(([k, value]) => {
          const steps = history.get(k) ?? [];
          const last = steps[steps.length - 1];
          return (
            <li key={k}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-mono text-xs font-semibold">{k}</span>
                <span className="text-xs text-muted">
                  {last === undefined ? "origin unknown" : last.visit === 0 ? "set at the start" : "last written in "}
                  {last && last.visit > 0 && (
                    <button className="linkish" onClick={() => c.jump(last.visit)}>
                      #{last.visit} {c.title(last.state)}
                    </button>
                  )}
                </span>
                {steps.length > 1 && (
                  <button className="linkish" onClick={() => setOpen(open === k ? null : k)}>
                    {open === k ? "hide" : `${String(steps.length)} writes`}
                  </button>
                )}
              </div>
              {open === k && (
                <ol className="story-trail">
                  {steps.map((s, i) => (
                    <li key={i}>
                      {s.visit === 0 ? <span className="text-muted">at the start</span> : <button className="linkish" onClick={() => c.jump(s.visit)}>#{s.visit} {c.title(s.state)}</button>}{" "}
                      <span className="text-muted">{s.kind === "start" ? "" : s.kind}</span>
                      <div className="story-value"><Value v={s.value} depth={1} /></div>
                    </li>
                  ))}
                </ol>
              )}
              <div className="story-value">
                <Value v={value} depth={1} />
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** The visits and the story's context, shared by the overview and the story. `jump` goes to a visit's card. */
export function useStory(d: RoutineDetail, jump: (visit: number) => void) {
  const r = d.routine;
  const visits = useLive<Visit[]>(`/api/routines/${r.id}/visits`);
  const list = useMemo(() => visits.data ?? [], [visits.data]);
  const titles = useMemo(() => new Map(d.workflow?.states.map((s) => [s.name, s.title])), [d.workflow]);
  const history = useMemo(() => fieldHistory(list, r.data), [list, r.data]);
  const c: StoryCtx = {
    title: (s) => (s === null ? "—" : (titles.get(s) ?? s)),
    contract: (s) => contractOf(d.workflow, s),
    children: new Map(d.children.map((x) => [x.id, x])),
    history,
    jump,
    now: r.data,
  };
  return { list, loaded: visits.data !== undefined, error: visits.error, c, stops: pathStops(list), current: list.find((v) => v.current) };
}

/** `needsYou`: the open questions' cards, shown right below where it is now. `goto`: a visit to scroll to once loaded (from the overview). */
export function Story({ d, needsYou, goto }: { d: RoutineDetail; needsYou: ReactNode; goto?: number | null }) {
  const r = d.routine;
  const [flash, setFlash] = useState<number | null>(null);
  const jump = (visit: number) => {
    document.getElementById(`visit-${String(visit)}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    setFlash(visit);
    setTimeout(() => setFlash((f) => (f === visit ? null : f)), 1600);
  };
  const { list, loaded, error, c, stops, current } = useStory(d, jump);
  useEffect(() => {
    // From the overview, or a link to one visit (`…/routines/<id>?view=story&visit=4`, an ask's source).
    const linked = Number(new URLSearchParams(location.hash.split("?")[1] ?? "").get("visit"));
    const to = goto ?? (Number.isInteger(linked) && linked > 0 ? linked : null);
    if (loaded && to) requestAnimationFrame(() => jump(to));
    // Only when asked to go somewhere, or once the visits arrive.
  }, [loaded, goto]);
  if (error) return <p className="error">{error}</p>;
  if (!loaded) return <p className="muted">Loading the story…</p>;
  return (
    <>
      <PathStrip stops={stops} title={(s) => c.title(s)} jump={jump} failed={r.status === "failed"} />
      <Now d={d} v={current} c={c} />
      {needsYou}
      <div className="story-visits">
        {list.map((v, i) => (
          <VisitCard key={v.visit} v={v} c={c} nth={stops[i]?.nth ?? 1} flash={flash === v.visit} />
        ))}
      </div>
      <Origins data={r.data} history={c.history} c={c} />
    </>
  );
}
