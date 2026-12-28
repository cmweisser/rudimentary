// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Json, JsonSchema } from "./shapes.ts";
import type { FormDraft } from "./drafts.ts";

/**
 * What a form holds while it is being filled in, and the values it sends: one
 * string per field (nested for objects), turned into JSON on submit. A list
 * field is one entry per line, whether it is typed into a text box or ticked
 * as checkboxes, so both send the same array. A radio grid is an object
 * field: one string per row, sent as `{ row: value }`.
 */

export function initialDraft(schema: JsonSchema, initial: Json | undefined): FormDraft {
  const out: FormDraft = {};
  const init = initial && typeof initial === "object" && !Array.isArray(initial) ? initial : {};
  for (const [k, p] of Object.entries(schema.properties ?? {})) {
    const v = init[k] ?? p.default;
    if (p.type === "object" && p.properties) out[k] = initialDraft(p, v);
    else if (v === undefined) out[k] = "";
    else if (typeof v === "string") out[k] = v;
    else if (isStringArray(p) && Array.isArray(v)) out[k] = v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
    else out[k] = JSON.stringify(v);
  }
  return out;
}

export function isStringArray(p: JsonSchema): boolean {
  return p.type === "array" && (p.items?.type === "string" || p.items?.enum !== undefined || choices(p) !== undefined);
}

/** One box of a checkbox list: the value sent, and what the schema says about it. */
export interface Choice {
  value: string;
  description?: string;
}

/**
 * The fixed values a list field picks from, when there are any: `items.enum`
 * (`z.array(z.enum([…]))`), or `items.anyOf`/`oneOf` of string constants
 * (`z.array(z.union([z.literal("a").describe("…"), …]))`), which may describe
 * each value. Undefined for any other list, and for values that are not strings.
 */
export function choices(p: JsonSchema): Choice[] | undefined {
  return p.type === "array" && p.items ? stringChoices(p.items) : undefined;
}

/** The fixed string values one schema picks from: `enum`, or `anyOf`/`oneOf` of string constants (which may describe each). */
function stringChoices(p: JsonSchema): Choice[] | undefined {
  if (p.enum) return p.enum.length > 0 && p.enum.every((v) => typeof v === "string") ? p.enum.map((value) => ({ value })) : undefined;
  const alts = p.anyOf ?? p.oneOf;
  if (!alts?.length || !alts.every((a) => typeof a.const === "string")) return undefined;
  return alts.map((a) => ({ value: a.const as string, ...(a.description === undefined ? {} : { description: a.description }) }));
}

/** One row of a radio grid: the property it sets, its label, and the values it may take. */
export interface RadioRow {
  key: string;
  label: string;
  allowed: string[];
}

/** A radio grid: the columns (every value any row may take) and the rows. */
export interface RadioGrid {
  columns: { value: string; label: string }[];
  rows: RadioRow[];
}

/**
 * An object whose properties each pick one of a few fixed strings
 * (`z.object({ a: z.enum([…]), b: z.enum([…]) })`), read as a radio per
 * property and value: one row per property, labelled by its description (or
 * key), one column per value. A row may allow only some of the values; the
 * columns are all of them, in the order of the row that allows the most, then
 * any others as they come. A value's column is labelled by its description
 * when a row writes it as `z.literal("x").describe("…")`, else by the value.
 * Undefined for an object with any other kind of property.
 */
export function radioGrid(p: JsonSchema): RadioGrid | undefined {
  if (p.type !== "object" || !p.properties) return undefined;
  const props = Object.entries(p.properties);
  if (props.length === 0) return undefined;
  const rows: (RadioRow & { choices: Choice[] })[] = [];
  for (const [key, q] of props) {
    const cs = stringChoices(q);
    if (!cs) return undefined;
    rows.push({ key, label: q.description ?? key, allowed: cs.map((c) => c.value), choices: cs });
  }
  const labels = new Map<string, string>();
  for (const r of [...rows].sort((a, b) => b.allowed.length - a.allowed.length)) {
    for (const c of r.choices) {
      if (!labels.has(c.value) || (labels.get(c.value) === c.value && c.description !== undefined)) labels.set(c.value, c.description ?? c.value);
    }
  }
  return { columns: [...labels].map(([value, label]) => ({ value, label })), rows: rows.map(({ key, label, allowed }) => ({ key, label, allowed })) };
}

/** The values ticked in a list field's draft. */
export function picked(draft: string): string[] {
  return draft.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** The draft after ticking or unticking `value`: the ticked values in the schema's order. */
export function toggle(draft: string, options: Choice[], value: string, on: boolean): string {
  const now = new Set(picked(draft));
  if (on) now.add(value);
  else now.delete(value);
  return options.filter((o) => now.has(o.value)).map((o) => o.value).join("\n");
}

export function convert(schema: JsonSchema, draft: FormDraft): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const [k, p] of Object.entries(schema.properties ?? {})) {
    const d = draft[k];
    if (d === undefined) continue;
    if (typeof d !== "string") {
      out[k] = convert(p, d);
      continue;
    }
    if (d === "") continue;
    if (p.type === "number" || p.type === "integer") out[k] = Number(d);
    else if (p.type === "boolean") out[k] = d === "true";
    else if (p.type === "string" || p.enum || stringChoices(p)) out[k] = d;
    else if (isStringArray(p)) out[k] = picked(d);
    else out[k] = JSON.parse(d) as Json;
  }
  return out;
}
