// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { evidenceTarget, type EvidenceItem, type EvidenceTarget } from "./decisions.ts";
import { TranscriptView } from "./inspect.tsx";
import { Md } from "./rich.tsx";
import { to } from "./route.ts";

/**
 * Labelled links: a decision card's evidence, an ask's sources. Pages
 * (routines, visits, workflows) are links; transcripts, documents and source
 * files open in place below the list, one at a time.
 */
export function EvidenceList({ items, routineId, title }: { items: EvidenceItem[]; routineId: string | null; title: string }) {
  const [open, setOpen] = useState<number | null>(null);
  const opened = open === null ? null : items[open];
  const target = opened?.ref ? evidenceTarget(opened.ref, routineId) : null;
  if (items.length === 0) return null;
  return (
    <div className="text-sm">
      <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">{title}</div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {items.map((e, i) => {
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
                  {label} <span className="text-muted">({kindOf(t)})</span> {open === i ? "▾" : "▸"}
                </button>
              )}
              {e.note && <span className="text-muted"> · {e.note}</span>}
            </li>
          );
        })}
      </ul>
      {target && <Opened target={target} />}
    </div>
  );
}

function kindOf(t: EvidenceTarget): string {
  if ("session" in t) return "transcript";
  if ("document" in t) return "document";
  if ("file" in t) return `${t.file.repo}@${t.file.sha.slice(0, 7)}:${t.file.path}${t.file.line === null ? "" : `:${String(t.file.line)}`}`;
  return "link";
}

function Opened({ target }: { target: EvidenceTarget }) {
  if ("session" in target) return <TranscriptView sessionId={target.session} live={false} />;
  if ("document" in target) return <DocumentView routine={target.routine} name={target.document} version={target.version} />;
  if ("file" in target) return <SourceView {...target.file} />;
  return null;
}

/** Fetch `path` once (again when it changes). */
function useOnce<T>(path: string): { data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    setData(null);
    setError(null);
    api<T>(path).then(
      (d) => {
        if (!stop) setData(d);
      },
      (e: unknown) => {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      stop = true;
    };
  }, [path]);
  return { data, error };
}

/** A document stored on a routine, read once and rendered. */
export function DocumentView({ routine, name, version }: { routine: string; name: string; version: number | null }) {
  const q = version === null ? "" : `?version=${String(version)}`;
  const { data: doc, error } = useOnce<{ version: number; body: string }>(`/api/routines/${routine}/documents/${encodeURIComponent(name)}${q}`);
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

/** A source file at a commit, from the server's checkouts, around the line named (or from the top). */
export function SourceView({ repo, sha, path, line }: { repo: string; sha: string; path: string; line: number | null }) {
  const { data, error } = useOnce<{ text: string }>(`/api/source/file?repo=${encodeURIComponent(repo)}&sha=${encodeURIComponent(sha)}&path=${encodeURIComponent(path)}`);
  const [all, setAll] = useState(false);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const lines = data.text.split("\n");
  const from = all || line === null ? 1 : Math.max(1, line - 15);
  const until = all ? lines.length : line === null ? Math.min(lines.length, 80) : Math.min(lines.length, line + 25);
  return (
    <div className="mt-2">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-3 text-xs text-muted">
        <span className="font-mono">
          {repo}@{sha.slice(0, 7)}:{path}
        </span>
        <span>
          lines {from}–{until} of {lines.length}
        </span>
        {(from > 1 || until < lines.length) && (
          <button type="button" className="linkish" onClick={() => setAll(true)}>
            whole file
          </button>
        )}
      </div>
      <pre className="source-view">
        {lines.slice(from - 1, until).map((l, i) => (
          <div key={i} className={from + i === line ? "source-hit" : ""}>
            <span className="source-ln">{from + i}</span>
            {l}
          </div>
        ))}
      </pre>
    </div>
  );
}
