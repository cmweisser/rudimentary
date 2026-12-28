// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AgentChoices, AgentOverride, AgentOverrides, AgentSlot } from "./shapes.ts";
import type { AgentManifest, SeenAgent, StateInfo } from "./workflow.ts";

/**
 * A state's agents as its card lists them: each declared agent with what
 * the latest routines ran for it, then what ran that no declaration claims.
 * Pure, for tests.
 */

export interface AgentRowData {
  key: string;
  /** The declared label or role, or what the sessions were called. */
  name: string;
  /** A loop's side: "maker", "checker". */
  side: string | null;
  declared: AgentManifest | null;
  /** What ran for it, all matching groups merged; null when nothing did. */
  seen: SeenAgent | null;
}

/** "plan: planner" → "planner" for a loop's session: the loop is said once, by the state. */
export function seenName(a: SeenAgent): string {
  return a.loop && a.role.startsWith(`${a.loop.name}: `) ? a.role.slice(a.loop.name.length + 2) : a.role;
}

/** Sessions from before profiles were kept: never one of the declared agents. */
export const isEarlier = (a: SeenAgent): boolean => a.setups.every((s) => s.profile.startsWith("("));

/** Several groups of one agent's sessions (with a slot and from before slots were kept) as one. */
export function mergeSeen(list: readonly SeenAgent[]): SeenAgent | null {
  const [first, ...rest] = [...list].sort((a, b) => b.latest.at - a.latest.at);
  if (!first) return null;
  if (!rest.length) return first;
  const setups = new Map<string, SeenAgent["setups"][number]>();
  const templates = new Map<string, number>();
  const out: SeenAgent = { ...first, sessions: 0, routines: 0, setups: [], templates: [], starts: { new: 0, resume: 0, fork: 0 } };
  for (const a of [first, ...rest]) {
    out.sessions += a.sessions;
    // Two groups of one agent can share a routine: an upper bound.
    out.routines = Math.max(out.routines, a.routines);
    out.starts.new += a.starts.new;
    out.starts.resume += a.starts.resume;
    out.starts.fork += a.starts.fork;
    for (const s of a.setups) {
      const k = `${s.runner}/${s.profile}/${s.model}`;
      const had = setups.get(k);
      setups.set(k, { ...s, count: (had?.count ?? 0) + s.count });
    }
    for (const t of a.templates) templates.set(t.name, (templates.get(t.name) ?? 0) + t.count);
    if (a.latestNew && (!out.latestNew || a.latestNew.at > out.latestNew.at)) out.latestNew = a.latestNew;
  }
  out.setups = [...setups.values()].sort((a, b) => b.count - a.count);
  out.templates = [...templates.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  return out;
}

export function agentRows(s: StateInfo, seenAll: readonly SeenAgent[]): AgentRowData[] {
  const declared = s.agents ?? [];
  const seen = seenAll.filter((a) => a.state === s.name);
  const claimed = new Map<SeenAgent, AgentManifest>();
  const claim = (test: (a: SeenAgent, d: AgentManifest) => boolean) => {
    for (const a of seen) {
      if (claimed.has(a) || isEarlier(a)) continue;
      const d = declared.find((x) => test(a, x));
      if (d) claimed.set(a, d);
    }
  };
  // By the slot the session carries, then by name; a state with one agent: whatever ran there is it.
  claim((a, d) => a.slot === d.role);
  claim((a, d) => a.slot === null && (seenName(a) === d.role || seenName(a) === d.label));
  if (declared.length === 1) claim((a) => a.slot === null);
  const rows: AgentRowData[] = declared.map((d) => {
    const mine = seen.filter((a) => claimed.get(a) === d);
    const side = mine.find((a) => a.loop)?.loop?.side ?? (d.role === "maker" || d.role === "checker" ? d.role : null);
    return { key: `d:${d.role}`, name: d.label ?? d.role, side, declared: d, seen: mergeSeen(mine) };
  });
  const rest = seen.filter((a) => !claimed.has(a));
  rest.sort((a, b) => Number(isEarlier(a)) - Number(isEarlier(b)));
  for (const a of rest) rows.push({ key: `s:${a.slot ?? ""}:${a.role}`, name: seenName(a), side: a.loop?.side ?? null, declared: null, seen: a });
  return rows;
}

/** A declared model as one word: its id, or the harness's default. */
export const modelText = (d: AgentManifest): string => d.model ?? "default";

/**
 * Whether the model a session ran is the one it asked for. Harnesses report
 * more than they were given: pi names the provider ("openai/gpt-6.2-sol" for
 * "gpt-6.2-sol"), claude the full id ("claude-opus-5-5" for "opus"), and
 * neither repeats a thinking level ("…:high"). A provider that was asked for
 * must match: "mistral/deepseek-…" is not "deepseek/deepseek-…".
 */
export function sameModel(requested: string, ran: string): boolean {
  const split = (m: string) => {
    const id = m.replace(/:[a-z]+$/, "");
    const cut = id.indexOf("/");
    return cut > 0 ? { provider: id.slice(0, cut), id: id.slice(cut + 1) } : { provider: null, id };
  };
  const want = split(requested);
  const got = split(ran);
  if (want.provider !== null && got.provider !== null && want.provider !== got.provider) return false;
  if (want.id === got.id) return true;
  // An alias: the asked-for name is a whole run of the reported id's words ("opus" in "claude-opus-5-5").
  return want.provider === null && `-${got.id}-`.includes(`-${want.id}-`);
}

/* ------------------------------------------------------------ overrides */


/** An override as a select's value ("pi/gpt-6.2-sol"), "" for none. */
export const overrideValue = (o: AgentOverride | undefined): string => (o ? `${o.harness}/${o.model}` : "");

/** A select's value as an override; null for "as declared". */
export function parseOverride(v: string): AgentOverride | null {
  const cut = v.indexOf("/");
  return cut > 0 ? { harness: v.slice(0, cut), model: v.slice(cut + 1) } : null;
}

/** Set (or with null, clear) one key's override. */
export function withOverride(all: AgentOverrides, key: string, o: AgentOverride | null): AgentOverrides {
  const rest = Object.fromEntries(Object.entries(all).filter(([k]) => k !== key));
  return o ? { ...rest, [key]: o } : rest;
}

/**
 * The harnesses an agent can be switched to: those with a profile of its
 * profile's family (its own harness always). Unknown profiles (an older
 * runner's): none.
 */
export function harnessesFor(slot: Pick<AgentSlot, "profile">, choices: Pick<AgentChoices, "profiles">): string[] {
  const own = choices.profiles.find((p) => p.name === slot.profile);
  if (!own) return [];
  return [...new Set(choices.profiles.filter((p) => p.family === own.family).map((p) => p.harness))];
}

/** What an agent will run on: the override that applies to it (most specific first), or its declared default. */
export function effective(slot: AgentSlot, overrides: AgentOverrides): { override: AgentOverride | null; from: string | null } {
  for (const key of [slot.key, "*"]) {
    const o = overrides[key];
    if (o) return { override: o, from: key };
  }
  return { override: null, from: null };
}

/**
 * The state of each of a routine's visits, from its history (newest first,
 * possibly cut short): counted back from the current visit, so a cut-off
 * history still numbers the visits it has right.
 */
export function visitStates(history: readonly { kind: string; to: string | null }[], current: number): Map<number, string> {
  const out = new Map<number, string>();
  let v = current;
  for (const h of history) {
    if (h.kind !== "start" && h.kind !== "transition") continue;
    if (h.to !== null) out.set(v, h.to);
    v--;
  }
  return out;
}

/** What one agent of a routine ran on: each profile and model, how often, and whether an override chose it. */
export interface Ran {
  profile: string;
  model: string;
  count: number;
  override: boolean;
}

/** A routine's sessions by the agent key they were for ("state.role"), with what they ran on. */
export function ranBySlot(sessions: readonly { visit: number; profile: string; model: string | null; modelRequested: string | null; tags: Record<string, string>; takeover?: boolean }[], states: Map<number, string>): Map<string, Ran[]> {
  const out = new Map<string, Ran[]>();
  for (const s of sessions) {
    const slot = s.tags["slot"];
    const state = states.get(s.visit);
    if (slot === undefined || state === undefined || s.takeover) continue;
    const key = `${state}.${slot}`;
    const model = s.modelRequested ?? s.model ?? "default";
    const list = out.get(key) ?? [];
    const override = s.tags["override"] !== undefined;
    const same = list.find((x) => x.profile === s.profile && x.model === model && x.override === override);
    if (same) same.count++;
    else list.push({ profile: s.profile, model, count: 1, override });
    out.set(key, list);
  }
  return out;
}
