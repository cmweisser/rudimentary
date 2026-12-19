import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { evidenceTarget, type DecisionCard } from "./decisions.ts";
import { TranscriptView } from "./inspect.tsx";
import { Md } from "./rich.tsx";
import { to } from "./route.ts";
import { useAction } from "./ui.tsx";

/**
 * A decision card (`wait.decision`, the `decision` block): what went wrong,
 * the evidence as links, the comment box, and one button per option with
 * what it does beside it. Documents and transcripts open in place.
 */
export function DecisionView({ card, itemId, routineId }: { card: DecisionCard; itemId: string; routineId: string | null }) {
  const [comment, setComment] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const [run, error, busy] = useAction();
  const opened = open === null ? null : card.evidence[open];
  const target = opened?.ref ? evidenceTarget(opened.ref, routineId) : null;
  return (
    <div className="flex flex-col gap-3">
      <div className="markdown">
        <Md>{card.reason}</Md>
      </div>
      {card.evidence.length > 0 && (
        <div className="text-sm">
          <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Evidence</div>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {card.evidence.map((e, i) => {
              const t = e.ref ? evidenceTarget(e.ref, routineId) : null;
              const label = e.label || "(no label)";
              return (
                <li key={i} className="[overflow-wrap:anywhere]">
                  {!t ? (
                    <span className="inline-block [&_p]:m-0">
                      <Md>{label}</Md>
                    </span>
                  ) : "page" in t ? (
                    <a href={to(t.page)}>{label}</a>
                  ) : "href" in t ? (
                    <a href={t.href} target="_blank" rel="noreferrer">
                      {label} ↗
                    </a>
                  ) : (
                    <button type="button" className="evidence-link" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>
                      {label} {"session" in t ? "(transcript)" : "(document)"} {open === i ? "▾" : "▸"}
                    </button>
                  )}
                  {e.note && <span className="text-muted"> · {e.note}</span>}
                </li>
              );
            })}
          </ul>
          {target && "session" in target && <TranscriptView sessionId={target.session} live={false} />}
          {target && "document" in target && <DocumentView routine={target.routine} name={target.document} version={target.version} />}
        </div>
      )}
      <textarea placeholder="Comment (optional): passed back to the workflow" value={comment} onChange={(e) => setComment(e.target.value)} rows={2} />
      <div className="flex flex-col gap-2">
        {card.options.map((o, i) => (
          <div key={o.name} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <button
              disabled={busy}
              className={`shrink-0 ${i === 0 ? "primary" : ""}`}
              onClick={() => run(() => api(`/api/attention/${itemId}/resolve`, { decision: o.name, comment }))}
            >
              {o.label}
            </button>
            <span className="min-w-0 flex-1 basis-60 text-sm text-muted">{o.consequence}</span>
          </div>
        ))}
        {error && <span className="error">{error}</span>}
      </div>
    </div>
  );
}

/** A document stored on a routine, read once and rendered. */
function DocumentView({ routine, name, version }: { routine: string; name: string; version: number | null }) {
  const [doc, setDoc] = useState<{ version: number; body: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    setDoc(null);
    setError(null);
    const q = version === null ? "" : `?version=${String(version)}`;
    api<{ version: number; body: string }>(`/api/routines/${routine}/documents/${encodeURIComponent(name)}${q}`).then(
      (d) => {
        if (!stop) setDoc(d);
      },
      (e: unknown) => {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      stop = true;
    };
  }, [routine, name, version]);
  if (error) return <p className="error">{error}</p>;
  if (!doc) return <p className="muted">Loading…</p>;
  return (
    <div className="mt-2">
      <div className="mb-1 text-xs text-muted">
        {name} v{doc.version}
      </div>
      <div className="markdown">
        <Md>{doc.body}</Md>
      </div>
    </div>
  );
}
