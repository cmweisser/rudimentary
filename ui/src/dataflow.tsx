// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState } from "react";
import type { Workflow } from "./api.ts";
import { type Focus, StateChip } from "./contract.tsx";
import { type FieldFlow, contractOf, fieldFlow, touches, uncontracted } from "./flow.ts";
import { shortType } from "./schema.tsx";

/**
 * The information flow of a workflow: per input and data field, the states
 * that write it and the states that read it, from their contracts. Pointing
 * at a field marks them on the map; a selected state lights the fields it
 * touches.
 */

function Who({ wf, names, tone, focus, none }: { wf: Workflow; names: string[]; tone: "write" | "read"; focus: Focus; none: string }) {
  if (!names.length) return <span className="text-xs text-muted">{none}</span>;
  return (
    <span className="chips">
      {names.map((n) => (
        <StateChip key={n} wf={wf} name={n} focus={focus} tone={tone} />
      ))}
    </span>
  );
}

function Row({ wf, f, focus, touch, pinned, onPin }: { wf: Workflow; f: FieldFlow; focus: Focus; touch: "write" | "read" | null; pinned: boolean; onPin: () => void }) {
  return (
    <div className={`flow-row ${pinned || touch ? "on" : ""}`} onMouseEnter={() => focus.hoverField(f.key)} onMouseLeave={() => focus.hoverField(null)}>
      <div className="min-w-0">
        <button className={`ghost !px-0 !py-0 text-left ${pinned ? "text-accent" : ""}`} onClick={onPin} title={pinned ? "unpin" : "keep it marked on the map"} aria-pressed={pinned}>
          <span className="font-mono font-semibold">
            {f.source === "input" && <span className="font-normal text-muted">input.</span>}
            {f.name}
          </span>
        </button>{" "}
        {f.schema && <span className="font-mono text-xs text-accent">{shortType(f.schema)}</span>}{" "}
        {f.inResult && <span className="schema-tag" title="part of the workflow's result: what the routine that started it gets">result</span>}
        {touch && <span className={`schema-tag flow-${touch}`}>{touch === "write" ? "written here" : "read here"}</span>}
        {f.schema?.description && <div className="text-xs text-muted">{f.schema.description}</div>}
        {f.note && <div className="text-xs text-warn">{f.note}</div>}
      </div>
      <div className="min-w-0">
        <span className="mr-1 text-xs text-muted md:hidden">written by</span>
        {f.source === "input" ? <span className="text-xs text-muted">the start: what the routine is started with</span> : <Who wf={wf} names={f.writers} tone="write" focus={focus} none="no state declares it" />}
      </div>
      <div className="min-w-0">
        <span className="mr-1 text-xs text-muted md:hidden">read by</span>
        <Who wf={wf} names={f.readers} tone="read" focus={focus} none="no state declares it" />
      </div>
    </div>
  );
}

export function DataFlow({ wf, focus, selected, onPin }: { wf: Workflow; focus: Focus; selected: string | null; onPin: (key: string | null) => void }) {
  const [filter, setFilter] = useState("");
  const all = fieldFlow(wf);
  const blind = uncontracted(wf);
  const sel = wf.states.find((s) => s.name === selected);
  const c = sel ? contractOf(sel) : null;
  const q = filter.trim().toLowerCase();
  const rows = all.filter((f) => !q || f.key.toLowerCase().includes(q) || f.writers.some((w) => w.toLowerCase().includes(q)) || f.readers.some((r) => r.toLowerCase().includes(q)));
  if (!all.length) return <p className="px-4 py-3 text-sm text-muted">The workflow has no input or data fields, and no contract names any.</p>;
  return (
    <div className="py-2">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 pb-2 text-xs text-muted">
        <span>
          <span className="flow-write font-semibold">writes</span> and <span className="flow-read font-semibold">reads</span>, as the states' contracts declare them. Point at a field to
          mark them on the map; click it to keep it marked.
        </span>
        <input className="ml-auto w-44 rounded border border-line bg-panel px-2 py-0.5 text-sm" placeholder="filter fields or states" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      {blind.length > 0 && (
        <p className="px-4 pb-2 text-xs text-warn">
          {blind.length} state{blind.length === 1 ? "" : "s"} run{blind.length === 1 ? "s" : ""} code without a contract ({blind.map((s) => s.title).join(", ")}): what {blind.length === 1 ? "it reads and writes" : "they read and write"} is
          not shown.
        </p>
      )}
      {sel && (
        <p className="px-4 pb-2 text-xs text-muted">{c ? `Lit: the fields ${sel.title} reads or writes.` : `${sel.title} has no contract: which fields it touches is not known.`}</p>
      )}
      <div className="flow-row flow-head">
        <span>Field</span>
        <span>Written by</span>
        <span>Read by</span>
      </div>
      {rows.map((f) => (
        <Row key={f.key} wf={wf} f={f} focus={focus} touch={touches(c, f.key)} pinned={focus.field === f.key} onPin={() => onPin(focus.field === f.key ? null : f.key)} />
      ))}
      {rows.length === 0 && <p className="px-4 py-2 text-sm text-muted">No field matches.</p>}
    </div>
  );
}
