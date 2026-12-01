import { useEffect, useMemo, useState } from "react";
import Markdown from "react-markdown";
import { api, type Attention, type DocumentVersion, type ReviewSpec, type ReviewThread, type ThreadReply } from "./api.ts";
import { to } from "./route.ts";

/* ---------------------------------------------------------------- diff */

export type DiffLine = { kind: "same" | "add" | "del"; text: string; newLine: number | null; oldLine: number | null };

/** Line diff by longest common subsequence. Fine for documents of a few thousand lines. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i] ?? [];
    const below = lcs[i + 1] ?? [];
    for (let j = m - 1; j >= 0; j--) row[j] = a[i] === b[j] ? (below[j + 1] ?? 0) + 1 : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push({ kind: "same", text: b[j] ?? "", newLine: j + 1, oldLine: i + 1 });
      i++;
      j++;
    } else if (j < m && (i >= n || (lcs[i]?.[j + 1] ?? 0) > (lcs[i + 1]?.[j] ?? 0))) {
      out.push({ kind: "add", text: b[j] ?? "", newLine: j + 1, oldLine: null });
      j++;
    } else {
      out.push({ kind: "del", text: a[i] ?? "", newLine: null, oldLine: i + 1 });
      i++;
    }
  }
  return out;
}

/* ------------------------------------------------------------- drafts */

interface Draft {
  threads: ReviewThread[];
  comment: string;
}

/** Unsent comments survive a reload of this browser tab (a convenience; the server only sees them on submit). */
function loadDraft(id: string): Draft {
  try {
    const raw = localStorage.getItem(`rudimentary-review-${id}`);
    if (raw) return JSON.parse(raw) as Draft;
  } catch {
    /* storage unavailable */
  }
  return { threads: [], comment: "" };
}

function saveDraft(id: string, d: Draft | null): void {
  try {
    if (d === null) localStorage.removeItem(`rudimentary-review-${id}`);
    else localStorage.setItem(`rudimentary-review-${id}`, JSON.stringify(d));
  } catch {
    /* storage unavailable */
  }
}

/* -------------------------------------------------------------- pieces */

const REPLY_LABEL: Record<ThreadReply["status"], string> = { addressed: "addressed", declined: "declined", question: "question" };

function ThreadView({ t, reply, onDelete }: { t: ReviewThread; reply?: ThreadReply | undefined; onDelete?: () => void }) {
  return (
    <div className="thread">
      <div className="thread-head">
        <span className="mono small muted">{t.id}</span>
        {t.anchor && (
          <span className="small muted">{t.anchor.start === t.anchor.end ? `line ${String(t.anchor.start)}` : `lines ${String(t.anchor.start)}–${String(t.anchor.end)}`}</span>
        )}
        <span className="spacer" />
        {onDelete && (
          <button className="ghost" onClick={onDelete}>
            delete
          </button>
        )}
      </div>
      <div className="thread-body">{t.body}</div>
      {reply && (
        <div className={`reply reply-${reply.status}`}>
          <span className="kind">{REPLY_LABEL[reply.status]}</span> {reply.note}
        </div>
      )}
    </div>
  );
}

function CommentBox({ label, onSave, onCancel }: { label: string; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  return (
    <div className="comment-box">
      <div className="small muted">{label}</div>
      <textarea
        autoFocus
        rows={3}
        value={text}
        placeholder="Your comment"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) onSave(text.trim());
          if (e.key === "Escape") onCancel();
        }}
      />
      <div className="row">
        <button className="primary" disabled={!text.trim()} onClick={() => onSave(text.trim())}>
          add comment
        </button>
        <button onClick={onCancel}>cancel</button>
        <span className="muted small">⌘/Ctrl+Enter to add, Esc to cancel</span>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- page */

type Mode = "source" | "preview" | "changes";

export function ReviewPage({ item }: { item: Attention }) {
  const spec = item.spec as unknown as ReviewSpec;
  const lines = useMemo(() => item.body.split("\n"), [item.body]);
  const [draft, setDraft] = useState<Draft>(() => loadDraft(item.id));
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const [anchorStart, setAnchorStart] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>("source");
  const [previousBody, setPreviousBody] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);

  useEffect(() => saveDraft(item.id, draft), [item.id, draft]);

  const prevVersion = spec.previous?.version ?? null;
  useEffect(() => {
    if (prevVersion === null || !item.routineId) return;
    api<DocumentVersion>(`/api/routines/${item.routineId}/documents/${encodeURIComponent(spec.document)}?version=${String(prevVersion)}`).then(
      (d) => setPreviousBody(d.body),
      () => setPreviousBody(null),
    );
  }, [item.routineId, spec.document, prevVersion]);

  const nextId = () => {
    const used = new Set([...draft.threads.map((t) => t.id), ...(spec.previous?.review?.threads ?? []).map((t) => t.id)]);
    let n = draft.threads.length + 1;
    while (used.has(`c${String(n)}`)) n++;
    return `c${String(n)}`;
  };

  const clickLine = (n: number, shift: boolean) => {
    if (shift && anchorStart !== null) {
      setSelection({ start: Math.min(anchorStart, n), end: Math.max(anchorStart, n) });
    } else {
      setAnchorStart(n);
      setSelection({ start: n, end: n });
    }
  };

  const addThread = (text: string, anchor: ReviewThread["anchor"]) => {
    setDraft({ ...draft, threads: [...draft.threads, { id: nextId(), anchor, body: text }] });
    setSelection(null);
    setAnchorStart(null);
    setWhole(false);
  };

  const submit = (decision: string) => {
    setBusy(true);
    setError(null);
    api(`/api/attention/${item.id}/resolve`, { decision, comment: draft.comment, threads: draft.threads }).then(
      () => {
        saveDraft(item.id, null);
        location.hash = to(item.routineId ? `/routines/${item.routineId}` : "/");
      },
      (e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        setBusy(false);
      },
    );
  };

  const byEnd = new Map<number, ReviewThread[]>();
  for (const t of draft.threads) if (t.anchor) byEnd.set(t.anchor.end, [...(byEnd.get(t.anchor.end) ?? []), t]);
  const covered = (n: number) => draft.threads.some((t) => t.anchor && n >= t.anchor.start && n <= t.anchor.end);
  const selected = (n: number) => selection !== null && n >= selection.start && n <= selection.end;
  const replies = new Map((spec.previous?.replies ?? []).map((r) => [r.thread, r]));
  const prevThreads = spec.previous?.review?.threads ?? [];
  const diff = previousBody === null ? null : lineDiff(previousBody, item.body);

  return (
    <>
      <div className="page-head">
        <a href={to(item.routineId ? `/routines/${item.routineId}` : "/")} className="muted">
          ← {item.routine?.title ?? "routine"}
        </a>
        <h1>{item.title}</h1>
        <div className="row">
          <span className="kind kind-approval">review</span>
          <span>
            {spec.document} <strong>v{spec.version}</strong>
            {prevVersion !== null && <span className="muted"> · previous round: v{prevVersion}</span>}
          </span>
        </div>
      </div>

      {prevThreads.length > 0 && (
        <section className="card">
          <header>
            <h2>Last round's comments and the answers</h2>
            <span className="muted small">
              {spec.previous?.review?.decision} on v{prevVersion}
            </span>
          </header>
          {spec.previous?.review?.comment && <p>{spec.previous.review.comment}</p>}
          <div className="threads">
            {prevThreads.map((t) => (
              <div key={t.id}>
                {t.anchor && <pre className="quote">{t.anchor.quote}</pre>}
                <ThreadView t={t} reply={replies.get(t.id)} />
                {!replies.has(t.id) && <div className="reply reply-none small muted">no answer</div>}
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="card">
        <header>
          <h2>Document</h2>
          <div className="row">
            {(["source", "preview", ...(diff ? (["changes"] as const) : [])] as Mode[]).map((m) => (
              <button key={m} className={mode === m ? "primary" : ""} onClick={() => setMode(m)}>
                {m === "changes" ? `changes since v${String(prevVersion)}` : m}
              </button>
            ))}
          </div>
        </header>
        {mode === "source" && (
          <>
            <p className="muted small">Click a line number to comment on it; shift-click another to comment on the range.</p>
            <div className="doc">
              {lines.map((text, i) => {
                const n = i + 1;
                return (
                  <div key={n}>
                    <div className={`doc-line ${selected(n) ? "sel" : ""} ${covered(n) ? "has-thread" : ""}`}>
                      <button className="ln mono" onClick={(e) => clickLine(n, e.shiftKey)} title={`comment on line ${String(n)}`}>
                        {n}
                      </button>
                      <span className="mono text">{text || " "}</span>
                    </div>
                    {selection && selection.end === n && (
                      <CommentBox
                        label={selection.start === selection.end ? `line ${String(n)}` : `lines ${String(selection.start)}–${String(selection.end)}`}
                        onCancel={() => {
                          setSelection(null);
                          setAnchorStart(null);
                        }}
                        onSave={(body) =>
                          addThread(body, { start: selection.start, end: selection.end, quote: lines.slice(selection.start - 1, selection.end).join("\n") })
                        }
                      />
                    )}
                    {(byEnd.get(n) ?? []).map((t) => (
                      <div key={t.id} className="inline-thread">
                        <ThreadView t={t} onDelete={() => setDraft({ ...draft, threads: draft.threads.filter((x) => x.id !== t.id) })} />
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </>
        )}
        {mode === "preview" && (
          <div className="markdown doc-preview">
            <Markdown>{item.body}</Markdown>
          </div>
        )}
        {mode === "changes" && diff && (
          <div className="doc">
            {diff.map((d, i) => (
              <div key={i} className={`doc-line diff-${d.kind}`}>
                <span className="ln mono">{d.newLine ?? ""}</span>
                <span className="mono sign">{d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "}</span>
                <span className="mono text">{d.text || " "}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <header>
          <h2>Your review</h2>
          <span className="muted small">
            {draft.threads.length} comment{draft.threads.length === 1 ? "" : "s"}
          </span>
        </header>
        <div className="threads">
          {draft.threads
            .filter((t) => !t.anchor)
            .map((t) => (
              <ThreadView key={t.id} t={t} onDelete={() => setDraft({ ...draft, threads: draft.threads.filter((x) => x.id !== t.id) })} />
            ))}
          {whole ? (
            <CommentBox label="on the whole document" onCancel={() => setWhole(false)} onSave={(body) => addThread(body, null)} />
          ) : (
            <button onClick={() => setWhole(true)}>comment on the whole document</button>
          )}
        </div>
        <div className="form wide">
          <label>
            <span>Summary (optional)</span>
            <textarea rows={2} value={draft.comment} onChange={(e) => setDraft({ ...draft, comment: e.target.value })} />
          </label>
          <div className="row">
            {item.options.map((o) => (
              <button key={o} disabled={busy} className={o.startsWith("approve") ? "primary" : ""} onClick={() => submit(o)}>
                {o}
              </button>
            ))}
            {error && <span className="error">{error}</span>}
          </div>
        </div>
      </section>
    </>
  );
}
