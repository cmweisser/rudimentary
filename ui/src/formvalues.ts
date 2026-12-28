// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Json, JsonSchema } from "./shapes.ts";
import type { FormDraft } from "./drafts.ts";

/**
 * What a form holds while it is being filled in, and the values it sends: one
 * string per field (nested for objects), turned into JSON on submit. A list
 * field is one entry per line, whether it is typed into a text box or ticked
 * as checkboxes, so both send the same array.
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
  if (p.type !== "array" || !p.items) return undefined;
  const { enum: values, anyOf, oneOf } = p.items;
  if (values) return values.length > 0 && values.every((v) => typeof v === "string") ? values.map((value) => ({ value })) : undefined;
  const alts = anyOf ?? oneOf;
  if (!alts?.length || !alts.every((a) => typeof a.const === "string")) return undefined;
  return alts.map((a) => ({ value: a.const as string, ...(a.description === undefined ? {} : { description: a.description }) }));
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
    else if (p.type === "string" || p.enum) out[k] = d;
    else if (isStringArray(p)) out[k] = picked(d);
    else out[k] = JSON.parse(d) as Json;
  }
  return out;
}
