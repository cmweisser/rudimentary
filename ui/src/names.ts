// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/* Pure helpers for names the dashboard shows; no JSX, so tests can import them. */

const STATE_COLORS = ["sky", "violet", "emerald", "amber", "rose", "cyan", "lime", "fuchsia", "orange", "indigo", "teal", "pink"];

/** A colour for a state name: picked from its hash, so the same name always gets the same one. */
export function stateColor(name: string): string {
  let h = 0x811c9dc5;
  for (const c of name) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return `var(--color-${STATE_COLORS[h % STATE_COLORS.length] ?? "slate"}-500)`;
}

/** A journal key is `<phase>/<counter>:<op>:<name>`, e.g. `run/2:step:view`; the name is what the code called it. */
export function journalKey(key: string): { phase: string; op: string; name: string } {
  const m = /^([^/]+)\/\d+:([^:]+):(.*)$/.exec(key);
  return m ? { phase: m[1] ?? "", op: m[2] ?? "", name: m[3] ?? "" } : { phase: "", op: "", name: key };
}

/** 45s, 12m, 3h 5m, 2d 4h. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${String(h)}h ${String(m % 60)}m` : `${String(h)}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${String(d)}d ${String(h % 24)}h` : `${String(d)}d`;
}

/** A stretch of a session's prompt, as the server keeps it (src/core/prompt.ts). */
export interface PromptPart {
  text: string;
  template?: string;
  var?: string;
  source?: string;
}

/** The templates a prompt is made of, in order of first use, with the variables filled into each. */
export function promptLegend(parts: PromptPart[]): { template: string | undefined; vars: string[] }[] {
  const out: { template: string | undefined; vars: string[] }[] = [];
  for (const p of parts) {
    let e = out.find((x) => x.template === p.template);
    if (!e) {
      e = { template: p.template, vars: [] };
      out.push(e);
    }
    if (p.var !== undefined && !e.vars.includes(p.var)) e.vars.push(p.var);
  }
  return out;
}

export type TranscriptItem = { kind: "text" | "call" | "result"; text: string };
export interface TranscriptBlock {
  who: string;
  at: string;
  items: TranscriptItem[];
}

/**
 * ais's transcript text, in blocks: a line `── you  11:32:26` (or `agent`, …)
 * starts one; in it, `  → tool {…}` is a tool call, `  ← …` its result, and
 * the rest is text. null when the text is not in that shape.
 */
export function parseTranscript(text: string): TranscriptBlock[] | null {
  const blocks: TranscriptBlock[] = [];
  for (const line of text.split("\n")) {
    const head = /^── (\S+)\s+(\S.*?)\s*$/.exec(line);
    if (head) {
      blocks.push({ who: head[1] ?? "", at: head[2] ?? "", items: [] });
      continue;
    }
    const b = blocks.at(-1);
    if (!b) {
      if (line.trim()) return null;
      continue;
    }
    const tool = /^\s{0,4}(→|←|✗) ?(.*)$/.exec(line);
    if (tool) {
      b.items.push({ kind: tool[1] === "→" ? "call" : "result", text: tool[2] ?? "" });
      continue;
    }
    const last = b.items.at(-1);
    if (last?.kind === "text") last.text += `\n${line}`;
    else if (line.trim() || last) b.items.push({ kind: "text", text: line });
  }
  for (const b of blocks) {
    for (const it of b.items) it.text = it.text.replace(/\n+$/, "");
    b.items = b.items.filter((it) => it.text.trim() !== "");
  }
  return blocks.length ? blocks : null;
}

type J = null | boolean | number | string | J[] | { [k: string]: J };

/** Top-level keys of `after` that differ from `before` (both objects); otherwise the whole value as one change. */
export function dataDiff(before: J, after: J): { key: string; kind: "added" | "removed" | "changed"; before?: J; after?: J }[] {
  const obj = (v: J): v is { [k: string]: J } => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!obj(before) || !obj(after)) return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ key: "(data)", kind: "changed", before, after }];
  const out: ReturnType<typeof dataDiff> = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[k];
    const b = after[k];
    if (a === undefined && b !== undefined) out.push({ key: k, kind: "added", after: b });
    else if (b === undefined && a !== undefined) out.push({ key: k, kind: "removed", before: a });
    else if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ key: k, kind: "changed", ...(a === undefined ? {} : { before: a }), ...(b === undefined ? {} : { after: b }) });
  }
  return out;
}
