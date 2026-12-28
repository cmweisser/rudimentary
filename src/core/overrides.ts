// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AgentChoices, ModelChoice } from "../ports/runner.ts";
import { agentManifest, type AgentManifest, type AnyWorkflow } from "./define.ts";
import type { AgentOverride, AgentOverrides } from "./model.ts";

/**
 * Choosing another harness and model for a routine's agents, without
 * changing the workflow: which agents can be chosen for (`agentSlots`),
 * whether a set of choices makes sense (`checkOverrides`), and what one
 * agent start becomes under them (`overrideFor`, `applyOverride`).
 */

/** An agent a routine's overrides can name: a declared agent of the workflow, or of a workflow it fans out to. */
export interface AgentSlot extends AgentManifest {
  /** What overrides name it by: `"<state>.<role>"`, or `"<workflow>/<state>.<role>"` for a child workflow's. */
  key: string;
  workflow: string;
  state: string;
  stateTitle: string;
  /** For a child workflow's agent: the parent's state that starts it. */
  via: string | null;
}

/** The declared agents a routine of `def` runs, its fan-out children's included (by their workflows, once each). */
export function agentSlots(def: AnyWorkflow, workflowOf: (name: string) => AnyWorkflow | undefined): AgentSlot[] {
  const out: AgentSlot[] = [];
  const seen = new Set<string>([def.name]);
  const walk = (w: AnyWorkflow, qualify: boolean, via: string | null) => {
    for (const [state, st] of Object.entries(w.states)) {
      for (const a of st.agents ?? []) {
        const key = `${qualify ? `${w.name}/` : ""}${state}.${a.role}`;
        out.push({ ...agentManifest(a), key, workflow: w.name, state, stateTitle: st.title ?? state, via });
      }
      for (const child of new Set([...(st.children ?? []), ...(st.contract?.fanOut ? [st.contract.fanOut.workflow] : [])])) {
        if (seen.has(child)) continue;
        seen.add(child);
        const cw = workflowOf(child);
        if (cw) walk(cw, true, state);
      }
    }
  };
  walk(def, false, null);
  return out;
}

/** What every runner offers, together: harnesses (models merged) and profiles. */
export function mergeChoices(list: readonly AgentChoices[]): AgentChoices {
  const harnesses = new Map<string, Set<string>>();
  const profiles = new Map<string, AgentChoices["profiles"][number]>();
  for (const c of list) {
    for (const h of c.harnesses) {
      const set = harnesses.get(h.name) ?? new Set<string>();
      for (const m of h.models) set.add(m);
      harnesses.set(h.name, set);
    }
    for (const p of c.profiles) if (!profiles.has(p.name)) profiles.set(p.name, p);
  }
  return { harnesses: [...harnesses.entries()].map(([name, models]) => ({ name, models: [...models] })), profiles: [...profiles.values()] };
}

/**
 * What is wrong with `overrides` for a routine with these agents, or null:
 * a key that names no agent, a harness no runner offers, a model not offered
 * for its harness.
 */
export function checkOverrides(overrides: AgentOverrides, slots: readonly AgentSlot[], choices: AgentChoices): string | null {
  const keys = new Set(slots.map((s) => s.key));
  for (const [key, o] of Object.entries(overrides)) {
    if (key !== "*" && !keys.has(key)) return `no agent ${key} (agents: ${["*", ...keys].join(", ")})`;
    const h = choices.harnesses.find((x) => x.name === o.harness);
    if (!h) return `${key}: no harness ${o.harness} (harnesses: ${choices.harnesses.map((x) => x.name).join(", ") || "none"})`;
    if (!h.models.includes(o.model)) return `${key}: ${o.harness} offers no model ${o.model} (models: ${h.models.join(", ")})`;
  }
  return null;
}

/** The override that applies to an agent of `workflow`'s `state` with this slot: the most specific one, if any. */
export function overrideFor(overrides: AgentOverrides, workflow: string, state: string, slot: string | undefined): { key: string; override: AgentOverride } | null {
  const keys = [...(slot === undefined ? [] : [`${workflow}/${state}.${slot}`, `${state}.${slot}`]), "*"];
  for (const key of keys) {
    const o = overrides[key];
    if (o) return { key, override: o };
  }
  return null;
}

/** What an agent start becomes under an override: its profile and model, or why the override does not apply to it. */
export type Applied = { profile: string; model: ModelChoice | undefined } | { skipped: string };

/**
 * Apply an override to an agent start. A new conversation switches harness
 * by taking the profile of the same family on the other one, and runs the
 * override's model ("default": the harness's own). A session continuing a
 * conversation (`continuing`: the profile it ran on) keeps that harness; it
 * takes the model only when the override is for that harness.
 */
export function applyOverride(o: AgentOverride, start: { profile: string; model: ModelChoice | undefined }, choices: AgentChoices, continuing: string | null): Applied {
  const model = o.model === "default" ? undefined : o.model;
  const info = (name: string) => choices.profiles.find((p) => p.name === name);
  if (continuing !== null) {
    const src = info(continuing);
    if (!src) return { skipped: `it continues a conversation on ${continuing}, a profile the runner offers no choices for` };
    if (src.harness !== o.harness) return { skipped: `it continues a ${src.harness} conversation, which cannot move to ${o.harness}` };
    return { profile: continuing, model };
  }
  const cur = info(start.profile);
  if (!cur) return { skipped: `its profile ${start.profile} is not one the runner offers choices for` };
  if (cur.harness === o.harness) return { profile: start.profile, model };
  const twin = choices.profiles.find((p) => p.family === cur.family && p.harness === o.harness);
  if (!twin) return { skipped: `no ${o.harness} profile of the family ${cur.family} (for ${start.profile})` };
  return { profile: twin.name, model };
}

/** An override as one word: "pi/gpt-6.2-sol". */
export const overrideText = (o: AgentOverride): string => `${o.harness}/${o.model}`;
