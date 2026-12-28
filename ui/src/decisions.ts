// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
// No imports: the tests read this file without the DOM types the rest of the dashboard needs.

/** A link an evidence item (or an ask's source) points at; mirrors the engine's `EvidenceRef`. */
export type EvidenceRef =
  | { routine: string }
  | { routine: string; visit: number }
  | { document: string; routine?: string; version?: number }
  | { session: string }
  | { workflow: string; state?: string; field?: string }
  | { repo: string; sha: string; path: string; line?: number }
  | { url: string };

/** A labelled link with a note: what a decision card's evidence and an ask's sources are. */
export interface EvidenceItem {
  label: string;
  ref: EvidenceRef | null;
  note: string;
}

/** The decision card an approval carries in its spec (`wait.decision`, the `decision` block); mirrors `DecisionSpec`. */
export interface DecisionCard {
  reason: string;
  evidence: EvidenceItem[];
  options: { name: string; label: string; consequence: string }[];
}

const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number";
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function refOf(v: unknown): EvidenceRef | null {
  if (!obj(v)) return null;
  if (str(v["url"])) return { url: v["url"] };
  if (str(v["session"])) return { session: v["session"] };
  if (str(v["document"])) return { document: v["document"], ...(str(v["routine"]) ? { routine: v["routine"] } : {}), ...(num(v["version"]) ? { version: v["version"] } : {}) };
  if (str(v["routine"]) && num(v["visit"])) return { routine: v["routine"], visit: v["visit"] };
  if (str(v["routine"])) return { routine: v["routine"] };
  if (str(v["workflow"])) return { workflow: v["workflow"], ...(str(v["state"]) ? { state: v["state"] } : {}), ...(str(v["field"]) ? { field: v["field"] } : {}) };
  if (str(v["repo"]) && str(v["sha"]) && str(v["path"])) return { repo: v["repo"], sha: v["sha"], path: v["path"], ...(num(v["line"]) ? { line: v["line"] } : {}) };
  return null;
}

/** Labelled links from JSON (a card's evidence, an ask's sources); anything without a label keeps an empty one. */
export function evidenceItems(list: unknown): EvidenceItem[] {
  const items: unknown[] = Array.isArray(list) ? list : [];
  return items.filter(obj).map((e) => ({ label: str(e["label"]) ? e["label"] : "", ref: refOf(e["ref"]), note: str(e["note"]) ? e["note"] : "" }));
}

/** The card in an approval's spec; null for a plain approval (its body is all there is). */
export function decisionCard(spec: unknown): DecisionCard | null {
  if (!obj(spec) || !str(spec["reason"]) || !Array.isArray(spec["options"])) return null;
  const options: unknown[] = spec["options"];
  return {
    reason: spec["reason"],
    evidence: evidenceItems(spec["evidence"]),
    options: options.filter(obj).map((o) => {
      const name = str(o["name"]) ? o["name"] : "";
      return { name, label: str(o["label"]) && o["label"] ? o["label"] : name, consequence: str(o["consequence"]) ? o["consequence"] : "" };
    }),
  };
}

export type EvidenceTarget =
  | { page: string }
  | { href: string }
  | { document: string; routine: string; version: number | null }
  | { session: string }
  | { file: { repo: string; sha: string; path: string; line: number | null } };

/**
 * Where an evidence link goes: a dashboard page (`page`, for `to`), a URL,
 * or a view opened in place (`document`, `session`, a source `file`).
 */
export function evidenceTarget(ref: EvidenceRef, routineId: string | null): EvidenceTarget | null {
  if ("url" in ref) return { href: ref.url };
  if ("session" in ref) return { session: ref.session };
  if ("document" in ref) {
    const routine = ref.routine ?? routineId;
    return routine ? { document: ref.document, routine, version: ref.version ?? null } : null;
  }
  if ("workflow" in ref) {
    const q = new URLSearchParams();
    if (ref.state) q.set("state", ref.state);
    if (ref.field) q.set("field", ref.field);
    return { page: `/workflows/${encodeURIComponent(ref.workflow)}${q.size ? `?${q.toString()}` : ""}` };
  }
  if ("sha" in ref) return { file: { repo: ref.repo, sha: ref.sha, path: ref.path, line: ref.line ?? null } };
  if ("visit" in ref) return { page: `/routines/${ref.routine}?visit=${String(ref.visit)}` };
  return { page: `/routines/${ref.routine}` };
}
