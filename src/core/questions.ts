// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";

/**
 * Open choices: a string field whose form offers some values in a menu, with
 * "other…" to type any value instead. The values travel as `suggestions` in
 * the field's JSON schema; the server accepts any string, so typing one of
 * your own is never a validation error.
 */
export function suggest(options: readonly string[], field: z.ZodString = z.string()): z.ZodString {
  return field.meta({ suggestions: [...new Set(options.filter((o) => o.trim() !== ""))] });
}

/**
 * A question an agent puts to a person, as it sends it in a typed signal:
 * `options` are its suggested answers (shown as a menu, the person may still
 * type another), `default` the one it would pick.
 */
export const agentQuestion = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/, "a field name: lowercase, digits, underscores"),
  question: z.string().min(1),
  why: z.string().default(""),
  options: z.array(z.string()).max(20).default([]),
  default: z.string().default(""),
});
export type AgentQuestion = z.infer<typeof agentQuestion>;

/**
 * The form fields for an agent's questions, keyed by id: a menu of its options
 * (with "other…") when it gave any, a text field otherwise; preset to its
 * default when it named one, else the person must answer.
 */
export function questionFields(questions: readonly z.input<typeof agentQuestion>[]): Record<string, z.ZodType<string>> {
  const out: Record<string, z.ZodType<string>> = {};
  for (const raw of questions) {
    const q = agentQuestion.parse(raw);
    const base = q.options.length ? suggest(q.options, z.string().min(1)) : z.string().min(1);
    const label = base.describe(q.question);
    out[q.id] = q.default ? label.default(q.default) : label;
  }
  return out;
}
