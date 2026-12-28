// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { Json, JsonSchema } from "./api.ts";
import { loadDraft, mergeDraft, saveDraft, type FormDraft } from "./drafts.ts";
import { choices, convert, initialDraft, isStringArray, picked, radioGrid, toggle, type Choice, type RadioGrid } from "./formvalues.ts";

/**
 * A form for a JSON schema as zod's toJSONSchema writes it: strings, numbers,
 * integers, booleans, enums, strings with suggestions (a menu, plus "other…"
 * to type one), arrays of fixed values (checkboxes), other arrays of strings
 * (one per line), objects of fixed-value properties (a radio grid), other
 * nested objects. Anything else is edited as JSON. Labels
 * come from `description`.
 */

type Draft = FormDraft;

/** `code` spans in a label, as the schema's descriptions use them. */
function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`)/).map((part, i) =>
        part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
          <code key={i} className="rounded bg-code px-1 py-px font-mono text-[0.85em]">
            {part.slice(1, -1)}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** Fit a textarea's height to its text (field-sizing: content is not everywhere yet). */
function grow(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${String(el.scrollHeight + 2)}px`;
}

export const CONTROL =
  "w-full rounded-lg border border-line bg-bg px-3 py-2 text-[15px] leading-relaxed text-fg shadow-[inset_0_1px_2px_rgb(0_0_0/0.04)] outline-none transition-[border-color,box-shadow] placeholder:text-muted/70 focus:border-accent focus:ring-3 focus:ring-[color-mix(in_oklab,var(--accent)_22%,transparent)]";

/** The menu entry that switches a suggestions field to typing. */
const OTHER = "\u0000other";

/**
 * An open choice: the suggestions in a menu, and "other…" for a text box. A
 * value that is not one of them (typed earlier, or preset) opens in the text
 * box; switching to "other…" keeps the picked value there to edit.
 */
function Suggest({ id, options, value, onChange }: { id: string; options: string[]; value: string; onChange: (v: string) => void }) {
  const [typing, setTyping] = useState(() => value !== "" && !options.includes(value));
  return (
    <div className="flex flex-col gap-2">
      <select
        id={id}
        className={`${CONTROL} max-w-sm`}
        value={typing ? OTHER : value}
        onChange={(e) => {
          if (e.target.value === OTHER) setTyping(true);
          else {
            setTyping(false);
            onChange(e.target.value);
          }
        }}
      >
        <option value="">—</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
        <option value={OTHER}>other…</option>
      </select>
      {typing && <input aria-label="your value" className={`${CONTROL} max-w-sm`} autoFocus placeholder="type a value" value={value} onChange={(e) => onChange(e.target.value)} />}
    </div>
  );
}

/**
 * A list of fixed values as checkboxes, one per value, in a fieldset named by
 * the field's label (`legend`, read by screen readers; the visible heading is
 * drawn with the other fields'). The draft stays one ticked value per line.
 */
function Checkboxes({ id, legend, options, value, onChange }: { id: string; legend: string; options: Choice[]; value: string; onChange: (v: string) => void }) {
  const on = new Set(picked(value));
  return (
    <fieldset id={id} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
      <legend className="sr-only">{legend}</legend>
      {options.map((o) => (
        <label
          key={o.value}
          className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-panel px-3 py-2 text-[15px] leading-snug text-fg hover:border-accent has-checked:border-accent has-focus-visible:ring-3 has-focus-visible:ring-[color-mix(in_oklab,var(--accent)_22%,transparent)]"
        >
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" value={o.value} checked={on.has(o.value)} onChange={(e) => onChange(toggle(value, options, o.value, e.target.checked))} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span>{o.value}</span>
            {o.description && (
              <span className="text-sm text-muted">
                <Inline text={o.description} />
              </span>
            )}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * An object of fixed-value properties as a grid of radios: a row per property,
 * a column per value. Each row is its own fieldset (named by its label, with
 * native radios sharing a name, so arrow keys move within the row); a value
 * the row does not allow leaves its cell empty. Wide, the values head the
 * columns and the cells are bare radios named by them; narrow, each row
 * stacks its label over its choices, each labelled.
 */
function Radios({ id, legend, grid, value, onChange }: { id: string; legend: string; grid: RadioGrid; value: Draft; onChange: (v: Draft) => void }) {
  // Every row lays out its own grid with the same columns, so the cells line up under the heads (fieldsets do not take subgrid).
  const columns = { gridTemplateColumns: `minmax(0,1fr) repeat(${String(grid.columns.length)}, 6.5rem)` };
  return (
    <fieldset id={id} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0 sm:gap-0">
      <legend className="sr-only">{legend}</legend>
      <div aria-hidden className="hidden items-end gap-x-1 pb-1.5 text-xs font-medium text-muted sm:grid" style={columns}>
        <span />
        {grid.columns.map((c) => (
          <span key={c.value} className="px-1 text-center leading-tight">
            <Inline text={c.label} />
          </span>
        ))}
      </div>
      {grid.rows.map((r) => {
        const chosen = typeof value[r.key] === "string" ? value[r.key] : "";
        const name = `${id}-${r.key}`;
        return (
          <fieldset key={r.key} className="m-0 min-w-0 rounded-lg border border-line bg-panel px-3 py-2.5 sm:rounded-none sm:border-x-0 sm:border-b-0 sm:bg-transparent sm:px-0 sm:py-1.5">
            <legend className="sr-only">{r.label}</legend>
            <div className="flex min-w-0 flex-col gap-2 sm:grid sm:items-center sm:gap-x-1 sm:gap-y-0" style={columns}>
              <div aria-hidden className="min-w-0 text-[15px] leading-snug text-fg sm:pr-3">
                <Inline text={r.label} />
              </div>
              <div className="flex flex-wrap gap-2 sm:contents">
                {grid.columns.map((c) =>
                  r.allowed.includes(c.value) ? (
                    <label
                      key={c.value}
                      className="flex cursor-pointer items-center gap-2 rounded-full border border-line px-3 py-1 text-sm text-fg hover:border-accent has-checked:border-accent has-focus-visible:ring-3 has-focus-visible:ring-[color-mix(in_oklab,var(--accent)_22%,transparent)] sm:h-9 sm:justify-center sm:rounded-lg sm:border-transparent sm:px-0 sm:has-checked:border-transparent sm:has-checked:bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]"
                    >
                      <input type="radio" className="size-4 shrink-0 accent-accent" name={name} value={c.value} checked={chosen === c.value} onChange={() => onChange({ ...value, [r.key]: c.value })} />
                      <span className="sm:sr-only">
                        <Inline text={c.label} />
                      </span>
                    </label>
                  ) : (
                    <span key={c.value} aria-hidden className="hidden text-center text-muted/50 sm:block">
                      –
                    </span>
                  ),
                )}
              </div>
            </div>
          </fieldset>
        );
      })}
    </fieldset>
  );
}

function Fields({
  schema,
  draft,
  onChange,
  prefix,
  numbered,
}: {
  schema: JsonSchema;
  draft: Draft;
  onChange: (d: Draft) => void;
  prefix: string;
  numbered: boolean;
}) {
  return (
    <>
      {Object.entries(schema.properties ?? {}).map(([k, p], i) => {
        const required = schema.required?.includes(k) && p.default === undefined;
        const value = draft[k];
        const grid = typeof value === "object" ? radioGrid(p) : undefined;
        if (p.type === "object" && p.properties && typeof value === "object" && !grid) {
          return (
            <fieldset key={k} className="m-0 flex flex-col gap-5 rounded-lg border border-line p-4">
              <legend className="px-1 text-sm font-medium">
                <Inline text={p.description ?? k} />
              </legend>
              <Fields schema={p} draft={value} prefix={`${prefix}${k}.`} numbered={false} onChange={(v) => onChange({ ...draft, [k]: v })} />
            </fieldset>
          );
        }
        const text = typeof value === "string" ? value : "";
        const set = (v: string) => onChange({ ...draft, [k]: v });
        const id = `${prefix}${k}`;
        const boxes = choices(p);
        // A checkbox list or radio grid is named by its fieldset's legend; the heading above it is only drawn.
        const Head = boxes || grid ? "div" : "label";
        let input;
        if (grid && typeof value === "object") {
          input = <Radios id={id} legend={`${p.description ?? k}${required ? "" : " (optional)"}`} grid={grid} value={value} onChange={(v) => onChange({ ...draft, [k]: v })} />;
        } else if (boxes) {
          input = <Checkboxes id={id} legend={`${p.description ?? k}${required ? "" : " (optional)"}`} options={boxes} value={text} onChange={set} />;
        } else if (p.type === "string" && p.suggestions?.length) {
          const options = p.suggestions.map((o) => (typeof o === "string" ? o : JSON.stringify(o)));
          input = <Suggest id={id} options={options} value={text} onChange={set} />;
        } else if (p.enum || p.type === "boolean") {
          const options = p.enum ? p.enum.map((o) => (typeof o === "string" ? o : JSON.stringify(o))) : ["true", "false"];
          const label = (o: string) => (p.type === "boolean" ? (o === "true" ? "yes" : "no") : o);
          // A few options read best as buttons; many as a menu.
          input =
            options.length <= 5 ? (
              <div className="flex flex-wrap gap-2" role="radiogroup" id={id}>
                {options.map((o) => (
                  <button
                    key={o}
                    type="button"
                    role="radio"
                    aria-checked={text === o}
                    onClick={() => set(text === o ? "" : o)}
                    className={`rounded-full border px-3.5 py-1.5 text-sm ${text === o ? "border-accent bg-accent text-accent-fg" : "border-line bg-panel text-fg hover:border-accent"}`}
                  >
                    {label(o)}
                  </button>
                ))}
              </div>
            ) : (
              <select id={id} className={`${CONTROL} max-w-sm`} value={text} onChange={(e) => set(e.target.value)}>
                <option value="">—</option>
                {options.map((o) => (
                  <option key={o} value={o}>
                    {label(o)}
                  </option>
                ))}
              </select>
            );
        } else if (p.type === "number" || p.type === "integer") {
          input = <input id={id} className={`${CONTROL} max-w-[12rem]`} type="number" inputMode="decimal" step={p.type === "integer" ? 1 : "any"} value={text} onChange={(e) => set(e.target.value)} />;
        } else if (p.type === "string" && p.maxLength && p.maxLength <= 200) {
          input = <input id={id} className={CONTROL} value={text} onChange={(e) => set(e.target.value)} />;
        } else {
          const json = !(p.type === "string" || isStringArray(p));
          // Questions get room to answer; other text starts one line high. Both grow with what is typed.
          const tall = numbered || json || isStringArray(p);
          input = (
            <textarea
              id={id}
              ref={grow}
              className={`${CONTROL} resize-y overflow-hidden ${tall ? "min-h-[5.5rem]" : "min-h-[2.6rem]"} ${json ? "font-mono text-sm" : ""}`}
              rows={tall ? 3 : 1}
              placeholder={isStringArray(p) ? "one per line" : json ? "JSON" : required ? "" : "optional"}
              value={text}
              onChange={(e) => {
                set(e.target.value);
                grow(e.target);
              }}
            />
          );
        }
        return (
          <div key={k} className={`flex min-w-0 flex-col gap-2 ${numbered ? "sm:grid sm:grid-cols-[1.75rem_minmax(0,1fr)] sm:gap-x-3" : ""}`}>
            {numbered && (
              <span className="hidden size-7 items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] text-xs font-semibold text-accent sm:row-span-2 sm:flex">
                {i + 1}
              </span>
            )}
            <Head {...(boxes || grid ? { "aria-hidden": true } : { htmlFor: id })} className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[15px] leading-snug text-fg">
                {numbered && <span className="mr-1.5 font-semibold text-accent sm:hidden">{i + 1}.</span>}
                <Inline text={p.description ?? k} />
                {!required && <span className="ml-2 rounded bg-chip px-1.5 py-px align-middle text-[11px] text-muted">optional</span>}
              </span>
              {p.description && <span className="font-mono text-[11px] text-muted opacity-70">{k}</span>}
            </Head>
            <div className="min-w-0">{input}</div>
          </div>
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
  numbered = false,
  pad = true,
  storageKey,
}: {
  numbered?: boolean;
  /** Off where the form sits in an already padded box. */
  pad?: boolean;
  schema: JsonSchema;
  initial?: Json;
  submit: string;
  busy: boolean;
  onSubmit: (values: Record<string, Json>) => void;
  extra?: ReactNode;
  /** Keep what is typed in the browser under this key, so a refresh does not lose it. The caller clears it once the answers are accepted. */
  storageKey?: string;
}) {
  const pristine = useMemo(() => initialDraft(schema, initial), [schema, initial]);
  const [draft, setDraft] = useState<Draft>(() => (storageKey ? mergeDraft(pristine, loadDraft(storageKey)) : pristine));
  // Each keystroke rewrites one small entry; cheap enough to skip debouncing.
  useEffect(() => {
    if (storageKey) saveDraft(storageKey, draft, pristine);
  }, [storageKey, draft, pristine]);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  return (
    <form
      className={`flex w-full max-w-3xl flex-col gap-6 ${pad ? "px-3.5 py-4" : "pt-2"}`}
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
      <Fields schema={schema} draft={draft} onChange={setDraft} prefix={`${id}-`} numbered={numbered} />
      {extra}
      <div className={`flex flex-wrap items-center gap-3 ${numbered ? "sm:pl-10" : ""}`}>
        <button className="primary px-5 py-2 text-[15px]" disabled={busy}>
          {submit}
        </button>
        {error && <span className="error">{error}</span>}
      </div>
    </form>
  );
}
