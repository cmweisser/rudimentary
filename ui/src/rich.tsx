// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { memo, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { kindOf, parseJson, type Kind } from "./sniff.ts";

/**
 * Text as what it is: JSON highlighted, markdown rendered (tables too), plain
 * text kept as it is; with a switch to the raw text wherever the view differs
 * from it. Used for every value the dashboard shows that an agent or a
 * workflow wrote: artifacts, data, journal results, transcripts, questions.
 */

/**
 * Markdown with GitHub's extensions (tables, task lists, strikethrough, autolinks).
 * Memoized on the text: parsing is the costly part, and a page that re-renders
 * (a poll, a ticking clock, a keystroke) should not parse unchanged text again.
 */
export const Md = memo(function Md({ children }: { children: string }) {
  return <Markdown remarkPlugins={[remarkGfm]}>{children}</Markdown>;
});

const TOKEN = /("(?:\\.|[^"\\])*"(\s*:)?|\btrue\b|\bfalse\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

/** A long string value cut to its first `at` characters; a click shows all of it, for good. */
function Elided({ tok, at }: { tok: string; at: number }) {
  const [open, setOpen] = useState(false);
  if (open) return <span className="j-str">{tok}</span>;
  return (
    <button type="button" className="j-str j-elided" title={`${String(tok.length)} characters: show all`} onClick={() => setOpen(true)}>
      {tok.slice(0, at)}…"
    </button>
  );
}

/**
 * Pretty-printed JSON with its keys, strings, numbers and literals coloured.
 * With `elide`, string values longer than that many characters show cut short until clicked.
 */
export function JsonCode({ value, className = "", elide }: { value: unknown; className?: string; elide?: number }) {
  const text = (JSON.stringify(value, null, 2) as string | undefined) ?? "undefined";
  const out: ReactNode[] = [];
  // Keyed by content, so a string stays open when the data around it changes.
  const seen = new Map<string, number>();
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    const i = m.index;
    if (i > last) out.push(text.slice(last, i));
    const tok = m[0];
    const cls = tok.startsWith('"') ? (m[2] ? "j-key" : "j-str") : tok === "null" ? "j-null" : tok === "true" || tok === "false" ? "j-bool" : "j-num";
    if (m[2]) {
      const key = tok.slice(0, tok.length - m[2].length);
      out.push(
        <span key={i} className={cls}>
          {key}
        </span>,
        m[2],
      );
    } else if (elide !== undefined && cls === "j-str" && tok.length > elide + 2) {
      const n = (seen.get(tok) ?? 0) + 1;
      seen.set(tok, n);
      out.push(<Elided key={`${String(n)}:${tok}`} tok={tok} at={elide} />);
    } else {
      out.push(
        <span key={i} className={cls}>
          {tok}
        </span>,
      );
    }
    last = i + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <pre className={`json-code ${className}`}>{out}</pre>;
}

/**
 * A value shown by its kind, with a rendered/raw switch when the two differ.
 * `value` is a string (sniffed) or any JSON value (shown as JSON).
 * `force` overrides the sniffing, e.g. an artifact known to be markdown.
 */
export function Rich({
  value,
  force,
  className = "",
  compact = false,
  startRaw = false,
}: {
  value: unknown;
  force?: Kind;
  className?: string;
  compact?: boolean;
  /** Text that may be markdown but is more often code or output (a tool's result): shown raw, rendering one click away. */
  startRaw?: boolean;
}) {
  const sniffed = kindOf(value);
  const kind = force ?? sniffed.kind;
  // JSON is shown highlighted whatever the caller prefers: it is never mistaken for something else.
  const [raw, setRaw] = useState(startRaw && kind !== "json");
  const text = typeof value === "string" ? value : ((JSON.stringify(value, null, 2) as string | undefined) ?? "");
  // A JSON value (not a string) has no other raw form than its pretty text: no switch.
  const switchable = kind === "markdown" || (kind === "json" && typeof value === "string");
  const body =
    raw || kind === "text" ? (
      <pre className="rich-raw">{text}</pre>
    ) : kind === "json" ? (
      <JsonCode value={sniffed.json ?? parseJson(text) ?? value} />
    ) : (
      <div className="markdown rich-md">
        <Md>{text}</Md>
      </div>
    );
  return (
    <div className={`rich ${compact ? "rich-compact" : ""} ${className}`}>
      {switchable && (
        <div className="rich-switch" role="group" aria-label="view">
          <button className={raw ? "" : "on"} onClick={() => setRaw(false)} title={kind === "json" ? "highlighted JSON" : "rendered markdown"}>
            {kind === "json" ? "json" : "rendered"}
          </button>
          <button className={raw ? "on" : ""} onClick={() => setRaw(true)} title="the text as it was written">
            raw
          </button>
        </div>
      )}
      {body}
    </div>
  );
}
