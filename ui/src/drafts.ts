// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/**
 * Half-filled answers kept in the browser, so a refresh or a closed tab does
 * not lose them. One key per attention item; cleared once the answers are
 * sent, and pruned when the item is no longer open. Storage may be missing or
 * full (private windows, blocked site data): every access is best effort.
 */

/** A form's text as it is being typed: one string per field, nested for objects. */
export interface FormDraft {
  [key: string]: string | FormDraft;
}

const ANSWER_PREFIX = "rudimentary-answer-";

export function answerKey(attentionId: string): string {
  return `${ANSWER_PREFIX}${attentionId}`;
}

/**
 * The saved draft laid over the fresh one: only fields the form still has,
 * with the same shape. Questions the workflow dropped or reshaped are ignored.
 */
export function mergeDraft(base: FormDraft, saved: unknown): FormDraft {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return base;
  const s = saved as Record<string, unknown>;
  const out: FormDraft = {};
  for (const [k, v] of Object.entries(base)) {
    const w = s[k];
    if (typeof v === "string") out[k] = typeof w === "string" ? w : v;
    else out[k] = mergeDraft(v, w);
  }
  return out;
}

export function loadDraft(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

/** Save, or forget when nothing was typed yet (no key left behind for untouched forms). */
export function saveDraft(key: string, draft: FormDraft, pristine: FormDraft): void {
  try {
    if (JSON.stringify(draft) === JSON.stringify(pristine)) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    /* storage unavailable */
  }
}

export function clearDraft(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}

/** Drop saved answers for items that are no longer open (answered elsewhere, withdrawn). */
export function pruneAnswerDrafts(openIds: Iterable<string>): void {
  try {
    const keep = new Set([...openIds].map(answerKey));
    const stale: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(ANSWER_PREFIX) && !keep.has(k)) stale.push(k);
    }
    for (const k of stale) localStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
}
