// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { JsonSchema, StateInfo, StateManifest, Workflow } from "./workflow.ts";

/**
 * What a workflow's contracts say about its data, worked out for the
 * dashboard: per field, the states that write it and the states that read it,
 * and per move, the exits that take it. Only states with a contract count;
 * what the others do is code the dashboard cannot see.
 */

export type Source = "input" | "data";

export interface FieldFlow {
  /** `input.question`, `data.criteria`: the form `reads` uses. */
  key: string;
  name: string;
  source: Source;
  /** Its schema in the workflow's input or data schema; null when only a contract names it. */
  schema: JsonSchema | null;
  /** States that declare writing it (data only: input is set when the routine starts). */
  writers: string[];
  /** States that declare reading it. */
  readers: string[];
  /** Part of what the workflow hands back to the routine that started it. */
  inResult: boolean;
  /** Something a person debugging the flow should look at, or null. */
  note: string | null;
}

export const contractOf = (s: StateInfo): StateManifest | null => s.contract ?? null;

/** What a state is, in a word or two: the block it is built with, or why it has no contract. */
export function kindLabel(s: StateInfo): string {
  const c = contractOf(s);
  if (c) return { state: "code", agent: "agent step", decision: "decision", fanOut: "fan-out", loop: "critique loop" }[c.kind];
  if (s.terminal) return "final";
  if (s.manual) return "manual";
  return "no contract";
}

/** States that run code but declare no contract: what they read and write is unknown. */
export function uncontracted(wf: Workflow): StateInfo[] {
  return wf.states.filter((s) => !contractOf(s) && !s.terminal && !s.manual);
}

const props = (s: JsonSchema | null | undefined) => s?.properties ?? {};

/** Whether `key` (`data.x` / `input.x`) is something the state reads or writes. */
export function touches(c: StateManifest | null, key: string): "write" | "read" | null {
  if (!c) return null;
  if (key.startsWith("data.") && c.writes.includes(key.slice(5))) return "write";
  return c.reads.includes(key) ? "read" : null;
}

function noteOf(f: Omit<FieldFlow, "note">, hasDefault: boolean, blind: boolean): string | null {
  const unsure = blind ? " by a contract" : "";
  if (f.source === "input") return f.readers.length ? null : `no state declares reading it${unsure}`;
  if (f.readers.length && !f.writers.length) return hasDefault ? `read, but only its default is ever there${unsure}` : `read, but no state declares writing it${unsure}`;
  if (f.writers.length && !f.readers.length && !f.inResult) return `written, but no state declares reading it${unsure}`;
  if (!f.writers.length && !f.readers.length) return `no contract names it`;
  return null;
}

/** Every input and data field with who writes and who reads it: input first, then data, each in schema order, then fields only a contract names. */
export function fieldFlow(wf: Workflow): FieldFlow[] {
  const order: { key: string; source: Source; name: string; schema: JsonSchema | null }[] = [];
  const seen = new Set<string>();
  const add = (source: Source, name: string, schema: JsonSchema | null) => {
    const key = `${source}.${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    order.push({ key, source, name, schema });
  };
  for (const [n, s] of Object.entries(props(wf.input))) add("input", n, s);
  for (const [n, s] of Object.entries(props(wf.data))) add("data", n, s);
  for (const s of wf.states) {
    const c = contractOf(s);
    if (!c) continue;
    for (const r of c.reads) {
      const [src, ...rest] = r.split(".");
      if ((src === "input" || src === "data") && rest.length) add(src, rest.join("."), null);
    }
    for (const w of c.writes) add("data", w, null);
  }
  const result = props(wf.result);
  const blind = uncontracted(wf).length > 0;
  return order.map((o) => {
    const writers: string[] = [];
    const readers: string[] = [];
    for (const s of wf.states) {
      const c = contractOf(s);
      // A state may both write a field and declare reading it (what it had before): it is in both lists.
      if (touches(c, o.key) === "write") writers.push(s.name);
      if (c?.reads.includes(o.key)) readers.push(s.name);
    }
    const f = { ...o, writers, readers, inResult: o.source === "data" && o.name in result };
    return { ...f, note: noteOf(f, o.schema?.default !== undefined, blind) };
  });
}

/** The exits that take `from` to `to`, by name (several when more than one leads there). */
export function exitNames(wf: Workflow, from: string, to: string): string[] {
  const s = wf.states.find((x) => x.name === from);
  const c = s ? contractOf(s) : null;
  return c ?c.exits.filter((x) => x.to === to).map((x) => x.name) : [];
}

/** How each state touches `key`, for marking the map. */
export function marksFor(wf: Workflow, key: string): Map<string, "write" | "read"> {
  const m = new Map<string, "write" | "read">();
  for (const s of wf.states) {
    const t = touches(contractOf(s), key);
    if (t) m.set(s.name, t);
  }
  return m;
}
