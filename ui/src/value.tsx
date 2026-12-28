// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState, type CSSProperties } from "react";
import type { Json } from "./api.ts";
import { Rich } from "./rich.tsx";

/**
 * Data shown for reading, not as JSON: text as text, lists as lists, records
 * as fields; long text and big lists closed to a line until asked for.
 */

const SHORT = 160;
const LIST = 4;

/** `"a long text…"` closed, the whole of it (sniffed: markdown rendered) when opened. */
function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (open)
    return (
      <div className="value-long">
        <Rich value={text} compact />
        <button className="linkish text-xs" onClick={() => setOpen(false)}>
          fold
        </button>
      </div>
    );
  return (
    <button className="value-more" onClick={() => setOpen(true)} title={`${String(text.length)} characters: show all`}>
      {text.slice(0, SHORT).replace(/\s+/g, " ")}… <span className="text-muted">({String(text.length)} chars)</span>
    </button>
  );
}

const isPlain = (v: Json): v is string | number | boolean | null => v === null || typeof v !== "object";

/** One value, readably. `depth` closes nested records sooner. */
export function Value({ v, depth = 0 }: { v: Json | undefined; depth?: number }) {
  const [all, setAll] = useState(false);
  if (v === undefined) return <span className="text-muted">(not set)</span>;
  if (v === null) return <span className="text-muted">empty</span>;
  if (typeof v === "boolean") return <span className="value-chip">{v ? "yes" : "no"}</span>;
  if (typeof v === "number") return <span className="tabular-nums">{v}</span>;
  if (typeof v === "string") {
    if (v === "") return <span className="text-muted">""</span>;
    return v.length > SHORT || v.includes("\n") ? <LongText text={v} /> : <span className="[overflow-wrap:anywhere]">{v}</span>;
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return <span className="text-muted">none</span>;
    if (v.every(isPlain) && JSON.stringify(v).length <= SHORT) {
      return (
        <span className="flex flex-wrap gap-1">
          {v.map((x, i) => (
            <span key={i} className="value-chip">
              {x === null ? "empty" : String(x)}
            </span>
          ))}
        </span>
      );
    }
    const shown = all ? v : v.slice(0, LIST);
    return (
      <div>
        <ol className="value-list" style={{ "--value-n": `${String(String(shown.length).length + 1)}ch` } as CSSProperties}>
          {shown.map((x, i) => (
            <li key={i}>
              <div className="min-w-0">
                <Value v={x} depth={depth + 1} />
              </div>
            </li>
          ))}
        </ol>
        {v.length > LIST && (
          <button className="linkish text-xs" onClick={() => setAll(!all)}>
            {all ? "fewer" : `${String(v.length - LIST)} more (${String(v.length)} in all)`}
          </button>
        )}
      </div>
    );
  }
  const entries = Object.entries(v);
  if (entries.length === 0) return <span className="text-muted">nothing</span>;
  const fields = <Fields data={v} depth={depth + 1} />;
  if (depth < 1) return fields;
  return (
    <details className="value-nested">
      <summary className="cursor-pointer">{headline(v) ?? <span className="text-muted">{entries.length} fields: {entries.map(([k]) => k).slice(0, 5).join(", ")}{entries.length > 5 ? ", …" : ""}</span>}</summary>
      {fields}
    </details>
  );
}

/** What a closed record is called: its title, name, question… cut to a line; null when it has none. */
function headline(v: Record<string, Json>): string | null {
  for (const k of ["title", "name", "question", "label", "summary", "description", "id"]) {
    const x = v[k];
    if (typeof x === "string" && x) return x.length > 120 ? `${x.slice(0, 120)}…` : x;
  }
  return null;
}

/** A record as a list of fields, each value readably. */
export function Fields({ data, depth = 0 }: { data: Record<string, Json>; depth?: number }) {
  return (
    <dl className="value-fields">
      {Object.entries(data).map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>
            <Value v={v} depth={depth} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
