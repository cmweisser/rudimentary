import { StrictMode, useCallback, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import Markdown from "react-markdown";
import {
  api,
  subscribe,
  type Attention,
  type EventRow,
  type JobsView,
  type Json,
  type JsonSchema,
  type Overview,
  type Routine,
  type RoutineDetail,
  type Session,
  type Workflow,
} from "./api.ts";
import "./style.css";

/* ------------------------------------------------------------ plumbing */

/** Fetch `path`, and fetch it again whenever the server reports a change. */
function useLive<T>(path: string): { data: T | undefined; error: string | null; reload: () => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    api<T>(path).then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e: unknown) => setError(String(e instanceof Error ? e.message : e)),
    );
  }, [path]);
  useEffect(() => {
    reload();
    return subscribe(reload);
  }, [reload]);
  return { data, error, reload };
}

function useRoute(): string[] {
  const read = () => location.hash.replace(/^#\/?/, "").split("?")[0]?.split("/").filter(Boolean) ?? [];
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return route;
}

function ago(t: number | null): string {
  if (t === null) return "—";
  const s = Math.round((Date.now() - t) / 1000);
  const abs = Math.abs(s);
  const txt = abs < 60 ? `${abs}s` : abs < 3600 ? `${Math.round(abs / 60)}m` : abs < 86400 ? `${Math.round(abs / 3600)}h` : `${Math.round(abs / 86400)}d`;
  return s >= 0 ? `${txt} ago` : `in ${txt}`;
}

function useAction(): [(fn: () => Promise<unknown>) => void, string | null, boolean] {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    fn()
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return [run, error, busy];
}

/* ---------------------------------------------------------- components */

function Badge({ status }: { status: string }) {
  return <span className={`badge badge-${status}`}>{status}</span>;
}

function Card({ title, children, right }: { title: ReactNode; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="card">
      <header>
        <h2>{title}</h2>
        {right}
      </header>
      {children}
    </section>
  );
}

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="ghost mono"
      title="Copy to clipboard"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        });
      }}
    >
      {done ? "copied" : text}
    </button>
  );
}

function field(v: Json | undefined, key: string): string {
  const x = v && typeof v === "object" && !Array.isArray(v) ? v[key] : undefined;
  return typeof x === "string" ? x : "";
}

function waitLabel(w: Routine["waiting"][number]): string {
  const spec = (w.spec ?? {}) as Record<string, Json>;
  switch (w.kind) {
    case "approval":
      return "your decision";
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

function ApprovalItem({ item }: { item: Attention }) {
  const [comment, setComment] = useState("");
  const [run, error, busy] = useAction();
  return (
    <article className="attention">
      <div className="attention-head">
        <span className="kind kind-approval">review</span>
        <strong>{item.title}</strong>
        {item.routine && (
          <a className="muted" href={`#/routines/${item.routine.id}`}>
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

function FailureItem({ item }: { item: Attention }) {
  const [run, error, busy] = useAction();
  const id = item.routineId ?? "";
  return (
    <article className="attention">
      <div className="attention-head">
        <span className="kind kind-failure">failed</span>
        <strong>{item.title}</strong>
        <a className="muted" href={`#/routines/${id}`}>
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

function SessionItem({ s }: { s: Session & { routine: Routine | null } }) {
  return (
    <article className="attention">
      <div className="attention-head">
        <span className="kind kind-session">agent</span>
        <strong>{s.attention}</strong>
        {s.routine && (
          <a className="muted" href={`#/routines/${s.routine.id}`}>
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
    <table>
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
          <tr key={r.id} onClick={() => (location.hash = `#/routines/${r.id}`)} className="clickable">
            <td>
              <div className="title">{r.title}</div>
              <div className="muted mono small">
                {r.id}
                {r.key ? ` · ${r.key}` : ""}
              </div>
            </td>
            <td>{r.workflow}</td>
            <td>
              <Badge status={r.status} /> {r.stateTitle}
              {r.error && <div className="error small">{r.error}</div>}
            </td>
            <td className="small">
              {r.waiting.map((w) => waitLabel(w)).join(", ") || (r.status !== "active" ? "—" : r.error ? `retrying (attempt ${r.attempts + 1})` : "working")}
              {r.sessions.length > 0 && <div className="muted">{r.sessions.length} agent session(s)</div>}
            </td>
            <td className="muted small">{ago(r.updatedAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/* --------------------------------------------------------------- pages */

function Dashboard() {
  const { data, error } = useLive<Overview>("/api/overview");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const { items, sessions } = data.attention;
  const count = items.length + sessions.length;
  return (
    <>
      <Card title={<>Needs you {count > 0 && <span className="count">{count}</span>}</>}>
        {count === 0 && <p className="muted pad">Nothing is waiting for you.</p>}
        {items.filter((i) => i.kind === "approval").map((i) => <ApprovalItem key={i.id} item={i} />)}
        {sessions.map((s) => <SessionItem key={s.id} s={s} />)}
        {items.filter((i) => i.kind === "failure").map((i) => <FailureItem key={i.id} item={i} />)}
      </Card>
      <Card title="Active routines">
        <RoutineTable routines={data.active} />
      </Card>
      <Card title="Recently finished">
        <RoutineTable routines={data.recent} />
      </Card>
    </>
  );
}

function StateMap({ wf, current, status }: { wf: Workflow; current: string; status: string }) {
  return (
    <div className="states">
      {wf.states.map((s) => (
        <div key={s.name} className={`state ${s.name === current ? `current current-${status}` : ""} ${s.terminal ? "terminal" : ""}`}>
          <div className="state-name">{s.title}</div>
          <div className="muted small mono">
            {s.name}
            {s.manual ? " · manual" : ""}
          </div>
          {s.next.length > 0 && <div className="small muted">→ {s.next.join(", ")}</div>}
        </div>
      ))}
    </div>
  );
}

function RoutinePage({ id }: { id: string }) {
  const { data, error } = useLive<RoutineDetail>(`/api/routines/${id}`);
  const [run, actionError, busy] = useAction();
  const [force, setForce] = useState("");
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const r = data.routine;
  const st = data.workflow?.states.find((s) => s.name === r.state);
  const open = r.status === "active" || r.status === "failed";
  const move = (to: string, forced: boolean) => run(() => api(`/api/routines/${id}/transition`, { to, force: forced }));
  return (
    <>
      <div className="page-head">
        <a href="#/" className="muted">
          ← dashboard
        </a>
        <h1>{r.title}</h1>
        <div className="row">
          <Badge status={r.status} />
          <span>
            {r.workflow} · in <strong>{r.stateTitle}</strong> (visit {r.visit})
          </span>
          <span className="muted mono small">{r.id}</span>
        </div>
        {r.error && <pre className="error">{r.error}</pre>}
      </div>

      {data.workflow && (
        <Card title="State machine">
          <StateMap wf={data.workflow} current={r.state} status={r.status} />
        </Card>
      )}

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
      </Card>

      {data.attention.filter((a) => a.status === "open").map((a) => (a.kind === "approval" ? <ApprovalItem key={a.id} item={a} /> : <FailureItem key={a.id} item={a} />))}

      {data.sessions.length > 0 && (
        <Card title="Agent sessions">
          <table>
            <tbody>
              {data.sessions.map((s) => (
                <tr key={s.id}>
                  <td>{s.description}</td>
                  <td>
                    <Badge status={s.status} /> {s.exitCode !== null && <span className="muted">exit {s.exitCode}</span>}
                  </td>
                  <td>{s.attention ?? <span className="muted">{s.mode}</span>}</td>
                  <td>{s.attachHint && <Copy text={s.attachHint} />}</td>
                  <td className="muted small">{ago(s.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <div className="grid2">
        <Card title="Input">
          <pre>{JSON.stringify(r.input, null, 2)}</pre>
        </Card>
        <Card title="Data">
          <pre>{JSON.stringify(r.data, null, 2)}</pre>
        </Card>
      </div>

      <Card title="History">
        <ol className="timeline">
          {data.history.map((h) => (
            <li key={h.id} className={`tl-${h.kind}`}>
              <span className="muted small">{new Date(h.at).toLocaleString()}</span>{" "}
              {h.kind === "transition" ? (
                <>
                  <strong>
                    {h.from} → {h.to}
                  </strong>{" "}
                  {h.message && <span className="muted">({h.message})</span>}
                </>
              ) : (
                <>
                  <span className="kind">{h.kind}</span> {h.message}
                </>
              )}{" "}
              <span className="muted small">by {h.by}</span>
            </li>
          ))}
        </ol>
      </Card>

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

function SchemaForm({ schema, onSubmit, busy }: { schema: JsonSchema; onSubmit: (input: Record<string, Json>, key: string) => void; busy: boolean }) {
  const props = Object.entries(schema.properties ?? {});
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(props.map(([k, p]) => [k, p.default === undefined ? "" : typeof p.default === "string" ? p.default : JSON.stringify(p.default)])),
  );
  const [key, setKey] = useState("");
  const convert = (p: JsonSchema, v: string): Json | undefined => {
    if (v === "") return undefined;
    if (p.type === "number" || p.type === "integer") return Number(v);
    if (p.type === "boolean") return v === "true";
    if (p.type === "string" || p.enum) return v;
    return JSON.parse(v) as Json;
  };
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        const input: Record<string, Json> = {};
        for (const [k, p] of props) {
          const v = convert(p, values[k] ?? "");
          if (v !== undefined) input[k] = v;
        }
        onSubmit(input, key);
      }}
    >
      {props.map(([k, p]) => (
        <label key={k}>
          <span>
            {k}
            {schema.required?.includes(k) && p.default === undefined ? " *" : ""}
            <span className="muted small"> {p.type ?? "json"}</span>
          </span>
          {p.type === "boolean" ? (
            <select value={values[k]} onChange={(e) => setValues({ ...values, [k]: e.target.value })}>
              <option value="">—</option>
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          ) : (
            <input value={values[k] ?? ""} placeholder={p.description ?? ""} onChange={(e) => setValues({ ...values, [k]: e.target.value })} />
          )}
        </label>
      ))}
      <label>
        <span>
          key <span className="muted small">optional; one open routine per key</span>
        </span>
        <input value={key} onChange={(e) => setKey(e.target.value)} />
      </label>
      <button className="primary" disabled={busy}>
        start routine
      </button>
    </form>
  );
}

function WorkflowsPage() {
  const { data, error } = useLive<Workflow[]>("/api/workflows");
  const [run, actionError, busy] = useAction();
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <>
      {data.map((w) => (
        <Card
          key={w.name}
          title={
            <>
              {w.title} <span className="muted mono small">{w.name}</span>
            </>
          }
          right={<button onClick={() => setOpen(open === w.name ? null : w.name)}>{open === w.name ? "close" : "start…"}</button>}
        >
          {w.description && <p className="pad">{w.description}</p>}
          <StateMap wf={w} current={w.initial} status="initial" />
          {open === w.name && (
            <>
              <SchemaForm
                schema={w.input}
                busy={busy}
                onSubmit={(input, key) =>
                  run(async () => {
                    const res = await api<{ routine: { id: string } }>("/api/routines", { workflow: w.name, input, ...(key ? { key } : {}) });
                    location.hash = `#/routines/${res.routine.id}`;
                  })
                }
              />
              {actionError && <p className="error pad">{actionError}</p>}
            </>
          )}
        </Card>
      ))}
    </>
  );
}

function EventsPage() {
  const [topic, setTopic] = useState("");
  const { data, error } = useLive<EventRow[]>(`/api/events?limit=200${topic ? `&topic=${encodeURIComponent(topic)}` : ""}`);
  return (
    <Card title="Events" right={<input placeholder="filter by topic" value={topic} onChange={(e) => setTopic(e.target.value)} />}>
      {error && <p className="error">{error}</p>}
      <table>
        <tbody>
          {data?.map((e) => (
            <tr key={e.seq}>
              <td className="mono small muted">{e.seq}</td>
              <td className="mono small">{e.topic}</td>
              <td className="small muted">{e.source}</td>
              <td className="mono small truncate">{JSON.stringify(e.payload)}</td>
              <td className="small muted">{ago(e.at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function JobsPage() {
  const { data, error } = useLive<JobsView>("/api/jobs");
  const [run, actionError, busy] = useAction();
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <>
      <Card title="Jobs">
        {data.jobs.length === 0 && <p className="muted pad">No jobs configured.</p>}
        <table>
          <tbody>
            {data.jobs.map((j) => (
              <tr key={j.name}>
                <td>
                  <strong>{j.name}</strong> <span className="muted small">{j.job}</span>
                  <div className="muted small mono truncate">{JSON.stringify(j.config)}</div>
                </td>
                <td className="small mono">{JSON.stringify(j.schedule)}</td>
                <td className="small">
                  last {ago(j.lastAt)} · next {ago(j.nextAt)} · {j.runs} runs
                  {j.lastError && <div className="error">{j.lastError}</div>}
                </td>
                <td>
                  <button disabled={busy} onClick={() => run(() => api(`/api/jobs/${j.name}/run`, {}))}>
                    run now
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {actionError && <p className="error">{actionError}</p>}
      </Card>
      <Card title="Triggers">
        {data.triggers.length === 0 && <p className="muted pad">No triggers configured.</p>}
        <table>
          <tbody>
            {data.triggers.map((t) => (
              <tr key={t.name}>
                <td>
                  <strong>{t.name}</strong> → {t.workflow}
                </td>
                <td className="small mono">{JSON.stringify(t.on)}</td>
                <td className="small">{t.nextAt ? `next ${ago(t.nextAt)}` : t.lastError ? <span className="error">{t.lastError}</span> : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

function App() {
  const route = useRoute();
  const [page, arg] = route;
  const nav = [
    ["", "Dashboard"],
    ["workflows", "Workflows"],
    ["jobs", "Jobs & triggers"],
    ["events", "Events"],
  ] as const;
  return (
    <>
      <nav>
        <span className="brand">rudimentary</span>
        {nav.map(([p, label]) => (
          <a key={p} href={`#/${p}`} className={(page ?? "") === p ? "active" : ""}>
            {label}
          </a>
        ))}
      </nav>
      <main>
        {page === "routines" && arg ? (
          <RoutinePage id={arg} />
        ) : page === "workflows" ? (
          <WorkflowsPage />
        ) : page === "events" ? (
          <EventsPage />
        ) : page === "jobs" ? (
          <JobsPage />
        ) : (
          <Dashboard />
        )}
      </main>
    </>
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
