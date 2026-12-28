// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { SessionUsage } from "../ports/runner.ts";
import type { Json } from "./json.ts";

/**
 * Persistent records. These are the only shapes the store adapters know about;
 * everything the engine knows survives a restart through them.
 */

export type RoutineStatus = "active" | "failed" | "done" | "cancelled";

export interface RoutineRecord {
  id: string;
  workflow: string;
  /** Deduplication key: at most one non-finished routine per (workflow, key). */
  key: string | null;
  title: string;
  status: RoutineStatus;
  state: string;
  /** Incremented on every state entry; journal entries and waits belong to one visit. */
  visit: number;
  input: Json;
  data: Json;
  attempts: number;
  error: string | null;
  /** Higher goes first when routines queue for pool slots. */
  priority: number;
  /** The routine that started this one with `ctx.routines.start`, if any. */
  parentId: string | null;
  /** The space it runs in; null: global. */
  space: string | null;
  /** Where the current state says it is (`ctx.progress`); null when it said nothing. Cleared on every move. */
  progress: Json;
  /** Pausing set from the dashboard: hold before every move, or before moves into some states. */
  control: RoutineControl;
  /** Other harnesses and models for its agents, set at start or since; see `AgentOverrides`. */
  agentOverrides: AgentOverrides;
  createdAt: number;
  updatedAt: number;
}

/**
 * When a routine stops to let a person decide. `step`: before every move the
 * workflow makes; `breakpoints`: before a move into one of these states. A
 * held routine has chosen its next state and waits to be continued, or moved
 * elsewhere by hand.
 */
export interface RoutineControl {
  step: boolean;
  breakpoints: string[];
}

export const NO_CONTROL: RoutineControl = { step: false, breakpoints: [] };

/** Another harness and model for an agent ("default": the harness's own model). */
export interface AgentOverride {
  harness: string;
  model: string;
}

/**
 * A routine's agent overrides, by which agents they are for: `"*"` every
 * agent, `"<state>.<role>"` one declared agent (`StateDef.agents`), and
 * `"<workflow>/<state>.<role>"` one of a child routine's (a research lane's),
 * which children inherit. The most specific applies. Only agents started
 * after a change take it; a session continuing a conversation keeps its
 * harness, and takes the model only on that harness.
 */
export type AgentOverrides = Record<string, AgentOverride>;

export interface HistoryEntry {
  id: number;
  routineId: string;
  at: number;
  kind: "transition" | "log" | "error" | "retry" | "cancel" | "start";
  from: string | null;
  to: string | null;
  message: string;
  by: string;
  /**
   * For a transition: the contract exit the state left through, when it left
   * with `ctx.exit` (or a block did). Null for moves by hand, `ctx.go`, event
   * handlers, and transitions recorded before this was kept.
   */
  exit: string | null;
}

export interface JournalEntry {
  routineId: string;
  visit: number;
  key: string;
  result: Json;
  at: number;
}

export type WaitStatus = "pending" | "resolved" | "cancelled";

export interface WaitRecord {
  id: string;
  routineId: string;
  visit: number;
  key: string;
  kind: string;
  /** Event topic for `event` waits, otherwise null. Indexed for fan-out on publish. */
  topic: string | null;
  spec: Json;
  status: WaitStatus;
  result: Json;
  /** Bus sequence number when the wait was created; events after it may resolve it. */
  createdSeq: number;
  /** Timer due time, or timeout deadline. */
  dueAt: number | null;
  /** Free-form progress reported by poll providers, shown in the UI. */
  progress: Json;
  createdAt: number;
  resolvedAt: number | null;
}

export interface EventRecord {
  seq: number;
  topic: string;
  payload: Json;
  source: string;
  /** The space it was published in; null: global, seen by every space. */
  space: string | null;
  at: number;
}

export type AttentionKind = "approval" | "failure" | "input" | "review";

export interface AttentionItem {
  id: string;
  routineId: string | null;
  waitId: string | null;
  kind: AttentionKind;
  title: string;
  /** Markdown, e.g. a plan to review. */
  body: string;
  options: string[];
  /** Kind-specific detail: the form's JSON schema, the document under review. */
  spec: Json;
  status: "open" | "resolved" | "dismissed";
  response: Json;
  createdAt: number;
  resolvedAt: number | null;
}

export interface SessionRecord {
  id: string;
  routineId: string;
  visit: number;
  runner: string;
  /** Runner-specific handle, e.g. ais session id and tmux pane. */
  ref: Json;
  description: string;
  mode: "interactive" | "batch";
  status: "starting" | "active" | "ended" | "unknown";
  exitCode: number | null;
  /** Latest unseen message from the session asking for the human, if any. */
  attention: string | null;
  attentionAt: number | null;
  attachHint: string | null;
  startedAt: number;
  updatedAt: number;
  /**
   * The session whose conversation this one continues (a resumed turn, a
   * take-over), null for a new conversation. Sessions that lead back to the
   * same first one are one conversation, which has one writer at a time.
   */
  resumes: string | null;
  /** Started by a take-over (`POST /api/sessions/:id/takeover`), not by the routine's own code. */
  takeover: boolean;
  /** The session whose conversation this one branched from, if it is a fork. */
  forkOf: string | null;
  /** The harness profile it runs with (a resume or fork: its source's). Empty for sessions from before this was kept. */
  profile: string;
  /** The model it runs ("default": the harness's own); null until the runner reports it. */
  model: string | null;
  /** The model asked for, before any fallback; null when none was. */
  modelRequested: string | null;
  /** The directory it runs in, once the runner reports it. */
  cwd: string | null;
  /** What it used (tokens, context, cost), once it ended and the runner could tell. */
  usage: SessionUsage | null;
  /** Labels given at start, for finding it later. */
  tags: Record<string, string>;
}

/** Durable timing and state for jobs and schedule triggers. */
export interface ScheduleRecord {
  name: string;
  nextAt: number | null;
  lastAt: number | null;
  lastError: string | null;
  lastDurationMs: number | null;
  runs: number;
}

/** A slot a routine holds in a pool. Released leases are kept for a day to count rate limits. */
export interface LeaseRecord {
  id: string;
  pool: string;
  routineId: string;
  visit: number;
  /** visit: released when the routine leaves the state. routine: held until it finishes. */
  scope: "visit" | "routine" | "session";
  /** Session reservation; null/absent for legacy state and routine leases. */
  sessionId?: string | null;
  acquiredAt: number;
  releasedAt: number | null;
}

/**
 * An artifact: a named, versioned text attached to a routine, e.g. a plan
 * under review or a critique. Versions are only ever added, never changed.
 */
export interface DocumentRecord {
  routineId: string;
  name: string;
  version: number;
  body: string;
  createdAt: number;
  /** sha256 of the body, hex. */
  sha256: string;
  /** The state and visit that wrote it; null for versions from before this was kept. */
  state: string | null;
  visit: number | null;
  /** What the writer said about it: the session, round, verdict, model… */
  meta: Record<string, Json>;
}
