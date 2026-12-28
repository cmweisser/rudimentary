// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { SessionRecord } from "./model.ts";
import type { PromptPart } from "./prompt.ts";

/**
 * Which agents a workflow's states started in its latest routines: per
 * state, per role, with the profiles and models they ran on and the prompt
 * templates they were given. A block's agents are functions of the routine,
 * so the definition alone cannot say; the sessions it started can.
 */

/** One harness profile and model an agent role ran on, and how often. */
export interface SeenSetup {
  profile: string;
  /** The model asked for (or, when none was, the one it ran; "default": the harness's own). */
  model: string;
  runner: string;
  count: number;
}

export interface SeenAgent {
  state: string;
  /** What the sessions are called without the routine's label and round: "planner", "review", "categorize". */
  role: string;
  /** For a critique loop's sessions: the loop and the side. */
  loop: { name: string; side: string } | null;
  /** The declared agent it is (`StateDef.agents`), by role: its `slot` tag, or a loop's side. Null for sessions that do not say. */
  slot: string | null;
  sessions: number;
  routines: number;
  setups: SeenSetup[];
  /** The prompt templates its prompts were made of, most used first. */
  templates: { name: string; count: number }[];
  /** How the sessions started: a new conversation, continuing one, or branching from one. */
  starts: { new: number; resume: number; fork: number };
  /** The newest session. */
  latest: SeenSession;
  /** The newest that started a new conversation: its prompt is the role's whole brief, not a follow-up. Null when every one continued another. */
  latestNew: SeenSession | null;
}

export interface SeenSession {
  sessionId: string;
  routineId: string;
  routineTitle: string;
  visit: number;
  at: number;
}

export interface AgentsSeen {
  /** How many of the workflow's routines were looked through, newest first. */
  routines: number;
  agents: SeenAgent[];
}

/** A routine as the aggregation needs it: its title, the state of each visit (visit n is index n-1), its sessions. */
export interface SeenRoutine {
  id: string;
  title: string;
  visitStates: readonly string[];
  sessions: readonly SessionRecord[];
}

/**
 * The role a session plays, from its description: the part after the last
 * " · " (what comes before is the routine's label, e.g. a ticket's title),
 * without the round or a counter at the end ("plan: planner r2" → "plan: planner").
 */
export function roleOf(description: string): string {
  const cut = description.lastIndexOf(" · ");
  const tail = (cut >= 0 ? description.slice(cut + 3) : description).trim();
  return tail.replace(/\s+(?:r|#)?\d+$/, "").trim() || tail || "agent";
}

/** The role of every session from before profiles were kept. */
export const EARLIER = "earlier sessions (no profile kept)";

export function agentsSeen(routines: readonly SeenRoutine[], promptOf: (sessionId: string) => PromptPart[] | null): AgentsSeen {
  type Acc = {
    agent: Omit<SeenAgent, "setups" | "templates" | "routines">;
    setups: Map<string, SeenSetup>;
    templates: Map<string, number>;
    routines: Set<string>;
  };
  const groups = new Map<string, Acc>();
  for (const r of routines) {
    for (const s of r.sessions) {
      // A take-over is you driving the conversation, not the workflow's agent.
      if (s.takeover) continue;
      const state = r.visitStates[s.visit - 1];
      if (state === undefined) continue;
      const loop = s.tags["loop"] !== undefined && s.tags["role"] !== undefined ? { name: s.tags["loop"], side: s.tags["role"] } : null;
      // Sessions from before profiles were kept named themselves after the routine alone: one row for them all.
      const role = s.profile ? roleOf(s.description) : EARLIER;
      const slot = s.tags["slot"] ?? loop?.side ?? null;
      const key = `${state}\u0000${slot === null ? `role:${role}` : `slot:${slot}`}`;
      let g = groups.get(key);
      const latest = { sessionId: s.id, routineId: r.id, routineTitle: r.title, visit: s.visit, at: s.startedAt };
      if (!g) {
        g = { agent: { state, role, loop, slot, sessions: 0, starts: { new: 0, resume: 0, fork: 0 }, latest, latestNew: null }, setups: new Map(), templates: new Map(), routines: new Set() };
        groups.set(key, g);
      }
      const a = g.agent;
      a.sessions++;
      if (s.startedAt > a.latest.at) {
        a.latest = latest;
        // The newest name wins: a role renamed since reads as it is called now.
        if (role !== EARLIER) a.role = role;
      }
      const start = s.resumes ? "resume" : s.forkOf ? "fork" : "new";
      a.starts[start]++;
      if (start === "new" && (a.latestNew === null || s.startedAt > a.latestNew.at)) a.latestNew = latest;
      g.routines.add(r.id);
      const profile = s.profile || "(not recorded)";
      const model = s.modelRequested ?? s.model ?? "default";
      const sk = `${s.runner}\u0000${profile}\u0000${model}`;
      const setup = g.setups.get(sk) ?? { profile, model, runner: s.runner, count: 0 };
      setup.count++;
      g.setups.set(sk, setup);
      const used = new Set((promptOf(s.id) ?? []).flatMap((p) => (p.template ? [p.template] : [])));
      for (const t of used) g.templates.set(t, (g.templates.get(t) ?? 0) + 1);
    }
  }
  const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;
  const agents = [...groups.values()].map(
    (g): SeenAgent => ({
      ...g.agent,
      routines: g.routines.size,
      setups: [...g.setups.values()].sort(byCount),
      templates: [...g.templates.entries()].map(([name, count]) => ({ name, count })).sort(byCount),
    }),
  );
  // By state, a loop's maker before its checker, the rest in the order they were met.
  const stateAt = new Map<string, number>();
  for (const a of agents) if (!stateAt.has(a.state)) stateAt.set(a.state, stateAt.size);
  const side = (a: SeenAgent) => (a.loop?.side === "maker" ? 0 : a.loop?.side === "checker" ? 1 : 2);
  const order = agents.map((a, i) => ({ a, i }));
  order.sort((x, y) => (stateAt.get(x.a.state) ?? 0) - (stateAt.get(y.a.state) ?? 0) || side(x.a) - side(y.a) || x.i - y.i);
  return { routines: routines.length, agents: order.map((x) => x.a) };
}
