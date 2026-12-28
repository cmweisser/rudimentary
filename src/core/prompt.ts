// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/** A value a prompt template can take. Absent (`undefined`) is an error where it is used, `null` is empty. */
export type PromptValue = string | number | boolean | null | undefined;

/**
 * Fill a prompt template:
 *
 * - `{{name}}` is the value of `name` (numbers and booleans as text, `null` as nothing).
 * - `{{#name}}…{{/name}}` keeps its text when `name` is truthy, `{{^name}}…{{/name}}` when it is not.
 *
 * A placeholder or section with no entry in `vars` is an error, so a typo
 * shows at once instead of reaching an agent as `{{nmae}}`.
 */
export function renderPrompt(template: string, vars: Record<string, PromptValue>): string {
  const need = (k: string): PromptValue => {
    if (!(k in vars) || vars[k] === undefined) throw new Error(`prompt: no value for {{${k}}}`);
    return vars[k];
  };
  const sections = template.replace(/\{\{([#^])\s*([\w.-]+)\s*\}\}([\s\S]*?)\{\{\/\s*\2\s*\}\}/g, (_m, kind: string, k: string, body: string) => {
    const on = Boolean(need(k));
    return (kind === "#") === on ? body : "";
  });
  const stray = /\{\{\s*[#^/]\s*([\w.-]+)\s*\}\}/.exec(sections);
  if (stray) throw new Error(`prompt: section {{${stray[0].slice(2, -2).trim()}}} is not closed (or closed without being opened)`);
  return sections.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, k: string) => {
    const v = need(k);
    return v === null ? "" : String(v);
  });
}

/**
 * One stretch of a prompt and where it came from: text of a template
 * (`template`), a value filled into one (`template` and `var`), or text with no
 * template (neither). `source` says where a value came from, when the code
 * that filled it knows: "artifact plan/critique v3", "file brief.md".
 */
export interface PromptPart {
  text: string;
  template?: string;
  var?: string;
  source?: string;
}

/**
 * A prompt that remembers its parts, so the dashboard can show which text is
 * the template and which was filled in. Plain JSON; agents get its text.
 */
export interface Prompt {
  readonly parts: readonly PromptPart[];
}

/** What every place that takes a prompt accepts: plain text, or a prompt with parts. */
export type PromptInput = string | Prompt;

/** A value for `renderParts`: plain, or with where it came from. */
export type PartValue = PromptValue | { value: PromptValue; source: string };

export function isPrompt(p: unknown): p is Prompt {
  return typeof p === "object" && p !== null && Array.isArray((p as { parts?: unknown }).parts);
}

/** The text an agent gets. */
export function promptText(p: PromptInput): string {
  return typeof p === "string" ? p : p.parts.map((x) => x.text).join("");
}

/** The parts of a prompt; plain text is one part with no template. */
export function promptParts(p: PromptInput): PromptPart[] {
  return typeof p === "string" ? (p ? [{ text: p }] : []) : p.parts.filter((x) => x.text !== "").map((x) => ({ ...x }));
}

/**
 * A `Prompt` made here: plain JSON (`{ parts }`), and used where a string is
 * expected (`note + prompt`, a template literal) it is its text, so mixing
 * it into text loses the parts, never the words.
 */
function made(parts: PromptPart[]): Prompt {
  const p: Prompt = { parts };
  const text = () => parts.map((x) => x.text).join("");
  Object.defineProperty(p, "toString", { value: text, enumerable: false });
  Object.defineProperty(p, Symbol.toPrimitive, { value: text, enumerable: false });
  return p;
}

/** Prompts and texts one after the other, as one prompt. */
export function joinPrompts(...pieces: PromptInput[]): Prompt {
  return made(pieces.flatMap(promptParts));
}

/**
 * `renderPrompt` that keeps the parts: the template's own text is tagged with
 * `name`, each filled-in value with `name` and its variable. Same rules and
 * errors as `renderPrompt`.
 */
export function renderParts(name: string, template: string, vars: Record<string, PartValue>): Prompt {
  const plain: Record<string, PromptValue> = {};
  const sources: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (v !== null && typeof v === "object") {
      plain[k] = v.value;
      sources[k] = v.source;
    } else plain[k] = v;
  }
  // Sections first, with the same rules: render with a marker per placeholder, then split on the markers.
  const MARK = "\u0000";
  const marked = renderPrompt(
    template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, k: string) => `${MARK}${k}${MARK}`),
    plain,
  );
  const parts: PromptPart[] = [];
  const bits = marked.split(MARK);
  for (const [i, bit] of bits.entries()) {
    if (i % 2 === 0) {
      if (bit) parts.push({ text: bit, template: name });
      continue;
    }
    if (!(bit in plain) || plain[bit] === undefined) throw new Error(`prompt: no value for {{${bit}}}`);
    const v = plain[bit];
    const text = v === null ? "" : String(v);
    if (text) parts.push({ text, template: name, var: bit, ...(sources[bit] ? { source: sources[bit] } : {}) });
  }
  return made(parts);
}
