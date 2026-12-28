// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { StateManifest } from "../core/define.ts";
import type { HistoryEntry } from "../core/model.ts";

/** A recorded move, with a named exit only when the engine recorded one. */
export interface TransitionWitness {
  workflow: string;
  from: string;
  exit: string | null;
  to: string;
  by: string;
  /** Which scenario or explored path supplied the witness. */
  source: string;
}

export function transitionWitnesses(workflow: string, history: readonly HistoryEntry[], source: string): TransitionWitness[] {
  return history.flatMap((h) => h.kind === "transition" && h.from !== null && h.to !== null
    ? [{ workflow, from: h.from, exit: h.exit, to: h.to, by: h.by, source }]
    : []);
}

interface ExitCoverageWorkflow {
  name: string;
  states: Readonly<Record<string, { contract?: Pick<StateManifest, "exits"> }>>;
}

/** Measure named edges, not just visited states. The target must still match today's contract. */
export function exitCoverage(def: ExitCoverageWorkflow, witnesses: readonly TransitionWitness[], options: { states?: readonly string[] } = {}) {
  const edges = Object.entries(def.states).flatMap(([from, st]) =>
    options.states && !options.states.includes(from) ? [] : (st.contract?.exits ?? []).map(({ name, to }) => ({ from, exit: name, to })),
  );
  const key = ({ from, exit, to }: Pick<TransitionWitness, "from" | "exit" | "to">) => JSON.stringify([from, exit, to]);
  const seen = new Map<string, Set<string>>();
  for (const w of witnesses) {
    if (w.workflow !== def.name || w.exit === null || w.by !== "workflow") continue;
    const k = key(w);
    const sources = seen.get(k) ?? new Set<string>();
    sources.add(w.source);
    seen.set(k, sources);
  }
  return {
    covered: edges.filter((e) => seen.has(key(e))).map((e) => ({ ...e, sources: [...seen.get(key(e)) ?? []] })),
    missing: edges.filter((e) => !seen.has(key(e))),
  };
}
