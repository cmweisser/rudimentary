import { useId, useState, type ReactNode } from "react";
import type { Json, JsonSchema } from "./api.ts";

/**
 * A form for a JSON schema as zod's toJSONSchema writes it: strings, numbers,
 * integers, booleans, enums, arrays of strings (one per line), nested
 * objects. Anything else is edited as JSON. Labels come from `description`.
 */

interface Draft {
  [key: string]: string | Draft;
}

function initialDraft(schema: JsonSchema, initial: Json | undefined): Draft {
  const out: Draft = {};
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

function isStringArray(p: JsonSchema): boolean {
  return p.type === "array" && (p.items?.type === "string" || p.items?.enum !== undefined);
}

function convert(schema: JsonSchema, draft: Draft): Record<string, Json> {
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
    else if (isStringArray(p)) out[k] = d.split("\n").map((l) => l.trim()).filter(Boolean);
    else out[k] = JSON.parse(d) as Json;
  }
  return out;
}

function Fields({ schema, draft, onChange, prefix }: { schema: JsonSchema; draft: Draft; onChange: (d: Draft) => void; prefix: string }) {
  return (
    <>
      {Object.entries(schema.properties ?? {}).map(([k, p]) => {
        const required = schema.required?.includes(k) && p.default === undefined;
        const label = (
          <span>
            {p.description ?? k}
            {required ? " *" : ""}
            {p.description && <span className="muted small mono"> {k}</span>}
          </span>
        );
        const value = draft[k];
        if (p.type === "object" && p.properties && typeof value === "object") {
          return (
            <fieldset key={k}>
              <legend>{p.description ?? k}</legend>
              <Fields schema={p} draft={value} prefix={`${prefix}${k}.`} onChange={(v) => onChange({ ...draft, [k]: v })} />
            </fieldset>
          );
        }
        const text = typeof value === "string" ? value : "";
        const set = (v: string) => onChange({ ...draft, [k]: v });
        const id = `${prefix}${k}`;
        let input;
        if (p.enum) {
          input = (
            <select id={id} value={text} onChange={(e) => set(e.target.value)}>
              <option value="">—</option>
              {p.enum.map((o) => {
                const v = typeof o === "string" ? o : JSON.stringify(o);
                return (
                  <option key={v} value={v}>
                    {v}
                  </option>
                );
              })}
            </select>
          );
        } else if (p.type === "boolean") {
          input = (
            <select id={id} value={text} onChange={(e) => set(e.target.value)}>
              <option value="">—</option>
              <option value="true">yes</option>
              <option value="false">no</option>
            </select>
          );
        } else if (p.type === "number" || p.type === "integer") {
          input = <input id={id} type="number" step={p.type === "integer" ? 1 : "any"} value={text} onChange={(e) => set(e.target.value)} />;
        } else if (p.type === "string" && !p.maxLength) {
          input = <textarea id={id} rows={Math.min(8, Math.max(2, text.split("\n").length))} value={text} onChange={(e) => set(e.target.value)} />;
        } else if (p.type === "string") {
          input = <input id={id} value={text} onChange={(e) => set(e.target.value)} />;
        } else {
          input = (
            <textarea
              id={id}
              className={isStringArray(p) ? "" : "mono"}
              rows={3}
              placeholder={isStringArray(p) ? "one per line" : "JSON"}
              value={text}
              onChange={(e) => set(e.target.value)}
            />
          );
        }
        return (
          <label key={k} htmlFor={id}>
            {label}
            {input}
          </label>
        );
      })}
    </>
  );
}

export function JsonForm({
  schema,
  initial,
  submit,
  busy,
  onSubmit,
  extra,
}: {
  schema: JsonSchema;
  initial?: Json;
  submit: string;
  busy: boolean;
  onSubmit: (values: Record<string, Json>) => void;
  extra?: ReactNode;
}) {
  const [draft, setDraft] = useState<Draft>(() => initialDraft(schema, initial));
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          setError(null);
          onSubmit(convert(schema, draft));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }}
    >
      <Fields schema={schema} draft={draft} onChange={setDraft} prefix={`${id}-`} />
      {extra}
      <div className="row">
        <button className="primary" disabled={busy}>
          {submit}
        </button>
        {error && <span className="error">{error}</span>}
      </div>
    </form>
  );
}
