// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/**
 * A workflow as `GET /api/workflows` describes it (`describeWorkflow` in
 * src/core/queries.ts): its states with their contracts, and its schemas.
 * Kept apart from api.ts, which needs the DOM, so tests can use it.
 */

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export interface StateInfo {
  name: string;
  title: string;
  description: string;
  next: string[];
  terminal: boolean;
  manual: boolean;
  /** Which hooks the state has: code the dashboard cannot see into. */
  hooks?: { enter: boolean; run: boolean; exit: boolean; guard: boolean };
  /** What a building block declares; null for a state without one (manual, final, or written before the blocks). */
  contract?: StateManifest | null;
  /** Journaled operations its code no longer makes (`StateDef.retired`). */
  retired?: string[];
  /** The agents it declares it runs (`StateDef.agents`); absent from servers before they were served. */
  agents?: AgentManifest[];
}

/** A declared agent (`AgentManifest` in src/core/define.ts). */
export interface AgentManifest {
  role: string;
  label: string | null;
  profile: string;
  /** null: the harness's default. */
  model: string | null;
  fallback: string[];
  templates: string[];
  does: string | null;
  /** Whose conversation it continues: it runs on that one's harness. */
  continues: string | null;
}

/** A state's contract as data (`StateManifest` in src/core/define.ts), with JSON Schemas instead of zod. */
export interface StateManifest {
  kind: "state" | "agent" | "decision" | "fanOut" | "loop";
  /** `input.x` and `data.y`. */
  reads: string[];
  /** Data fields it may patch (and so read). */
  writes: string[];
  /** What the data must hold on entry, or null. */
  requires: Json;
  exits: { name: string; to: string; label: string; ensures: Json }[];
  agent?: { role: string; output: Json };
  decision?: { title: string; options: { name: string; to: string; consequence: string }[]; commentTo: string | null };
  /** The decisions it can put up (`wait.decision`). */
  decides?: { title: string; options: { name: string; label: string; consequence: string }[] }[];
  fanOut?: { workflow: string; result: Json };
  loop?: { name: string; maxRounds: number };
}

export interface Handler {
  event: string;
  where: Json;
  in: string[] | null;
  goto: string | null;
  cancel: boolean;
  reason: string;
}

export interface Workflow {
  name: string;
  title: string;
  description: string;
  initial: string;
  /** The spaces it may run in (null: global); null when it may run anywhere. */
  spaces: (string | null)[] | null;
  input: JsonSchema;
  data: JsonSchema | null;
  /** What a finished routine's data holds, for the routines that start it; null when it does not say. */
  result?: JsonSchema | null;
  /** Topics it declares it publishes; null when it does not say. */
  emits: string[] | null;
  handlers: Handler[];
  states: StateInfo[];
  /** Triggers that start it. Only on /api/workflows. */
  startedBy?: string[];
}

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  required?: string[];
  description?: string;
  default?: Json;
  const?: Json;
  enum?: Json[];
  /** Values offered in a menu; any other string is allowed too (`suggest`). */
  suggestions?: Json[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minItems?: number;
  maxItems?: number;
}

/** One harness profile and model an agent role ran on (`GET /api/workflows/:name/agents`). */
export interface SeenSetup {
  profile: string;
  model: string;
  runner: string;
  count: number;
}

/** An agent a state started in the workflow's latest routines (`SeenAgent` in src/core/agentsseen.ts). */
export interface SeenAgent {
  state: string;
  role: string;
  loop: { name: string; side: string } | null;
  /** The declared agent it is, by role (its `slot` tag, or a loop's side); null when the sessions do not say. */
  slot: string | null;
  sessions: number;
  routines: number;
  setups: SeenSetup[];
  templates: { name: string; count: number }[];
  starts: { new: number; resume: number; fork: number };
  latest: SeenSession;
  /** The newest that started a new conversation (its prompt is the whole brief), if any. */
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
  routines: number;
  agents: SeenAgent[];
}
