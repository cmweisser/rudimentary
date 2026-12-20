import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { JsonCode, Md } from "./rich.tsx";
import { waitLabel } from "./waits.ts";
import { decisionCard } from "./decisions.ts";
import { DecisionView } from "./decide.tsx";
import {
  api,
  type About,
  type Attention,
  type Build,
  type JobsView,
  type Json,
  type JsonSchema,
  type Overview,
  type Pool,
  type ReviewSpec,
  type Routine,
  type RoutineDetail,
  progressText,
  type Session,
  type SpacesView,
} from "./api.ts";
import { AskLink, AskPage, AskThread, useAskEnabled } from "./ask.tsx";
import { ChangePanel } from "./change.tsx";
import { JobsPage, TopicPage, TopicsPage, WorkflowPage, WorkflowsPage } from "./catalog.tsx";
import { EventsPage } from "./events.tsx";
import { answerKey, clearDraft, pruneAnswerDrafts } from "./drafts.ts";
import { JsonForm } from "./forms.tsx";
import { InspectProvider, JsonValue, TranscriptView, useInspect } from "./inspect.tsx";
import { Journey } from "./journey.tsx";
import { Overview as RoutineOverview } from "./overview.tsx";
import { Story } from "./storyview.tsx";
import { PoolsTable } from "./pools.tsx";
import { ReviewPage } from "./review.tsx";
import { SchemaView } from "./schema.tsx";
import { ago, Badge, Card, Copy, copyText, Disclosure, FoldCard, Menu, StateBadge, useAction, useLive } from "./ui.tsx";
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

/** An attention item's title: a link to its routine when it has one. */
function Title({ text, routineId }: { text: string; routineId: string | undefined }) {
  return <strong>{routineId ? <a className="title-link" href={to(`/routines/${routineId}`)}>{text}</a> : text}</strong>;
}

function ApprovalItem({ item }: { item: Attention }) {
  const card = decisionCard(item.spec);
  return card ? (
    <article className="attention">
      <Head item={item} kind="approval" label="decide" />
      <DecisionView card={card} itemId={item.id} routineId={item.routineId} />
    </article>
  ) : (
    <PlainApproval item={item} />
  );
}

/** An approval without a card (`wait.approval`): its body, and its options as buttons. */
function PlainApproval({ item }: { item: Attention }) {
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
          <Md>{item.body}</Md>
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
        storageKey={answerKey(item.id)}
        onSubmit={(values) =>
          run(async () => {
            await api(`/api/attention/${item.id}/resolve`, { values });
            // Only once the answers are in: a failed send keeps them for another try.
            clearDraft(answerKey(item.id));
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
  // Unscoped, this is every open item: saved answers for anything else are stale.
  useEffect(() => {
    if (data) pruneAnswerDrafts(data.items.map((i) => i.id));
  }, [data]);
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
                <Md>{item.body}</Md>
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
        <Md>{item.body}</Md>
      </div>
      <div className="row">
        <button disabled={busy} className="primary" onClick={() => run(() => api(`/api/routines/${id}/retry`, {}))}>
          retry
        </button>
        <button
          disabled={busy}
          title="enter the state anew: a new visit, nothing reused, its agents start afresh (retry keeps the visit's steps, so a failed agent session is the same one again)"
          onClick={() => run(() => api(`/api/routines/${id}/rerun`, {}))}
        >
          run again from scratch
        </button>
        <button disabled={busy} onClick={() => run(() => api(`/api/routines/${id}/cancel`, {}))}>
          cancel routine
        </button>
        {error && <span className="error">{error}</span>}
      </div>
    </article>
  );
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

/** A routine's agent sessions; each row's actions in one menu, the transcript opened below the table. */
function SessionsCard({ sessions }: { sessions: Session[] }) {
  const inspect = useInspect();
  const [takeOver, takeError, takeBusy] = useAction();
  const [transcriptOf, setTranscriptOf] = useState<string | null>(null);
  return (
    <Card title="Agent sessions">
      <table>
        <tbody>
          {sessions.map((s) => (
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
              <td className="muted small whitespace-nowrap">{ago(s.startedAt)}</td>
              <td className="text-right">
                <Menu
                  items={[
                    inspect && { label: "prompt", onSelect: () => inspect.open({ kind: "session", id: s.id, tab: "prompt" }) },
                    { label: transcriptOf === s.id ? "hide transcript" : "transcript", onSelect: () => setTranscriptOf(transcriptOf === s.id ? null : s.id) },
                    s.status === "ended" && {
                      label: "take over",
                      disabled: takeBusy || sessions.some((x) => x.status !== "ended"),
                      title: "continue this conversation in an interactive session (a tmux window), then send the turn signal to hand back",
                      onSelect: () => takeOver(() => api(`/api/sessions/${s.id}/takeover`, {})),
                    },
                    s.attachHint !== null && {
                      label: s.status === "ended" ? "copy resume command" : "copy attach command",
                      title: s.attachHint,
                      onSelect: () => void copyText(s.attachHint ?? ""),
                    },
                  ]}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {takeError && <p className="error">{takeError}</p>}
      {transcriptOf && <TranscriptView sessionId={transcriptOf} live={sessions.find((s) => s.id === transcriptOf)?.status !== "ended"} />}
    </Card>
  );
}

type View = "overview" | "story" | "details";
const VIEWS: [View, string, string][] = [
  ["overview", "overview", "where it is and why, and every time it asked you something"],
  ["story", "story", "each visit: why it came, what its agents did, what it decided, what it changed"],
  ["details", "state machine & raw data", "the state machine, history, sessions, input, data and journal as they are"],
];
/** The tab in the page's URL (`?view=story`), so a link opens the same tab. */
function viewInUrl(): View {
  const q = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const v = q.get("view");
  // A link to one visit opens the story there.
  return v === "story" || v === "details" ? v : q.get("visit") ? "story" : "overview";
}
function keepView(v: View) {
  const [base = "", rest = ""] = location.hash.split("?");
  const q = new URLSearchParams(rest);
  if (v === "overview") q.delete("view");
  else q.set("view", v);
  const next = q.size ? `${base}?${q.toString()}` : base;
  if (next !== location.hash) history.replaceState(null, "", next || "#");
}

function RoutinePage({ id }: { id: string }) {
  const { data, error } = useLive<RoutineDetail>(`/api/routines/${id}`);
  const [view, setView] = useState<View>(viewInUrl);
  const [goto, setGoto] = useState<number | null>(null);
  const show = (v: View) => {
    setView(v);
    keepView(v);
  };
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const r = data.routine;
  const titles = new Map(data.workflow?.states.map((x) => [x.name, x.title]));
  const stateTitle = (x: string | null) => (x === null ? "—" : (titles.get(x) ?? x));
  const open = data.attention.filter((a) => a.status === "open");
  const needsYou = open.map((a, i) => (
    <Card key={a.id} title="Needs you" {...(i === 0 ? { id: "needs-you" } : {})}>
      {a.kind === "input" ? (
        <article className="attention">
          <Head item={{ ...a, routine: r }} kind="approval" label="questions" />
          {a.body && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted">context</summary>
              <div className="markdown mt-2">
                <Md>{a.body}</Md>
              </div>
            </details>
          )}
          <InputForm item={{ ...a, routine: r }} pad={false} />
        </article>
      ) : (
        <AttentionView item={{ ...a, routine: r }} />
      )}
    </Card>
  ));
  return (
    <InspectProvider routineId={r.id} sessions={data.sessions} stateTitle={stateTitle}>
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
        <div className="flex flex-wrap items-end gap-x-3 gap-y-1">
          <div className="view-switch" role="tablist" aria-label="view">
            {VIEWS.map(([v, label, hint]) => (
              <button key={v} role="tab" aria-selected={view === v} className={view === v ? "on" : ""} onClick={() => show(v)} title={hint}>
                {label}
              </button>
            ))}
          </div>
          {r.workflow === "ask" ? (
            <a className="button" href={to(`/ask/${r.id}`)}>
              open the conversation
            </a>
          ) : (
            <AskLink context={{ routineId: r.id, workflow: r.workflow, state: r.state, visit: r.visit }} label="ask why" />
          )}
        </div>
      </div>

      {view === "overview" ? (
        <RoutineOverview
          d={data}
          needsYou={
            r.workflow === "change" ? (
              <>
                {needsYou}
                <ChangePanel d={data} />
              </>
            ) : (
              needsYou
            )
          }
          jump={(visit: number) => {
            show("story");
            setGoto(visit);
          }}
        />
      ) : view === "story" ? (
        <Story d={data} needsYou={needsYou} goto={goto} />
      ) : (
        <>
          <Journey wf={data.workflow} routine={r} history={data.history} />

          {needsYou}

          {data.children.length > 0 && (
            <Card title="Started by this routine">
              <RoutineTable routines={data.children} />
            </Card>
          )}

          {data.sessions.length > 0 && <SessionsCard sessions={data.sessions} />}

          <div className="grid2">
            <Card title="Input">
              <JsonCode value={r.input} />
              {data.workflow && (
                <div className="pad-y">
                  <Disclosure summary={<span className="small">input schema</span>}>
                    <SchemaView schema={data.workflow.input} />
                  </Disclosure>
                </div>
              )}
            </Card>
            <FoldCard title="Data" summary={dataSummary(r.data)}>
              <JsonCode value={r.data} elide={200} />
              {data.workflow?.data && (
                <div className="pad-y">
                  <Disclosure summary={<span className="small">data schema</span>}>
                    <SchemaView schema={data.workflow.data} />
                  </Disclosure>
                </div>
              )}
            </FoldCard>
          </div>

          {data.journal.length > 0 && (
            <Card title={`Journal (visit ${r.visit})`}>
              <table>
                <tbody>
                  {data.journal.map((j) => (
                    <tr key={j.key}>
                      <td className="mono small">{j.key}</td>
                      <td className="min-w-0">
                        <JsonValue v={j.result} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
        </>
      )}
    </InspectProvider>
  );
}

/** What a closed Data card holds: its fields and size. */
function dataSummary(data: Json): string {
  const size = JSON.stringify(data).length;
  const kb = size < 1024 ? `${String(size)} B` : `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  const fields = data !== null && typeof data === "object" && !Array.isArray(data) ? `${String(Object.keys(data).length)} fields · ` : "";
  return fields + kb;
}

/** The commits the server runs, short, so you can tell whether an update is live; the details on hover. */
function Running() {
  const about = useLive<About | null>("/api/about").data;
  if (!about) return null;
  const builds = [about.rudimentary, ...(about.config ? [about.config] : [])];
  const short = (b: Build) => `${b.sha ? b.sha.slice(0, 7) : `v${b.version ?? "?"}`}${b.dirty ? "+" : ""}`;
  const shown = builds.filter((b) => b.sha || b.version);
  if (shown.length === 0) return null;
  const detail = (b: Build) =>
    [b.name, b.version && `v${b.version}`, b.sha && `@ ${b.sha}`, b.date && `(${new Date(b.date).toLocaleString()})`, b.dirty && "with uncommitted changes", !b.sha && !b.version && "not in git"]
      .filter(Boolean)
      .join(" ");
  return (
    <div className="running mono" title={[...builds.map(detail), `running since ${new Date(about.startedAt).toLocaleString()}`].join("\n")}>
      {shown.map((b) => (
        <span key={b.name}>
          {b.name} {short(b)}
        </span>
      ))}
    </div>
  );
}

function App() {
  const route = useRoute();
  const [, page, arg] = route;
  const spaces = useLive<SpacesView>("/api/spaces").data;
  const current = currentSpace();
  const configured = spaces?.spaces.find((x) => x.name === current);
  const tint = current === undefined ? undefined : spaceColor(current, configured?.color);
  const askEnabled = useAskEnabled();
  const nav = [
    ["", "Now"],
    ["routines", "Routines"],
    ["workflows", "Workflows"],
    ["jobs", "Jobs & triggers"],
    ["topics", "Topics"],
    ["events", "Events"],
    ["capacity", "Capacity"],
    ...(askEnabled ? ([["ask", "Ask"]] as const) : []),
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
        <Running />
      </nav>
      <main>
        <SpaceHead />
        {page === "routines" && name ? (
          <RoutinePage key={name} id={name} />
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
        ) : page === "ask" && name ? (
          <AskThread key={name} id={name} />
        ) : page === "ask" ? (
          <AskPage />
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
