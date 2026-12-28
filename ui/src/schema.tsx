// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useState, type ReactNode } from "react";
import type { Json, JsonSchema } from "./api.ts";
import { JsonCode } from "./rich.tsx";

/**
 * A JSON schema (as zod's toJSONSchema writes it) as a readable field list:
 * name, type, required, default, allowed values and description, nested
 * objects and arrays indented. "raw" shows the schema itself.
 */

function isNull(s: JsonSchema): boolean {
  return s.type === "null";
}

/** `T | null` written as anyOf, folded into "T, nullable". */
function unwrapNullable(s: JsonSchema): { schema: JsonSchema; nullable: boolean } {
  const alts = s.anyOf ?? s.oneOf;
  if (alts?.length === 2 && alts.some(isNull)) {
    const other = alts.find((a) => !isNull(a));
    if (other) return { schema: other, nullable: true };
  }
  return { schema: s, nullable: false };
}

function typeLabel(s: JsonSchema): string {
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((e) => JSON.stringify(e)).join(" | ");
  const alts = s.anyOf ?? s.oneOf;
  if (alts) return alts.map((a) => typeLabel(unwrapNullable(a).schema)).join(" | ");
  if (s.type === "array") return `${s.items ? typeLabel(s.items) : "any"}[]`;
  if (Array.isArray(s.type)) return s.type.join(" | ");
  if (s.type === "object" && !s.properties && s.additionalProperties && typeof s.additionalProperties === "object") {
    return `{ [key]: ${typeLabel(s.additionalProperties)} }`;
  }
  return s.type ?? "any";
}

/** A field's type in a few characters, for a chip: `string[]`, `"a" | "b"`, `number | null`. */
export function shortType(schema: JsonSchema): string {
  const { schema: s, nullable } = unwrapNullable(schema);
  return `${typeLabel(s)}${nullable ? " | null" : ""}`;
}

function constraints(s: JsonSchema): string[] {
  const out: string[] = [];
  if (s.format) out.push(s.format);
  if (s.suggestions?.length) out.push(`suggested: ${s.suggestions.map((v) => JSON.stringify(v)).join(", ")}`);
  if (s.pattern) out.push(`/${s.pattern}/`);
  if (s.minLength !== undefined) out.push(`min length ${String(s.minLength)}`);
  if (s.maxLength !== undefined) out.push(`max length ${String(s.maxLength)}`);
  if (s.minimum !== undefined) out.push(`≥ ${String(s.minimum)}`);
  if (s.exclusiveMinimum !== undefined) out.push(`> ${String(s.exclusiveMinimum)}`);
  if (s.maximum !== undefined) out.push(`≤ ${String(s.maximum)}`);
  if (s.exclusiveMaximum !== undefined) out.push(`< ${String(s.exclusiveMaximum)}`);
  if (s.minItems !== undefined) out.push(`≥ ${String(s.minItems)} items`);
  if (s.maxItems !== undefined) out.push(`≤ ${String(s.maxItems)} items`);
  return out;
}

/** The object schema a field's children come from, if it has any. */
function childrenOf(s: JsonSchema): JsonSchema | null {
  if (s.type === "object" && s.properties && Object.keys(s.properties).length > 0) return s;
  if (s.type === "array" && s.items) {
    const item = unwrapNullable(s.items).schema;
    if (item.type === "object" && item.properties) return item;
  }
  return null;
}

function Field({ name, schema, required }: { name: string; schema: JsonSchema; required: boolean }) {
  const { schema: s, nullable } = unwrapNullable(schema);
  const kids = childrenOf(s);
  const extra = constraints(s);
  return (
    <li>
      <div className="schema-field">
        <span className="mono schema-name">{name}</span>
        <span className="mono schema-type">{typeLabel(s)}</span>
        {nullable && <span className="schema-tag">nullable</span>}
        {required ? <span className="schema-tag schema-required">required</span> : <span className="schema-tag">optional</span>}
        {schema.default !== undefined && <span className="schema-tag mono">default {JSON.stringify(schema.default)}</span>}
        {extra.map((c) => (
          <span key={c} className="schema-tag mono">
            {c}
          </span>
        ))}
      </div>
      {(schema.description ?? s.description) && <div className="muted small schema-desc">{schema.description ?? s.description}</div>}
      {kids && <Fields schema={kids} />}
    </li>
  );
}

function Fields({ schema }: { schema: JsonSchema }) {
  const req = new Set(schema.required ?? []);
  return (
    <ul className="schema">
      {Object.entries(schema.properties ?? {}).map(([k, p]) => (
        <Field key={k} name={k} schema={p} required={req.has(k)} />
      ))}
    </ul>
  );
}

/** The schema as a field list, with a toggle to the raw JSON schema. */
export function SchemaView({ schema, empty = "No fields." }: { schema: JsonSchema | Json | null | undefined; empty?: ReactNode }) {
  const [raw, setRaw] = useState(false);
  const s = (schema ?? {}) as JsonSchema;
  const top = unwrapNullable(s).schema;
  const isObject = top.type === "object" && top.properties;
  const hasFields = isObject && Object.keys(top.properties ?? {}).length > 0;
  return (
    <div className="schema-view">
      <div className="row">
        {!isObject && <span className="mono small">{typeLabel(top)}</span>}
        {s.description && <span className="muted small">{s.description}</span>}
        <span className="spacer" />
        <button className="ghost" onClick={() => setRaw(!raw)}>
          {raw ? "fields" : "raw JSON schema"}
        </button>
      </div>
      {raw ? <JsonCode value={schema} /> : hasFields ? <Fields schema={top} /> : isObject ? <p className="muted small">{empty}</p> : null}
    </div>
  );
}
