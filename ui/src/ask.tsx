import { useEffect, useState } from "react";
import { api, type Json, type Routine, type RoutineDetail, type Workflow } from "./api.ts";
import { evidenceItems, type EvidenceItem } from "./decisions.ts";
import { EvidenceList } from "./evidence.tsx";
import { ProposeChange } from "./change.tsx";
import { TranscriptView } from "./inspect.tsx";
import { duration } from "./names.ts";
import { Md } from "./rich.tsx";
import { currentSpace, routeParts, to } from "./route.ts";
import { ago, Badge, Card, Disclosure, useAction, useLive } from "./ui.tsx";

/**
 * Ask: a question about a run, a workflow or the whole installation, answered
 * by a read-only agent with links to its sources (the `ask` workflow of
 * `rudimentary/modules/inspect`). Asked from a routine's page, a workflow's
 * state card or data flow, or the Ask page itself; the page shows the
 * conversation, the agent at work, and the earlier asks.
 */

export const ASK = "ask";

/** What the person was looking at; mirrors the module's `AskContext`. */
export interface AskContext {
  routineId?: string;
  visit?: number;
  workflow?: string;
  state?: string;
  field?: string;
  space?: string;
}

interface Turn {
  question: string;
  context: AskContext;
  askedAt: number | null;
  answeredAt: number;
  answer: string;
  sources: EvidenceItem[];
  session: string | null;
  ok: boolean;
}

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

function contextOf(v: unknown): AskContext {
  const o = obj(v);
  const c: AskContext = {};
  for (const k of ["routineId", "workflow", "state", "field", "space"] as const) {
    const s = str(o[k]);
    if (s) c[k] = s;
  }
  if (typeof o["visit"] === "number") c.visit = o["visit"];
  return c;
}

function turnsOf(data: Json): Turn[] {
  const list = obj(data)["turns"];
  return (Array.isArray(list) ? list : []).map((t) => {
    const o = obj(t);
    return {
      question: str(o["question"]) ?? "",
      context: contextOf(o["context"]),
      askedAt: typeof o["askedAt"] === "number" ? o["askedAt"] : null,
      answeredAt: typeof o["answeredAt"] === "number" ? o["answeredAt"] : 0,
      answer: str(o["answer"]) ?? "",
      sources: evidenceItems(o["sources"]),
      session: str(o["session"]) ?? null,
      ok: o["ok"] === true,
    };
  });
}

/** The question being answered now, if the agent is at work. */
function pendingOf(r: Routine): { question: string; context: AskContext } | null {
  if (r.state !== "answer" || r.status === "done" || r.status === "cancelled") return null;
  const p = obj(obj(r.data)["pending"]);
  const input = obj(r.input);
  return str(p["question"]) ? { question: str(p["question"]) ?? "", context: contextOf(p["context"]) } : { question: str(input["question"]) ?? "", context: contextOf(input["context"]) };
}

/** True when the installation has the ask workflow (the module is enabled). */
export function useAskEnabled(): boolean {
  return useLive<Workflow[]>("/api/workflows").data?.some((w) => w.name === ASK) ?? false;
}

/** `#/ask?…` with the context in the URL. */
export function askHref(c: AskContext): string {
  const q = new URLSearchParams();
  if (c.routineId) q.set("routine", c.routineId);
  if (c.visit !== undefined) q.set("visit", String(c.visit));
  if (c.workflow) q.set("workflow", c.workflow);
  if (c.state) q.set("state", c.state);
  if (c.field) q.set("field", c.field);
  return to(`/ask${q.size ? `?${q.toString()}` : ""}`);
}

/** "Ask about this": shown where the ask workflow is enabled. */
export function AskLink({ context, label = "ask about this", className = "button" }: { context: AskContext; label?: string; className?: string }) {
  if (!useAskEnabled()) return null;
  return (
    <a className={className} href={askHref(context)} title="Ask an agent about this, from the real data (read-only); it answers with links to its sources">
      {label}
    </a>
  );
}

function contextFromUrl(): AskContext {
  const q = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const c: AskContext = {};
  const routine = q.get("routine");
  if (routine) c.routineId = routine;
  const visit = Number(q.get("visit"));
  if (Number.isInteger(visit) && visit > 0) c.visit = visit;
  for (const k of ["workflow", "state", "field"] as const) {
    const v = q.get(k);
    if (v) c[k] = v;
  }
  const sp = currentSpace();
  if (sp && sp !== "global") c.space = sp;
  return c;
}

/** The context as chips; `onDrop` makes each removable. */
function ContextChips({ c, onDrop }: { c: AskContext; onDrop?: (k: keyof AskContext) => void }) {
  const parts: [keyof AskContext, string][] = [];
  if (c.routineId) parts.push(["routineId", `routine ${c.routineId}`]);
  if (c.visit !== undefined) parts.push(["visit", `visit #${String(c.visit)}`]);
  if (c.workflow) parts.push(["workflow", `workflow ${c.workflow}`]);
  if (c.state) parts.push(["state", `state ${c.state}`]);
  if (c.field) parts.push(["field", `field ${c.field}`]);
  if (c.space) parts.push(["space", `space ${c.space}`]);
  if (!parts.length) return null;
  return (
    <span className="chips">
      {parts.map(([k, label]) => (
        <span key={k} className="chip mono">
          {label}
          {onDrop && (
            <button type="button" className="linkish ml-1" aria-label={`leave out ${label}`} onClick={() => onDrop(k)}>
              ×
            </button>
          )}
        </span>
      ))}
    </span>
  );
}

function suggestions(c: AskContext): string[] {
  if (c.routineId) return ["Why is this routine where it is, and what is it waiting for?", "What went wrong in this run, and what would fix it?"];
  if (c.field) return [`Where does ${c.field} come from, and which states read it?`];
  if (c.state) return ["What does this state do, and when does it leave each way?", "Which runs got stuck in this state recently, and why?"];
  if (c.workflow) return ["How does this workflow work, step by step?", "Which runs of this workflow failed this week, and why?"];
  return ["Which runs failed this week, and why?", "What needs me right now, and why?"];
}

/** A question box: a new ask, or a follow-up. */
function Ask({
  context,
  onAsk,
  label,
  busy,
  error,
  placeholder,
  autoFocus = false,
}: {
  context: AskContext;
  onAsk: (q: string) => void;
  label: string;
  busy: boolean;
  error: string | null;
  placeholder: string;
  autoFocus?: boolean;
}) {
  const [q, setQ] = useState("");
  const send = () => {
    if (q.trim()) onAsk(q.trim());
  };
  return (
    <div className="flex flex-col gap-2 px-3.5 py-3">
      <textarea
        value={q}
        rows={3}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-label="your question"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send();
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button className="primary" disabled={busy || !q.trim()} onClick={send}>
          {label}
        </button>
        <span className="text-xs text-muted">The agent only reads: runs, transcripts, workflows and their code. It changes nothing.</span>
        {error && <span className="error">{error}</span>}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {suggestions(context).map((s) => (
          <button key={s} type="button" className="ghost" onClick={() => setQ(s)}>
            {s}
          </button>
        ))}
      </div>
    </div>
  );
}

function asked(r: Routine): string {
  if (r.status === "failed") return "failed";
  if (r.status === "done" || r.status === "cancelled") return "closed";
  return r.state === "answer" ? "working" : "answered";
}

/** The Ask page: a new question (with the context it was opened with) and the earlier asks. */
export function AskPage() {
  const [context, setContext] = useState<AskContext>(contextFromUrl);
  const list = useLive<Routine[]>(`/api/routines?workflow=${ASK}&limit=50`);
  const enabled = useLive<Workflow[]>("/api/workflows").data?.some((w) => w.name === ASK);
  const [run, error, busy] = useAction();
  useEffect(() => {
    const follow = () => setContext(contextFromUrl());
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, []);
  const drop = (k: keyof AskContext) => setContext(({ [k]: _gone, ...rest }) => rest);
  const ask = (question: string) =>
    run(async () => {
      const res = await api<{ routine: { id: string } }>("/api/routines", { workflow: ASK, input: { question, context } });
      location.hash = to(`/ask/${res.routine.id}`);
    });
  return (
    <>
      <div className="page-head">
        <h1>Ask</h1>
        <p className="m-0 text-sm text-muted">A question about a run, a workflow or the whole installation. An agent answers from the real data, read-only, and links its sources.</p>
      </div>
      {enabled === false ? (
        <Card title="Not enabled">
          <p className="pad text-sm">
            This installation does not load the ask workflow. Add <span className="mono">ask()</span> from <span className="mono">rudimentary/modules/inspect</span> to the config&apos;s modules.
          </p>
        </Card>
      ) : (
        <Card title="Your question" right={<ContextChips c={context} onDrop={drop} />}>
          <Ask context={context} onAsk={ask} label="ask" busy={busy} error={error} placeholder={Object.keys(context).length ? "Ask about what you were looking at…" : "Ask about any run, workflow or what is going on…"} />
        </Card>
      )}
      <Card title="Earlier asks">
        {list.error && <p className="error pad">{list.error}</p>}
        {list.data?.length === 0 && <p className="muted pad">None yet.</p>}
        {list.data && list.data.length > 0 && (
          <ul className="plain py-1">
            {list.data.map((r) => {
              const n = turnsOf(r.data).length;
              return (
                <li key={r.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3.5 py-1.5">
                  <a href={to(`/ask/${r.id}`)} className="min-w-0 flex-1 basis-64 [overflow-wrap:anywhere]">
                    {r.title}
                  </a>
                  <ContextChips c={contextOf(obj(r.input)["context"])} />
                  <span className="text-xs text-muted">
                    <Badge status={asked(r)} /> {n > 1 ? `${String(n)} questions · ` : ""}
                    {ago(r.updatedAt)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </>
  );
}

/** Seconds since `from`, ticking. */
function useElapsed(from: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (from === null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [from]);
  return from === null ? 0 : now - from;
}

function TurnView({ t, startedAt }: { t: Turn; startedAt: number }) {
  const [transcript, setTranscript] = useState(false);
  const took = t.answeredAt - (t.askedAt ?? startedAt);
  return (
    <div className="ask-turn">
      <div className="ask-question">{t.question}</div>
      <div className={`ask-answer markdown ${t.ok ? "" : "ask-failed"}`}>
        <Md>{t.answer}</Md>
      </div>
      <EvidenceList items={t.sources} routineId={null} title="Sources" />
      <div className="flex flex-wrap items-baseline gap-x-3 text-xs text-muted">
        <span>
          {t.ok ? "answered" : "no answer"} {ago(t.answeredAt)}
          {took > 0 ? `, after ${duration(took)}` : ""}
        </span>
        {t.session && (
          <button type="button" className="linkish" onClick={() => setTranscript(!transcript)}>
            {transcript ? "hide how it got there" : "how it got there"}
          </button>
        )}
      </div>
      {transcript && t.session && <TranscriptView sessionId={t.session} live={false} />}
    </div>
  );
}

/** One ask: the conversation so far, the agent at work, and the box for a follow-up. */
export function AskThread({ id }: { id: string }) {
  const { data, error } = useLive<RoutineDetail>(`/api/routines/${id}`);
  const [run, sendError, busy] = useAction();
  const r = data?.routine;
  const pending = r ? pendingOf(r) : null;
  const working = data?.sessions.filter((s) => s.status !== "ended").at(-1);
  const since = pending && r ? (working?.startedAt ?? r.updatedAt) : null;
  const elapsed = useElapsed(since);
  if (error) return <p className="error">{error}</p>;
  if (!data || !r) return <p className="muted">Loading…</p>;
  if (r.workflow !== ASK) return <p className="pad">This is not an ask. <a href={to(`/routines/${id}`)}>Open the routine</a></p>;
  const turns = turnsOf(r.data);
  const first = contextOf(obj(r.input)["context"]);
  const follow = (question: string) => run(() => api(`/api/routines/${id}/signal`, { name: "ask", data: { question, context: first } }));
  return (
    <>
      <div className="page-head">
        <a href={to("/ask")} className="muted">
          ← all asks
        </a>
        <h1 className="[overflow-wrap:anywhere]">{r.title}</h1>
        <div className="row text-sm">
          <Badge status={asked(r)} />
          <ContextChips c={first} />
          <span className="muted">asked {ago(r.createdAt)}</span>
          <a className="small" href={to(`/routines/${id}`)}>
            the ask&apos;s own run
          </a>
        </div>
      </div>
      <Card title="Conversation">
        {turns.map((t, i) => (
          <TurnView key={i} t={t} startedAt={r.createdAt} />
        ))}
        {pending && (
          <div className="ask-turn">
            <div className="ask-question">{pending.question}</div>
            <div className="ask-working" role="status">
              <span className="ask-dot" aria-hidden />
              <span>
                {working ? "The agent is reading the runs, transcripts and code" : r.waiting.some((w) => w.kind === "slot") ? "Waiting for a free agent slot" : "Starting the agent"}
                {elapsed > 1000 ? ` · ${duration(elapsed)}` : ""}
              </span>
              {r.status === "failed" && <span className="error">{r.error}</span>}
            </div>
            {working && (
              <Disclosure summary={<span className="text-xs">watch it work</span>}>
                <TranscriptView sessionId={working.id} live />
              </Disclosure>
            )}
          </div>
        )}
        {r.status === "failed" && !pending && (
          <p className="error pad">
            {r.error} <a href={to(`/routines/${id}`)}>open the run to retry</a>
          </p>
        )}
      </Card>
      {r.state === "idle" && r.status === "active" ? (
        <Card title="Follow-up">
          <Ask context={first} onAsk={follow} label="ask" busy={busy} error={sendError} placeholder="Ask a follow-up: the agent remembers this conversation…" />
        </Card>
      ) : r.status === "done" || r.status === "cancelled" ? (
        <p className="pad text-sm text-muted">
          This conversation is closed. <a href={askHref(first)}>Ask a new question</a>
        </p>
      ) : null}
      {turns.some((t) => t.ok) && <ProposeChange askId={id} context={{ ...first }} />}
    </>
  );
}

/** What the page you are on is about: the routine or workflow in the URL, and the space. */
function contextFromRoute(): AskContext {
  const [page, arg] = routeParts();
  const c: AskContext = {};
  const name = arg ? decodeURIComponent(arg) : undefined;
  if (page === "routines" && name) c.routineId = name;
  if (page === "workflows" && name) c.workflow = name;
  const sp = currentSpace();
  if (sp && sp !== "global") c.space = sp;
  return c;
}

/**
 * Ask from anywhere (⌘K, Ctrl+K or the Ask button): a box over the page,
 * with what the page is about as context. Sending opens the conversation.
 */
export function AskPalette({ onClose }: { onClose: () => void }) {
  const [context, setContext] = useState<AskContext>(contextFromRoute);
  const [run, error, busy] = useAction();
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, [onClose]);
  const drop = (k: keyof AskContext) => setContext(({ [k]: _gone, ...rest }) => rest);
  const ask = (question: string) =>
    run(async () => {
      const res = await api<{ routine: { id: string } }>("/api/routines", { workflow: ASK, input: { question, context } });
      onClose();
      location.hash = to(`/ask/${res.routine.id}`);
    });
  return (
    <div className="palette-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette card" role="dialog" aria-modal="true" aria-label="Ask">
        <header>
          <h2>Ask</h2>
          <ContextChips c={context} onDrop={drop} />
          <a href={to("/ask")} className="small" onClick={onClose}>
            earlier asks
          </a>
        </header>
        <Ask
          context={context}
          onAsk={ask}
          label="ask"
          busy={busy}
          error={error}
          placeholder={Object.keys(context).length ? "Ask about what you are looking at…" : "Ask about any run, workflow or what is going on…"}
          autoFocus
        />
      </div>
    </div>
  );
}
