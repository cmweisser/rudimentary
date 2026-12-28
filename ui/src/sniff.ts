// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/** What a piece of text is, for showing it: JSON, markdown, or plain text. */

export type Kind = "json" | "markdown" | "text";

/** A string that holds a JSON object or array, parsed; undefined otherwise. */
export function parseJson(s: string): unknown {
  const t = s.trim();
  if (!/^[[{]/.test(t) || !/[\]}]$/.test(t)) return undefined;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Whether text reads as markdown: a heading, a list, a table, a fence, a
 * quote, or links and emphasis. One stray asterisk is not enough.
 */
export function looksLikeMarkdown(s: string): boolean {
  if (/^#{1,6} \S/m.test(s)) return true;
  if (/^```/m.test(s)) return true;
  if (/^\|.*\|\s*$/m.test(s) && /^\|?\s*:?-{3,}/m.test(s)) return true;
  if (/^> \S/m.test(s)) return true;
  const lists = s.match(/^\s{0,3}(?:[-*+]|\d+\.) \S/gm)?.length ?? 0;
  if (lists >= 2) return true;
  const inline = (s.match(/\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)|`[^`\n]+`/g) ?? []).length;
  return inline >= 2;
}

export function kindOf(v: unknown): { kind: Kind; json?: unknown } {
  if (typeof v !== "string") return { kind: "json", json: v };
  const json = parseJson(v);
  if (json !== undefined) return { kind: "json", json };
  return { kind: looksLikeMarkdown(v) ? "markdown" : "text" };
}
