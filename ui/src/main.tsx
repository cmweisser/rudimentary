import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import Markdown from "react-markdown";
import {
  api,
  type Attention,
  type JobsView,
  type Json,
  type JsonSchema,
  type Overview,
  type Pool,
  type ReviewSpec,
  type Routine,
  type RoutineDetail,
  type DocumentVersion,
  progressText,
  type Session,
  type SpacesView,
} from "./api.ts";
import { JobsPage, TopicPage, TopicsPage, WorkflowPage, WorkflowsPage } from "./catalog.tsx";
import { EventsPage } from "./events.tsx";
import { JsonForm } from "./forms.tsx";
import { Journey } from "./journey.tsx";
import { PoolsTable } from "./pools.tsx";
import { ReviewPage } from "./review.tsx";
import { SchemaView } from "./schema.tsx";
import { ago, Badge, Card, Copy, Disclosure, StateBadge, useAction, useLive } from "./ui.tsx";
import "@fontsource-variable/inter";
import "./style.css";
import { currentSpace, routeParts, spaceParam, to } from "./route.ts";
import { SpaceHead, SpaceSwitcher, SpaceTag, SpacesContext, SpacesTable, spaceColor, spaceStyle } from "./space.tsx";

/* ------------------------------------------------------------ plumbing */

function useRoute(): string[] {
  const [route, setRoute] = useState(() => [currentSpace() ?? "", ...routeParts()]);
  useEffect(() => {
    // The space is part of the hash too: a switch re-renders everything below App.
    const on = () => setRoute([currentSpace() ?? "", ...routeParts()]);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return route;
}

/* ---------------------------------------------------------- components */

function field(v: Json | undefined, key: string): string {
  const x = v && typeof v === "object" && !Array.isArray(v) ? v[key] : undefined;
  return typeof x === "string" ? x : "";
}

function waitLabel(w: Routine["waiting"][number]): string {
  const spec = (w.spec ?? {}) as Record<string, Json>;
  switch (w.kind) {
    case "approval":
      return "your decision";
    case "input":
      return "your answers";
    case "review":
      return "your review";
    case "routine":
      return `routine ${field(spec, "routineId")}`;
    case "slot": {
      const reason = field(w.progress ?? undefined, "reason");
      const pos = w.progress && typeof w.progress === "object" && !Array.isArray(w.progress) ? w.progress["position"] : undefined;
      return `a slot${typeof pos === "number" ? ` (#${String(pos)} in line)` : ""}${reason ? `: ${reason}` : ""}`;
    }
    case "manual":
      return "a manual move";
    case "timer":
      return `timer, ${ago(w.dueAt)}`;
    case "event": {
      return spec["topic"] === "routine.signal" ? `signal “${field(spec["where"], "name")}”` : `event ${field(spec, "topic")}`;
    }
    case "session":
      return "agent session to end";
    case "file":
      return `file ${field(spec, "path")}`;
    default:
      return w.kind;
  }
}

/** An attention item's title: a link to its routine when it has one. */
function Title({ text, routineId }: { text: string; routineId: string | undefined }) {
  return <strong>{routineId ? <a className="title-link" href={to(`/routines/${routineId}`)}>{text}</a> : text}</strong>;
}

function ApprovalItem({ item }: { item: Attention }) {
  const [comment, setComment] = useState("");
  const [run, error, busy] = useAction();
  return (
    <article className="attention">
      <div className="attention-head">
        <span className="kind kind-approval">review</span>
        <SpaceTag space={item.routine?.space} />
        <Title text={item.title} routineId={item.routine?.id} />
        {item.routine && (
          <a className="muted" href={to(`/routines/${item.routine.id}`)}>
            {item.routine.workflow} · {ago(item.createdAt)}
          </a>
        )}
      </div>
      {item.body && (
        <div className="markdown">
          <Markdown>{item.body}</Markdown>
        </div>
      )}
      <textarea placeholder="Comment (optional): passed back to the workflow" value={comment} onChange={(e) => setComment(e.target.value)} rows={2} />
      <div className="row">
        {item.options.map((o) => (
          <button key={o} disabled={busy} className={o.startsWith("approve") ? "primary" : ""} onClick={() => run(() => api(`/api/attention/${item.id}/resolve`, { decision: o, comment }))}>
            {o}
          </button>
        ))}
        {error && <span className="error">{error}</span>}
      </div>
    </article>
  );
}

function Head({ item, kind, label }: { item: Attention; kind: string; label: string }) {
  return (
    <div className="attention-head">
      <span className={`kind kind-${kind}`}>{label}</span>
      <SpaceTag space={item.routine?.space} />
      <Title text={item.title} routineId={item.routine?.id} />
      {item.routine && (
        <a className="muted" href={to(`/routines/${item.routine.id}`)}>
          {item.routine.title} · {ago(item.createdAt)}
        </a>
      )}
    </div>
  );
}

/** The questions themselves, with the context they came with: on the answer page and the routine's page. */
function InputForm({ item, onDone, pad = true }: { item: Attention; onDone?: () => void; pad?: boolean }) {
  const [run, error, busy] = useAction();
  const spec = (item.spec ?? {}) as { schema?: JsonSchema; initial?: Json };
  return (
    <>
      <JsonForm
        schema={spec.schema ?? {}}
        numbered
        pad={pad}
        {...(spec.initial === undefined || spec.initial === null ? {} : { initial: spec.initial })}
        submit="send answers"
        busy={busy}
        onSubmit={(values) =>
          run(async () => {
            await api(`/api/attention/${item.id}/resolve`, { values });
            onDone?.();
          })
        }
      />
      {error && <p className="error">{error}</p>}
    </>
  );
}

function questionCount(item: Attention): number {
  const spec = (item.spec ?? {}) as { schema?: JsonSchema };
  return Object.keys(spec.schema?.properties ?? {}).length;
}

/** On the dashboard: one line saying what is asked, and a way to the page that asks it. */
function InputItem({ item }: { item: Attention }) {
  const n = questionCount(item);
  // The first line of prose: not a heading, a bare link or a link line like "[url](url) · round 1".
  const firstLine =
    item.body
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !/^(#|https?:\/\/|\[|[-*] )/.test(l))
      ?.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") ?? "";
  return (
    <article className="attention">
      <Head item={item} kind="approval" label="questions" />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="min-w-0 flex-1 basis-60 text-sm text-muted [overflow-wrap:anywhere] line-clamp-2">{firstLine.replace(/[*_`]/g, "")}</span>
        <a className="button primary shrink-0" href={to(`/answer/${item.id}`)}>
          answer {n} question{n === 1 ? "" : "s"}
        </a>
      </div>
    </article>
  );
}

/** Where questions are answered: the context beside (or above) the form. */
function AnswerRoute({ id }: { id: string }) {
  const { data, error } = useLive<Overview["attention"]>("/api/attention");
  const [item, setItem] = useState<Attention | null>(null);
  const [sent, setSent] = useState(false);
  // On a phone the context would push the questions off screen: start it closed there.
  const [contextOpen] = useState(() => typeof matchMedia !== "function" || matchMedia("(min-width: 1024px)").matches);
  const found = data?.items.find((i) => i.id === id);
  // Hold the item while answering, so a refresh does not reset the form.
  useEffect(() => {
    if (found && !item) setItem(found);
  }, [found, item]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (sent)
    return (
      <p className="pad">
        Answers sent. <a href={to("/")}>Back to the dashboard</a>
      </p>
    );
  if (!item)
    return (
      <p className="pad">
        These questions have been answered or withdrawn. <a href={to("/")}>Back to the dashboard</a>
      </p>
    );
  const n = questionCount(item);
  return (
    <>
      <div className="page-head">
        <a href={to("/")} className="muted">
          ← dashboard
        </a>
        <h1>{item.title}</h1>
        {item.routine && (
          <div className="text-sm text-muted">
            <a href={to(`/routines/${item.routine.id}`)}>{item.routine.title}</a> · {item.routine.workflow} · asked {ago(item.createdAt)}
          </div>
        )}
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        {item.body && (
          <section className="card lg:sticky lg:top-16">
            <details open={contextOpen} className="group">
              <summary className="flex cursor-pointer list-none items-center justify-between border-b border-line px-3.5 py-2.5 text-sm font-semibold">
                Context
                <span className="text-xs font-normal text-muted group-open:hidden">show</span>
                <span className="hidden text-xs font-normal text-muted group-open:inline">hide</span>
              </summary>
              <div className="markdown m-3 max-h-[70vh] lg:max-h-[calc(100vh-9rem)]">
                <Markdown>{item.body}</Markdown>
              </div>
            </details>
          </section>
        )}
        <Card title={`${String(n)} question${n === 1 ? "" : "s"}`}>
          <InputForm item={item} onDone={() => setSent(true)} />
        </Card>
      </div>
    </>
  );
}

function ReviewItem({ item }: { item: Attention }) {
  const spec = item.spec as unknown as ReviewSpec;
  const prev = spec.previous;
  const answered = prev?.replies.length ?? 0;
  const asked = prev?.review?.threads.length ?? 0;
  return (
    <article className="attention">
      <Head item={item} kind="approval" label="review" />
      <div className="row">
        <span>
          {spec.document} <strong>v{spec.version}</strong>, {item.body.split("\n").length} lines
          {prev && (
            <span className="muted">
              {" "}
              · round {spec.version} · {answered} of {asked} earlier comments answered
            </span>
          )}
        </span>
        <span className="spacer" />
        <a className="button primary" href={to(`/review/${item.id}`)}>
          open review
        </a>
      </div>
    </article>
  );
}

function AttentionView({ item }: { item: Attention }) {
  switch (item.kind) {
    case "approval":
      return <ApprovalItem item={item} />;
    case "input":
      return <InputItem item={item} />;
    case "review":
      return <ReviewItem item={item} />;
    case "failure":
      return <FailureItem item={item} />;
  }
}

function ReviewRoute({ id }: { id: string }) {
  const { data, error } = useLive<Overview["attention"]>("/api/attention");
  const [item, setItem] = useState<Attention | null>(null);
  const found = data?.items.find((i) => i.id === id);
  // Keep the page stable while the reviewer works: take the item once, not on every refresh.
  useEffect(() => {
    if (found && !item) setItem(found);
  }, [found, item]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!item) return <p className="pad">This review has been answered or withdrawn. <a href={to("/")}>Back to the dashboard</a></p>;
  return <ReviewPage item={item} />;
}

function FailureItem({ item }: { item: Attention }) {
  const [run, error, busy] = useAction();
  const id = item.routineId ?? "";
  return (
    <article className="attention">
      <div className="attention-head">
        <span className="kind kind-failure">failed</span>
        <SpaceTag space={item.routine?.space} />
        <Title text={item.title} routineId={item.routineId ?? undefined} />
        <a className="muted" href={to(`/routines/${id}`)}>
          open · {ago(item.createdAt)}
        </a>
      </div>
      <div className="markdown">
        <Markdown>{item.body}</Markdown>
      </div>
      <div className="row">
        <button disabled={busy} className="primary" onClick={() => run(() => api(`/api/routines/${id}/retry`, {}))}>
          retry
        </button>
        <button disabled={busy} onClick={() => run(() => api(`/api/routines/${id}/cancel`, {}))}>
          cancel routine
        </button>
        {error && <span className="error">{error}</span>}
      </div>
    </article>
  );
}

/** A session's conversation, as its runner tells it; refreshed every few seconds while the session runs. */
function Transcript({ sessionId, live }: { sessionId: string; live: boolean }) {
  const [text, setText] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () =>
      api<{ text: string | null }>(`/api/sessions/${sessionId}/transcript`).then(
        (r) => {
          if (stop) return;
          setText(r.text);
          setError(null);
        },
        (e: unknown) => {
          if (!stop) setError(e instanceof Error ? e.message : String(e));
        },
      );
    void load();
    const timer = live ? setInterval(() => void load(), 4000) : undefined;
    return () => {
      stop = true;
      if (timer) clearInterval(timer);
    };
  }, [sessionId, live]);
  if (error) return <p className="error">{error}</p>;
  if (text === undefined) return <p className="muted">loading…</p>;
  if (text === null) return <p className="muted">No transcript yet.</p>;
  return <pre className="transcript">{text}</pre>;
}

function SessionItem({ s }: { s: Session & { routine: Routine | null } }) {
  return (
    <article className="attention">
      <div className="attention-head">
        <span className="kind kind-session">agent</span>
        <SpaceTag space={s.routine?.space} />
        <Title text={s.attention ?? ""} routineId={s.routine?.id} />
        {s.routine && (
          <a className="muted" href={to(`/routines/${s.routine.id}`)}>
            {s.routine.title} · {ago(s.attentionAt)}
          </a>
        )}
      </div>
      <div className="row">
        <span className="muted">{s.description} — switch to it:</span>
        {s.attachHint && <Copy text={s.attachHint} />}
      </div>
    </article>
  );
}

function RoutineTable({ routines }: { routines: Routine[] }) {
  if (routines.length === 0) return <p className="muted pad">Nothing here.</p>;
  return (
    <table className="stack">
      <thead>
        <tr>
          <th>Routine</th>
          <th>Workflow</th>
          <th>State</th>
          <th>Waiting on</th>
          <th>Updated</th>
        </tr>
      </thead>
      <tbody>
        {routines.map((r) => (
          <tr key={r.id} onClick={() => (location.hash = to(`/routines/${r.id}`))} className="clickable">
            <td>
              <div className="title">
                <SpaceTag space={r.space} /> {r.title}
              </div>
              <div className="muted mono small">
                {r.id}
                {r.key ? ` · ${r.key}` : ""}
              </div>
            </td>
            <td data-label="workflow">{r.workflow}</td>
            <td>
              <Badge status={r.status} /> <StateBadge name={r.state} title={r.stateTitle} />
              {progressText(r.progress) && <div><span className="progress-tag">{progressText(r.progress)}</span></div>}
              {r.error && <div className="error small">{r.error}</div>}
            </td>
            <td className="small" data-label="waiting on">
              {r.waiting.map((w) => waitLabel(w)).join(", ") || (r.status !== "active" ? "—" : r.error ? `retrying (attempt ${r.attempts + 1})` : "working")}
              {r.sessions.length > 0 && <div className="muted">{r.sessions.length} agent session(s)</div>}
            </td>
            <td className="muted small" data-label="updated">
              {ago(r.updatedAt)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/* --------------------------------------------------------------- pages */

/** A pool that matters right now: something waits for it, or it is used up. */
function busy(p: Pool): boolean {
  const full = (used: number, of: number | null) => of !== null && used >= of;
  return p.queued.length > 0 || full(p.held.length, p.effective.limit) || full(p.lastHour, p.effective.perHour) || full(p.lastDay, p.effective.perDay);
}

/** Only what is going on now: what needs you, what runs, and what is stuck or broken. */
/**
 * In a space, what is the space's and what is shared (global); across all
 * spaces, everything. Pools, jobs and triggers are filtered here, routines
 * and events by the API.
 */
function inView(x: { space: string | null }): boolean {
  const s = currentSpace();
  return s === undefined || x.space === null || x.space === (s === "global" ? null : s);
}

function Dashboard({ spaces }: { spaces: SpacesView | undefined }) {
  const { data, error } = useLive<Overview>(`/api/overview${spaceParam("?")}`);
  const pools = useLive<Pool[]>("/api/pools");
  const jobs = useLive<JobsView>("/api/jobs");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  // Across several spaces the overview shows each space's state, not a mixed list of everyone's routines.
  const overview = spaces !== undefined && spaces.spaces.length > 0 && currentSpace() === undefined ? spaces : undefined;
  const { items, sessions } = data.attention;
  const count = items.length + sessions.length;
  const order = ["review", "input", "approval"];
  const tight = pools.data?.filter(inView).filter(busy) ?? [];
  const broken = [
    ...(jobs.data?.jobs.filter(inView).filter((j) => j.lastError).map((j) => ({ what: `job ${j.local}`, space: j.space, error: j.lastError ?? "", at: j.lastAt })) ?? []),
    ...(jobs.data?.triggers.filter(inView).filter((t) => t.lastError).map((t) => ({ what: `trigger ${t.local}`, space: t.space, error: t.lastError ?? "", at: t.lastAt })) ?? []),
  ];
  const dayAgo = Date.now() - 86_400_000;
  const finishedToday = data.recent.filter((r) => r.updatedAt >= dayAgo).length;
  const nextPoll = jobs.data?.jobs.map((j) => j.nextAt).filter((n): n is number => n !== null).sort((a, b) => a - b)[0] ?? null;
  return (
    <>
      <div className="strip small">
        <span>
          <strong>{data.active.filter((r) => r.status === "active").length}</strong> running
        </span>
        {data.active.some((r) => r.status === "failed") && (
          <span className="error">
            <strong>{data.active.filter((r) => r.status === "failed").length}</strong> failed
          </span>
        )}
        {overview && (
          <span>
            in <strong>{overview.spaces.length}</strong> space{overview.spaces.length === 1 ? "" : "s"}
          </span>
        )}
        <a href={to("/routines")}>
          <strong>{finishedToday}</strong> finished in 24h
        </a>
        {nextPoll !== null && (
          <a href={to("/jobs")}>next job run {ago(nextPoll)}</a>
        )}
      </div>
      <Card title={<>Needs you {count > 0 && <span className="count">{count}</span>}</>}>
        {count === 0 && <p className="muted pad">Nothing is waiting for you.</p>}
        {items
          .filter((i) => i.kind !== "failure")
          .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.createdAt - b.createdAt)
          .map((i) => (
            <AttentionView key={i.id} item={i} />
          ))}
        {sessions.map((s) => <SessionItem key={s.id} s={s} />)}
        {items.filter((i) => i.kind === "failure").map((i) => <FailureItem key={i.id} item={i} />)}
      </Card>
      {overview ? (
        <Card title="Spaces" right={<span className="muted small">pick one to see its routines</span>}>
          <SpacesTable view={overview} />
        </Card>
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

function RoutinesPage() {
  const active = useLive<Routine[]>(`/api/routines?status=active,failed${spaceParam("&")}`);
  const done = useLive<Routine[]>(`/api/routines?status=done,cancelled&limit=100${spaceParam("&")}`);
  return (
    <>
      <Card title="Active">{active.data ? <RoutineTable routines={active.data} /> : <p className="muted pad">{active.error ?? "Loading…"}</p>}</Card>
      <Card title="Finished (last 100)">{done.data ? <RoutineTable routines={done.data} /> : <p className="muted pad">{done.error ?? "Loading…"}</p>}</Card>
    </>
  );
}

function CapacityPage() {
  const pools = useLive<Pool[]>("/api/pools");
  return (
    <Card title="Pools">
      {pools.error && <p className="error">{pools.error}</p>}
      {pools.data ? (
        pools.data.filter(inView).length ? (
          <PoolsTable pools={pools.data.filter(inView)} reload={pools.reload} />
        ) : (
          <p className="muted pad">No pools configured.</p>
        )
      ) : (
        <p className="muted pad">Loading…</p>
      )}
    </Card>
  );
}

function RoutinePage({ id }: { id: string }) {
  const { data, error } = useLive<RoutineDetail>(`/api/routines/${id}`);
  const [run, actionError, busy] = useAction();
  const [takeOver, takeError, takeBusy] = useAction();
  const [force, setForce] = useState("");
  const [doc, setDoc] = useState<{ name: string; version: number } | null>(null);
  const [transcriptOf, setTranscriptOf] = useState<string | null>(null);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const r = data.routine;
  const st = data.workflow?.states.find((s) => s.name === r.state);
  const open = r.status === "active" || r.status === "failed";
  const move = (to: string, forced: boolean) => run(() => api(`/api/routines/${id}/transition`, { to, force: forced }));
  return (
    <>
      <div className="page-head">
        <a href={to("/")} className="muted">
          ← dashboard
        </a>
        <h1>{r.title}</h1>
        <div className="row">
          <SpaceTag space={r.space} always />
          <Badge status={r.status} />
          <span>
            <a href={to(`/workflows/${encodeURIComponent(r.workflow)}`)}>{r.workflow}</a> · in <strong>{r.stateTitle}</strong> (visit {r.visit})
          </span>
          {progressText(r.progress) && <span className="progress-tag">{progressText(r.progress)}</span>}
          <span className="muted mono small">{r.id}</span>
          {r.key && <span className="muted mono small">key {r.key}</span>}
          {data.parent && (
            <span className="small">
              started by <a href={to(`/routines/${data.parent.id}`)}>{data.parent.title}</a>
            </span>
          )}
        </div>
        {r.error && <pre className="error">{r.error}</pre>}
      </div>

      <Journey wf={data.workflow} routine={r} history={data.history} />

      <Card title="Control">
        <div className="row">
          {open && st?.next.map((n) => (
            <button key={n} disabled={busy} onClick={() => move(n, false)}>
              move to {n}
            </button>
          ))}
          {r.status === "failed" && (
            <button className="primary" disabled={busy} onClick={() => run(() => api(`/api/routines/${id}/retry`, {}))}>
              retry {r.state}
            </button>
          )}
          {open && (
            <button disabled={busy} onClick={() => run(() => api(`/api/routines/${id}/cancel`, {}))}>
              cancel
            </button>
          )}
          <span className="spacer" />
          <select value={force} onChange={(e) => setForce(e.target.value)}>
            <option value="">force move to…</option>
            {data.workflow?.states.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </select>
          <button disabled={!force || busy} onClick={() => force && move(force, true)}>
            force
          </button>
        </div>
        {actionError && <p className="error">{actionError}</p>}
        {r.waiting.length > 0 && (
          <p>
            Waiting on: <strong>{r.waiting.map(waitLabel).join(", ")}</strong>
          </p>
        )}
        <div className="row">
          <span className="small">
            priority <strong>{r.priority}</strong>
          </span>
          {open && (
            <>
              <button className="ghost" disabled={busy} onClick={() => run(() => api(`/api/routines/${id}/priority`, { priority: r.priority + 1 }))}>
                raise
              </button>
              <button className="ghost" disabled={busy} onClick={() => run(() => api(`/api/routines/${id}/priority`, { priority: r.priority - 1 }))}>
                lower
              </button>
            </>
          )}
          {data.leases.length > 0 && <span className="small">holds {data.leases.map((l) => l.pool).join(", ")}</span>}
        </div>
      </Card>

      {data.attention
        .filter((a) => a.status === "open")
        .map((a) => (
          <Card key={a.id} title="Needs you">
            {a.kind === "input" ? (
              <article className="attention">
                <Head item={{ ...a, routine: r }} kind="approval" label="questions" />
                {a.body && (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-muted">context</summary>
                    <div className="markdown mt-2">
                      <Markdown>{a.body}</Markdown>
                    </div>
                  </details>
                )}
                <InputForm item={{ ...a, routine: r }} pad={false} />
              </article>
            ) : (
              <AttentionView item={{ ...a, routine: r }} />
            )}
          </Card>
        ))}

      {data.children.length > 0 && (
        <Card title="Started by this routine">
          <RoutineTable routines={data.children} />
        </Card>
      )}

      {data.documents.length > 0 && (
        <Card title="Artifacts">
          {byName(data.documents).map(([name, versions]) => (
            <div key={name} className="row">
              <span className="small">{name}</span>
              {versions.map((d) => (
                <button
                  key={d.version}
                  className={doc?.name === d.name && doc.version === d.version ? "primary" : "ghost"}
                  title={artifactTitle(d)}
                  onClick={() => setDoc(doc?.name === d.name && doc.version === d.version ? null : { name: d.name, version: d.version })}
                >
                  v{d.version}
                </button>
              ))}
            </div>
          ))}
          {doc && <ArtifactBody d={data.documents.find((d) => d.name === doc.name && d.version === doc.version)} />}
          {data.attention
            .filter((a) => a.kind === "review" && a.status === "resolved")
            .map((a) => {
              const resp = (a.response ?? {}) as { decision?: string; version?: number; threads?: unknown[] };
              return (
                <p key={a.id} className="small">
                  v{resp.version ?? "?"}: <strong>{resp.decision}</strong>, {resp.threads?.length ?? 0} comments
                </p>
              );
            })}
        </Card>
      )}

      {data.sessions.length > 0 && (
        <Card title="Agent sessions">
          <table>
            <tbody>
              {data.sessions.map((s) => (
                <tr key={s.id} className={transcriptOf === s.id ? "selected" : ""}>
                  <td>
                    {s.description}
                    {s.forkOf && <span className="muted small"> · fork</span>}
                  </td>
                  <td className="small">
                    <ModelLabel s={s} />
                  </td>
                  <td className="small">
                    <UsageLabel s={s} />
                  </td>
                  <td>
                    <Badge status={s.status} /> {s.exitCode !== null && <span className="muted">exit {s.exitCode}</span>}
                  </td>
                  <td>{s.attention ?? <span className="muted">{s.mode}</span>}</td>
                  <td>
                    <button className={transcriptOf === s.id ? "primary" : "ghost"} onClick={() => setTranscriptOf(transcriptOf === s.id ? null : s.id)}>
                      transcript
                    </button>
                  </td>
                  <td>
                    {s.status === "ended" && (
                      <button
                        className="ghost"
                        disabled={takeBusy || data.sessions.some((x) => x.status !== "ended")}
                        title="continue this conversation in an interactive session (a tmux window), then send the turn signal to hand back"
                        onClick={() => takeOver(() => api(`/api/sessions/${s.id}/takeover`, {}))}
                      >
                        take over
                      </button>
                    )}
                  </td>
                  <td title={s.status === "ended" ? "take over: resume this conversation in a terminal" : "follow it in a terminal"}>
                    {s.attachHint && <Copy text={s.attachHint} />}
                  </td>
                  <td className="muted small">{ago(s.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {takeError && <p className="error">{takeError}</p>}
          {transcriptOf && <Transcript sessionId={transcriptOf} live={data.sessions.find((s) => s.id === transcriptOf)?.status !== "ended"} />}
        </Card>
      )}

      <div className="grid2">
        <Card title="Input">
          <pre>{JSON.stringify(r.input, null, 2)}</pre>
          {data.workflow && (
            <div className="pad-y">
              <Disclosure summary={<span className="small">input schema</span>}>
                <SchemaView schema={data.workflow.input} />
              </Disclosure>
            </div>
          )}
        </Card>
        <Card title="Data">
          <pre>{JSON.stringify(r.data, null, 2)}</pre>
          {data.workflow?.data && (
            <div className="pad-y">
              <Disclosure summary={<span className="small">data schema</span>}>
                <SchemaView schema={data.workflow.data} />
              </Disclosure>
            </div>
          )}
        </Card>
      </div>

      {data.journal.length > 0 && (
        <Card title={`Journal (visit ${r.visit})`}>
          <table>
            <tbody>
              {data.journal.map((j) => (
                <tr key={j.key}>
                  <td className="mono small">{j.key}</td>
                  <td className="mono small truncate">{JSON.stringify(j.result)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </>
  );
}

function App() {
  const route = useRoute();
  const [, page, arg] = route;
  const spaces = useLive<SpacesView>("/api/spaces").data;
  const current = currentSpace();
  const configured = spaces?.spaces.find((x) => x.name === current);
  const tint = current === undefined ? undefined : spaceColor(current, configured?.color);
  const nav = [
    ["", "Now"],
    ["routines", "Routines"],
    ["workflows", "Workflows"],
    ["jobs", "Jobs & triggers"],
    ["topics", "Topics"],
    ["events", "Events"],
    ["capacity", "Capacity"],
  ] as const;
  const name = arg ? decodeURIComponent(arg) : undefined;
  return (
    <SpacesContext.Provider value={spaces}>
      <nav className={tint ? "in-space" : ""} style={tint ? spaceStyle(tint) : undefined}>
        <span className="brand">rudimentary</span>
        {spaces && spaces.spaces.length > 0 && <SpaceSwitcher view={spaces} />}
        {nav.map(([p, label]) => (
          <a key={p} href={to(`/${p}`)} className={(page ?? "") === p ? "active" : ""}>
            {label}
          </a>
        ))}
      </nav>
      <main>
        <SpaceHead />
        {page === "routines" && name ? (
          <RoutinePage id={name} />
        ) : page === "routines" ? (
          <RoutinesPage />
        ) : page === "review" && name ? (
          <ReviewRoute key={name} id={name} />
        ) : page === "answer" && name ? (
          <AnswerRoute id={name} />
        ) : page === "workflows" && name ? (
          <WorkflowPage name={name} />
        ) : page === "workflows" ? (
          <WorkflowsPage />
        ) : page === "topics" && name ? (
          <TopicPage name={name} />
        ) : page === "topics" ? (
          <TopicsPage />
        ) : page === "events" ? (
          <EventsPage />
        ) : page === "jobs" ? (
          <JobsPage />
        ) : page === "capacity" ? (
          <CapacityPage />
        ) : (
          <Dashboard spaces={spaces} />
        )}
      </main>
    </SpacesContext.Provider>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

/** The harness and model a session runs, with the one asked for when a fallback was used. */
function ModelLabel({ s }: { s: Session }) {
  const fellBack = s.modelRequested !== null && s.model !== null && s.model !== s.modelRequested;
  return (
    <span title={fellBack ? `asked for ${s.modelRequested ?? ""}, which was not available` : undefined}>
      {s.profile || <span className="muted">?</span>}
      {s.model !== null && <span className="muted"> · {s.model}</span>}
      {fellBack && <span className="warn"> (not {s.modelRequested})</span>}
    </span>
  );
}

/** 133437 → "133k". */
function tokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${String(Math.round(n / 1000))}k` : String(n);
}

/** What a session used: its last context, what it wrote, and a cost where the harness records one. */
function UsageLabel({ s }: { s: Session }) {
  const u = s.usage;
  if (!u) return null;
  const detail = [
    `${String(u.messages)} messages`,
    `context at the end: ${u.context.toLocaleString()} tokens`,
    `input ${u.input.toLocaleString()}, cache read ${u.cacheRead.toLocaleString()}, cache write ${u.cacheWrite.toLocaleString()}`,
    `output ${u.output.toLocaleString()}`,
    u.costUsd === null ? "no cost recorded by this harness" : `cost $${u.costUsd.toFixed(4)}`,
  ].join("\n");
  return (
    <span className="muted" title={detail}>
      ctx {tokens(u.context)} · out {tokens(u.output)}
      {u.costUsd !== null && <> · ${u.costUsd < 0.01 ? u.costUsd.toFixed(3) : u.costUsd.toFixed(2)}</>}
    </span>
  );
}

/** Who wrote an artifact version, and what it said about it. */
function artifactTitle(d: DocumentVersion): string {
  const meta = Object.entries(d.meta).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return [d.state === null ? null : `written in ${d.state} (visit ${String(d.visit)})`, new Date(d.createdAt).toLocaleString(), ...meta, `sha256 ${d.sha256.slice(0, 12)}`]
    .filter(Boolean)
    .join("\n");
}

function ArtifactBody({ d }: { d: DocumentVersion | undefined }) {
  if (!d) return null;
  const meta = Object.entries(d.meta).filter(([k]) => k !== "file");
  let json: unknown = undefined;
  if (/^\s*[[{]/.test(d.body)) {
    try {
      json = JSON.parse(d.body);
    } catch {
      json = undefined;
    }
  }
  return (
    <div className="pad-y">
      <p className="muted small">
        {d.name} v{d.version}
        {d.state !== null && <> · {d.state}</>}
        {meta.map(([k, v]) => (
          <span key={k}>
            {" "}
            · {k} {typeof v === "string" ? v : JSON.stringify(v)}
          </span>
        ))}
      </p>
      {json === undefined ? (
        <div className="markdown">
          <Markdown>{d.body}</Markdown>
        </div>
      ) : (
        <pre>{JSON.stringify(json, null, 2)}</pre>
      )}
    </div>
  );
}

/** Versions grouped by artifact name, in the order the names first appear. */
function byName(docs: DocumentVersion[]): [string, DocumentVersion[]][] {
  const out = new Map<string, DocumentVersion[]>();
  for (const d of docs) out.set(d.name, [...(out.get(d.name) ?? []), d]);
  return [...out];
}
