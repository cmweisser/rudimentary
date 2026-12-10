import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type DocumentVersion, type Json, type Session } from "./api.ts";
import { dataDiff, parseTranscript, promptLegend, type PromptPart } from "./names.ts";
import { JsonCode, Rich } from "./rich.tsx";
import { Badge } from "./ui.tsx";

/* ------------------------------------------------------------ the modal */

/** A dialog over the page: Escape or a click outside closes it. */
export function Modal({ title, onClose, children, wide = true }: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", key);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-2 sm:p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" className={`flex max-h-full w-full ${wide ? "max-w-5xl" : "max-w-2xl"} flex-col overflow-hidden rounded-lg border border-line bg-panel shadow-xl`}>
        <div className="flex items-start gap-2 border-b border-line px-4 py-2">
          <div className="min-w-0 flex-1 font-medium">{title}</div>
          <button className="ghost shrink-0" onClick={onClose} aria-label="close">
            close
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ what can be opened, from anywhere on a routine's page */

export type Inspect =
  | { kind: "artifact"; name: string; version: number }
  | { kind: "session"; id: string; tab?: "prompt" | "transcript" }
  | { kind: "move"; from: string; to: string; visit?: number | undefined };

interface InspectCtx {
  routineId: string;
  sessions: Session[];
  stateTitle: (s: string | null) => string;
  open: (x: Inspect) => void;
}

const Ctx = createContext<InspectCtx | null>(null);

/** Lets anything on a routine's page open an artifact, a session (prompt, transcript) or a move in a modal. */
export function InspectProvider({ routineId, sessions, stateTitle, children }: { routineId: string; sessions: Session[]; stateTitle: (s: string | null) => string; children: ReactNode }) {
  const [shown, setShown] = useState<Inspect | null>(null);
  const close = () => setShown(null);
  return (
    <Ctx.Provider value={{ routineId, sessions, stateTitle, open: setShown }}>
      {children}
      {shown?.kind === "artifact" && (
        <Modal title={`${shown.name} v${String(shown.version)}`} onClose={close}>
          <ArtifactView routineId={routineId} name={shown.name} version={shown.version} />
        </Modal>
      )}
      {shown?.kind === "session" && (
        <SessionModal session={sessions.find((s) => s.id === shown.id)} id={shown.id} tab={shown.tab ?? "prompt"} onClose={close} open={setShown} />
      )}
      {shown?.kind === "move" && (
        <Modal title={`${stateTitle(shown.from)} → ${stateTitle(shown.to)}`} onClose={close}>
          <MoveView routineId={routineId} from={shown.from} to={shown.to} visit={shown.visit} />
        </Modal>
      )}
    </Ctx.Provider>
  );
}

export function useInspect(): InspectCtx | null {
  return useContext(Ctx);
}

/** A small button that opens something in the inspector; nothing outside a routine's page. */
export function OpenButton({ what, label }: { what: Inspect; label: string }) {
  const c = useInspect();
  if (!c) return null;
  return (
    <button className="ghost !px-1.5 !py-0 text-xs" onClick={() => c.open(what)}>
      {label}
    </button>
  );
}

/* ------------------------------------------------------------ artifacts */

function kindOfBody(body: string): "json" | "markdown" {
  return /^\s*[[{]/.test(body) && /[\]}]\s*$/.test(body) && isJson(body) ? "json" : "markdown";
}

function isJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

export function ArtifactBody({ d }: { d: DocumentVersion | undefined }) {
  if (!d) return null;
  const meta = Object.entries(d.meta).filter(([k]) => k !== "file");
  return (
    <div className="pad-y">
      <p className="muted small">
        {d.name} v{d.version}
        {d.state !== null && <> · {d.state}</>}
        {d.visit !== null && <> (visit {d.visit})</>}
        {meta.map(([k, v]) => (
          <span key={k}>
            {" "}
            · {k} {typeof v === "string" ? v : JSON.stringify(v)}
          </span>
        ))}
      </p>
      {/* An artifact that is not JSON is meant as markdown, even without a heading. */}
      <Rich value={d.body} force={kindOfBody(d.body)} />
    </div>
  );
}

function ArtifactView({ routineId, name, version }: { routineId: string; name: string; version: number }) {
  const [d, setD] = useState<DocumentVersion | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<DocumentVersion>(`/api/routines/${routineId}/documents/${encodeURIComponent(name)}?version=${String(version)}`).then(setD, (e: unknown) =>
      setError(e instanceof Error ? e.message : String(e)),
    );
  }, [routineId, name, version]);
  if (error) return <p className="error px-4">{error}</p>;
  if (!d) return <p className="muted px-4">loading…</p>;
  return (
    <div className="px-4">
      <ArtifactBody d={d} />
    </div>
  );
}

/* ------------------------------------------------------------ sessions: the prompt and the transcript */

function SessionModal({ session, id, tab: first, onClose, open }: { session: Session | undefined; id: string; tab: "prompt" | "transcript"; onClose: () => void; open: (x: Inspect) => void }) {
  const [tab, setTab] = useState(first);
  return (
    <Modal
      title={
        <span className="flex flex-wrap items-baseline gap-2">
          <span>{session?.description ?? id}</span>
          {session && (
            <span className="text-xs text-muted">
              {session.profile}
              {session.model ? ` · ${session.model}` : ""}
            </span>
          )}
          {session && <Badge status={session.status} />}
        </span>
      }
      onClose={onClose}
    >
      <div className="flex gap-1 border-b border-line px-4 py-1.5">
        {(["prompt", "transcript"] as const).map((t) => (
          <button key={t} className={tab === t ? "primary" : "ghost"} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </div>
      {tab === "prompt" ? <PromptView sessionId={id} open={open} /> : <TranscriptView sessionId={id} live={session?.status !== "ended"} />}
    </Modal>
  );
}

interface PromptInfo {
  parts: PromptPart[] | null;
  resumes: string | null;
  forkOf: string | null;
  takeover: boolean;
}

const isRudimentary = (t: string | undefined) => t?.startsWith("rudimentary") ?? false;

/** The prompt a session started with: the template's text plain, the values filled in marked with their variable. */
export function PromptView({ sessionId, open }: { sessionId: string; open?: (x: Inspect) => void }) {
  const [p, setP] = useState<PromptInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const c = useInspect();
  useEffect(() => {
    api<PromptInfo>(`/api/sessions/${sessionId}/prompt`).then(setP, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [sessionId]);
  if (error) return <p className="error px-4">{error}</p>;
  if (!p) return <p className="muted px-4">loading…</p>;
  const from = p.resumes ?? p.forkOf;
  const fromSession = from ? c?.sessions.find((s) => s.id === from) : undefined;
  const legend = p.parts ? promptLegend(p.parts) : [];
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      {from && (
        <p className="text-sm">
          {p.resumes ? "Continues" : "Branches from"} the conversation of{" "}
          {open ? (
            <button className="ghost !px-1 !py-0" onClick={() => open({ kind: "session", id: from, tab: "prompt" })}>
              {fromSession?.description ?? from}
            </button>
          ) : (
            (fromSession?.description ?? from)
          )}
          <span className="text-muted">: this is its next message; the agent also has everything before it.</span>
        </p>
      )}
      {p.takeover && <p className="text-sm text-muted">A take-over: you drove this session; it had no prompt of the workflow's.</p>}
      {p.parts === null ? (
        <p className="text-sm text-muted">No prompt was kept for this session (it started before prompts were kept).</p>
      ) : (
        <>
          {legend.length > 0 && (
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
              {legend.map((l) => (
                <span key={l.template ?? "(text)"} className={isRudimentary(l.template) ? "text-muted" : ""}>
                  <span className="font-mono">{l.template ?? "(plain text)"}</span>
                  {l.vars.length > 0 && <span className="text-muted"> · {l.vars.map((v) => `{{${v}}}`).join(" ")}</span>}
                </span>
              ))}
            </div>
          )}
          <div className="prompt-view">
            {p.parts.map((part, i) => (
              <PartText key={i} part={part} prev={p.parts?.[i - 1]} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * A long value, closed to one line. Opened, it becomes a box of its own, with
 * the variable's name on its edge and an end marker, so you see where the
 * filled-in text stops and the template carries on.
 */
function LongVar({ text, name }: { text: string; name: string }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button className="prompt-var-more" onClick={() => setOpen(true)} title="show all of it">
        {text.slice(0, 160).replace(/\s+/g, " ")}… ({String(text.length)} chars) ▸
      </button>
    );
  return (
    <span className="prompt-var-box">
      <button className="prompt-var-less" onClick={() => setOpen(false)} title="fold it again">
        ▾ fold
      </button>
      {text}
      <span className="prompt-var-end">end of {`{{${name}}}`}</span>
    </span>
  );
}

function PartText({ part, prev }: { part: PromptPart; prev: PromptPart | undefined }) {
  // A new template starts: a small label, so you see where the protocol (or another template) begins.
  const label = part.template !== prev?.template ? <span className="prompt-template">{part.template ?? "plain text"}</span> : null;
  if (part.var !== undefined) {
    const long = part.text.length > 600 || part.text.split("\n").length > 12;
    return (
      <>
        {label}
        <span className={`prompt-var ${isRudimentary(part.template) ? "prompt-var-dim" : ""}`} title={`{{${part.var}}}${part.source ? ` — ${part.source}` : ""} (${part.template ?? ""})`}>
          <span className="prompt-var-name">
            {part.var}
            {part.source ? ` · ${part.source}` : ""}
          </span>
          {long ? <LongVar text={part.text} name={part.var} /> : part.text}
        </span>
      </>
    );
  }
  return (
    <>
      {label}
      <span className={isRudimentary(part.template) ? "prompt-protocol" : ""}>{part.text}</span>
    </>
  );
}

type Turn = { who: "you" | "agent"; at: string | null; items: ({ kind: "text"; text: string } | { kind: "call"; name: string; input: Json } | { kind: "result"; text: string; error: boolean })[] };

/** One item of a turn, the same whether it came from the conversation file or from ais's text. */
interface TxItem {
  kind: "text" | "call" | "result";
  /** The one line the closed item shows. */
  head: string;
  /** All of it, shown when opened; a string is sniffed for JSON and markdown. */
  body: unknown;
  error?: boolean;
  /** ais's text form cut it to one line: there is no more to show. */
  cut?: boolean;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** A tool call's line: its name and the argument that says most (a command, a path, a pattern), else its JSON. */
function callHead(name: string, input: Json): string {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const k of ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"]) {
      const v = input[k];
      if (typeof v === "string") return `${name} ${oneLine(v)}`;
    }
  }
  return `${name} ${oneLine(JSON.stringify(input))}`;
}

function fromTurns(turns: Turn[]): { who: string; at: string; items: TxItem[] }[] {
  return turns.map((t) => ({
    who: t.who,
    at: t.at ? new Date(t.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "",
    items: t.items.map((it): TxItem => {
      if (it.kind === "text") return { kind: "text", head: "", body: it.text };
      if (it.kind === "call") {
        const cmd = it.input && typeof it.input === "object" && !Array.isArray(it.input) && Object.keys(it.input).length === 1 && typeof it.input["command"] === "string" ? it.input["command"] : null;
        return { kind: "call", head: callHead(it.name, it.input), body: cmd ?? it.input };
      }
      return { kind: "result", head: oneLine(it.text) || "(no output)", body: it.text, error: it.error };
    }),
  }));
}

function fromText(text: string): { who: string; at: string; items: TxItem[] }[] | null {
  return (
    parseTranscript(text)?.map((b) => ({
      ...b,
      items: b.items.map((it): TxItem => ({ kind: it.kind, head: oneLine(it.text), body: it.text, cut: it.kind !== "text" && it.text.endsWith("…") })),
    })) ?? null
  );
}

/** A session's conversation, as its runner tells it; refreshed every few seconds while the session runs. */
export function TranscriptView({ sessionId, live }: { sessionId: string; live: boolean }) {
  const [res, setRes] = useState<{ text: string | null; turns?: Turn[] | null } | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  useEffect(() => {
    let stop = false;
    const load = () =>
      api<{ text: string | null; turns?: Turn[] | null }>(`/api/sessions/${sessionId}/transcript`).then(
        (r) => {
          if (stop) return;
          setRes(r);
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
  if (error) return <p className="error px-4">{error}</p>;
  if (res === undefined) return <p className="muted px-4">loading…</p>;
  const { text, turns } = res;
  if (text === null && !turns?.length) return <p className="muted px-4">No transcript yet.</p>;
  const blocks = turns?.length ? fromTurns(turns) : text === null ? null : fromText(text);
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      {text !== null && (
        <label className="flex items-center gap-1.5 self-end text-xs text-muted">
          <input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} /> raw text
        </label>
      )}
      {raw || blocks === null ? (
        <pre className="transcript !m-0">{text}</pre>
      ) : (
        blocks.map((b, i) => (
          <div key={i} className={`tx-block ${b.who === "you" ? "tx-you" : b.who === "agent" ? "tx-agent" : "tx-other"}`}>
            <div className="tx-head">
              <span className="font-semibold">{b.who === "you" ? "prompt" : b.who}</span>
              <span className="text-muted">{b.at}</span>
            </div>
            {b.items.map((it, j) =>
              it.kind === "text" ? (
                <div key={j} className="tx-text">
                  <Rich value={it.body} compact={b.who === "you"} />
                </div>
              ) : (
                <details key={j} className={`${it.kind === "call" ? "tx-call" : "tx-result"} ${it.error ? "tx-error" : ""}`}>
                  <summary>
                    <span className="tx-arrow">{it.kind === "call" ? "→" : it.error ? "✗" : "←"}</span> {it.head}
                  </summary>
                  <div className="tx-body">
                    {typeof it.body === "string" && it.kind === "call" ? <pre>{it.body}</pre> : <Rich value={it.body} compact startRaw={it.kind === "result"} />}
                    {it.cut && <p className="text-xs text-muted">The runner kept only this much of it.</p>}
                  </div>
                </details>
              ),
            )}
          </div>
        ))
      )}
    </div>
  );
}

/* ------------------------------------------------------------ data along a move */

/** What a move handed on: the keys of the data that changed in the state it left, and all of it. */
export function DataChange({ before, after }: { before: Json | null; after: Json | null }) {
  if (after === null) return <p className="text-sm text-muted">No data kept for this move (it happened before data was kept).</p>;
  const changes = before === null ? null : dataDiff(before, after);
  return (
    <div className="flex flex-col gap-1.5">
      {changes === null ? (
        <p className="text-xs text-muted">What it received was not kept; here is all it handed on.</p>
      ) : changes.length === 0 ? (
        <p className="text-xs text-muted">The data did not change in this state.</p>
      ) : (
        <table className="data-diff">
          <tbody>
            {changes.map((c) => (
              <tr key={c.key}>
                <td className="font-mono text-xs">{c.key}</td>
                <td className={`text-[10px] font-semibold uppercase ${c.kind === "removed" ? "text-bad" : c.kind === "added" ? "text-ok" : "text-warn"}`}>{c.kind}</td>
                <td>
                  {c.kind !== "added" && <JsonValue v={c.before ?? null} dim />}
                  {c.kind !== "removed" && <JsonValue v={c.after ?? null} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer text-muted">all the data the next state received</summary>
        <JsonCode value={after} className="max-h-96 overflow-auto" />
      </details>
    </div>
  );
}

export function JsonValue({ v, dim = false }: { v: Json; dim?: boolean }) {
  const s = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  const cls = `font-mono text-xs break-all ${dim ? "text-muted line-through decoration-1" : ""}`;
  if (s.length <= 140 && !s.includes("\n")) return <div className={cls}>{s}</div>;
  return (
    <details className={cls}>
      <summary className="cursor-pointer">{s.slice(0, 140).replace(/\s+/g, " ")}…</summary>
      <div className="mt-1 font-sans text-sm break-normal">
        <Rich value={v} compact />
      </div>
    </details>
  );
}

interface Move {
  id: number;
  at: number;
  from: string | null;
  to: string | null;
  reason: string;
  by: string;
  visit: number;
  received: Json | null;
  sent: Json | null;
}

const time = (t: number) => new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** Every time the routine went along one edge, newest first; `visit` picks one (the visit that left). */
export function MoveView({ routineId, from, to, visit }: { routineId: string; from: string; to: string; visit?: number | undefined }) {
  const [moves, setMoves] = useState<Move[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    api<Move[]>(`/api/routines/${routineId}/moves?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`).then(
      (m) => {
        setMoves(m);
        const i = visit === undefined ? m.length - 1 : m.findIndex((x) => x.visit === visit);
        setAt(i < 0 ? m.length - 1 : i);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, [routineId, from, to, visit]);
  if (error) return <p className="error px-4">{error}</p>;
  if (!moves || at === null) return <p className="muted px-4">loading…</p>;
  if (moves.length === 0) return <p className="muted px-4">The routine has not made this move.</p>;
  const m = moves[at];
  if (!m) return null;
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <Pager at={at} of={moves.length} onChange={setAt} label={`move ${String(at + 1)} of ${String(moves.length)}`} />
      <p className="text-sm">
        <strong>{m.reason || "(no reason given)"}</strong>
        <span className="text-muted">
          {" "}
          · by {m.by} · {time(m.at)} · left visit {m.visit}
        </span>
      </p>
      <DataChange before={m.received} after={m.sent} />
    </div>
  );
}

/** ‹ n of m › */
export function Pager({ at, of, onChange, label }: { at: number; of: number; onChange: (i: number) => void; label: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-sm">
      <button className="ghost !px-2" disabled={at <= 0} onClick={() => onChange(at - 1)} aria-label="earlier">
        ‹
      </button>
      <span className="tabular-nums">{label}</span>
      <button className="ghost !px-2" disabled={at >= of - 1} onClick={() => onChange(at + 1)} aria-label="later">
        ›
      </button>
      {at < of - 1 && (
        <button className="ghost !px-2 text-xs" onClick={() => onChange(of - 1)}>
          latest
        </button>
      )}
    </div>
  );
}
