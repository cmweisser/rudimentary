/**
 * Shapes the dashboard reads. They mirror the server's read models
 * (src/core/queries.ts). Types only, so code that runs outside the browser
 * (tests) can use them; `api.ts` re-exports them.
 */

import type { AgentManifest, Json, JsonSchema, StateManifest, Workflow } from "./workflow.ts";

// What /api/workflows serves lives in workflow.ts; re-exported so `shapes.ts` stays the one place to import from.
export type { AgentManifest, AgentsSeen, Handler, Json, JsonSchema, SeenAgent, SeenSession, SeenSetup, StateInfo, StateManifest, Workflow } from "./workflow.ts";
/** A state's declared contract: the name the story view uses for `StateManifest`. */
export type StateContract = StateManifest;

export interface Session {
  id: string;
  routineId: string;
  /** The routine's visit it was started in. */
  visit: number;
  runner: string;
  description: string;
  mode: string;
  status: string;
  exitCode: number | null;
  attention: string | null;
  attentionAt: number | null;
  attachHint: string | null;
  startedAt: number;
  /** When it last changed: for an ended session, about when it ended. */
  updatedAt: number;
  profile: string;
  /** What ran ("default": the harness's own); null until the runner says. */
  model: string | null;
  modelRequested: string | null;
  /** The directory it runs in (its worktree, if it has one), once the runner says. */
  cwd?: string | null;
  forkOf: string | null;
  resumes: string | null;
  tags: Record<string, string>;
  /** What it used, once it ended and the runner could tell (ais reads the harness's transcript). */
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; context: number; messages: number; costUsd: number | null } | null;
}

export interface Routine {
  id: string;
  workflow: string;
  key: string | null;
  title: string;
  status: "active" | "failed" | "done" | "cancelled";
  state: string;
  stateTitle: string;
  visit: number;
  input: Json;
  data: Json;
  error: string | null;
  attempts: number;
  priority: number;
  parentId: string | null;
  /** null: global. */
  space: string | null;
  /** What the current state said about where it is (ctx.progress); null: nothing. */
  progress: Json;
  /** When it stops for you: before every move, or before moves into these states. */
  control: { step: boolean; breakpoints: string[] };
  /** Other harnesses and models for its agents, by agent key ("*", "state.role", "workflow/state.role"). */
  agentOverrides: AgentOverrides;
  createdAt: number;
  updatedAt: number;
  waiting: { id: string; kind: string; spec: Json; dueAt: number | null; progress: Json; since: number }[];
  sessions: Session[];
}

export interface Attention {
  id: string;
  routineId: string | null;
  /** The wait it answers; null for failures. */
  waitId: string | null;
  kind: "approval" | "failure" | "input" | "review";
  title: string;
  body: string;
  options: string[];
  spec: Json;
  status: string;
  response: Json;
  createdAt: number;
  routine?: Routine | null;
}

/** Lines of the document a comment is about; on a diff also the file, side and that side's line numbers. */
export interface ReviewAnchor {
  start: number;
  end: number;
  quote: string;
  file?: string;
  side?: "old" | "new";
  line?: number;
  endLine?: number;
}

export interface ReviewThread {
  id: string;
  anchor: ReviewAnchor | null;
  body: string;
}

export interface ThreadReply {
  thread: string;
  status: "addressed" | "declined" | "question";
  note: string;
}

/** `spec` of a review item. */
export interface ReviewSpec {
  document: string;
  version: number;
  /** Missing on reviews from before formats existed: markdown. */
  format?: "markdown" | "diff";
  description?: string;
  previous: { version: number | null; review: { decision: string; comment: string; threads: ReviewThread[] } | null; replies: ThreadReply[] } | null;
}


/** An artifact version (documents under review are artifacts too). */
export interface DocumentVersion {
  routineId: string;
  name: string;
  version: number;
  body: string;
  createdAt: number;
  sha256: string;
  state: string | null;
  visit: number | null;
  meta: Record<string, Json>;
}

export interface Limits {
  limit: number | null;
  perHour: number | null;
  perDay: number | null;
}

export interface Pool {
  name: string;
  /** The space that declared it; null: global. */
  space: string | null;
  /** Its name as the config writes it (without the space). */
  local: string;
  family: string;
  description: string;
  configured: Limits;
  effective: Limits;
  override: (Partial<Limits> & { until: number; by: string }) | null;
  held: { routineId: string; since: number }[];
  lastHour: number;
  lastDay: number;
  queued: string[];
}

export interface Party {
  kind: "engine" | "job" | "workflow" | "trigger";
  name: string;
}

export interface Topic {
  name: string;
  description: string;
  external: boolean;
  schema: JsonSchema;
  emittedBy: Party[];
  consumedBy: Party[];
}

export interface Overview {
  active: Routine[];
  recent: Routine[];
  /** What ended in the last 24 hours: when, and how. Missing from servers older than the dashboard. */
  finished?: { at: number; status: "done" | "cancelled" }[];
  attention: { items: Attention[]; sessions: (Session & { routine: Routine | null })[] };
  modules: string[];
}

export interface RoutineDetail {
  routine: Routine;
  workflow: Workflow | null;
  history: { id: number; at: number; kind: string; from: string | null; to: string | null; message: string; by: string; exit?: string | null }[];
  sessions: Session[];
  attention: Attention[];
  journal: { key: string; result: Json; at: number }[];
  documents: DocumentVersion[];
  leases: { pool: string; scope: string; acquiredAt: number }[];
  parent: Routine | null;
  children: Routine[];
}

/** One stay of a routine in a state, with what happened inside it (`GET /api/routines/:id/visits`). */
export interface Visit {
  visit: number;
  state: string;
  current: boolean;
  enteredAt: number;
  enteredFrom: string | null;
  enteredBecause: string;
  enteredBy: string;
  leftAt: number | null;
  leftTo: string | null;
  leftBecause: string | null;
  leftBy: string | null;
  /** The contract exit of the previous state that led here, and the one this visit left through; null: none (by hand, an event, `ctx.go`, or not left yet). */
  enteredExit: string | null;
  leftExit: string | null;
  /** When the routine finished in this visit (a terminal state, or cancelled). */
  endedAt: number | null;
  /** The data as the visit got it, and as it left it; null from before data was kept (or, for leftData, still here). */
  enteredData: Json | null;
  leftData: Json | null;
  history: RoutineDetail["history"];
  journal: { key: string; result: Json; at: number }[];
  waits: { id: string; key: string; kind: string; topic: string | null; spec: Json; status: string; result: Json; progress: Json; createdAt: number; resolvedAt: number | null }[];
  sessions: Session[];
  /** Explicit decisions; absent on legacy servers. A session with no decision has an unknown result. */
  agentResults?: { session: string; waitId: string; received: boolean }[];
  documents: Omit<DocumentVersion, "body">[];
  attention: Attention[];
}

export interface EventRow {
  seq: number;
  topic: string;
  payload: Json;
  source: string;
  /** null: global, seen by every space. */
  space: string | null;
  at: number;
}

export interface JobInfo {
  name: string;
  local: string;
  space: string | null;
  job: string;
  description: string;
  schedule: Json;
  config: Json;
  configSchema: JsonSchema;
  emits: string[] | null;
  nextAt: number | null;
  lastAt: number | null;
  lastError: string | null;
  runs: number;
}

export interface TriggerInfo {
  name: string;
  local: string;
  space: string | null;
  workflow: string;
  description: string;
  kind: "event" | "schedule";
  on: Json;
  nextAt: number | null;
  lastAt: number | null;
  lastError: string | null;
  runs: number;
}

export interface SpaceCounts {
  active: number;
  failed: number;
  queued: number;
  attention: number;
  sessions: number;
  slots: number;
  failingJobs: number;
}

export interface SpaceSummary extends SpaceCounts {
  name: string;
  title: string;
  description: string;
  color: string | null;
}

/** One piece of what the server runs; null fields are unknown (not a git checkout, no package.json). */
export interface Build {
  name: string;
  version: string | null;
  sha: string | null;
  date: string | null;
  dirty: boolean;
}

/** /api/about: rudimentary, the config (null when it is in rudimentary's checkout), read when the server started. */
export interface About {
  rudimentary: Build;
  config: Build | null;
  startedAt: string;
}

export interface SpacesView {
  spaces: SpaceSummary[];
  /** Routines, jobs and pools in no space. */
  global: SpaceCounts;
}

export interface JobsView {
  jobs: JobInfo[];
  triggers: TriggerInfo[];
}

/** One side of a contract diff (`GET /api/contracts/diff`): the rev asked for, its commit, and whether it is what runs. */
export interface DiffSide {
  rev: string;
  repo: string;
  sha: string | null;
  running: boolean;
  dirty: boolean;
}

export type DiffStatus = "added" | "removed" | "changed" | "same";

/** A difference at `path` (`exits.approved.to`, `reads`, `agent.role`); absent on a side is null. */
export interface Change {
  path: string;
  before: Json;
  after: Json;
}

export interface ContractDiff {
  workflows: { name: string; status: DiffStatus; changes: Change[]; states: { state: string; status: DiffStatus; changes: Change[] }[] }[];
}

/** A recorded visit the `to` version would route differently. */
export interface RoutingItem {
  routineId: string;
  visit: number;
  state: string;
  current: boolean;
  kind: "state-removed" | "exit-removed" | "exit-retargeted" | "move-undeclared" | "requires";
  reason: string;
  exit: string | null;
  title: string;
  status: string;
}

/** `GET /api/contracts/diff`. `before` and `after` describe the workflows that are not the same. */
export interface ContractDiffResponse {
  from: DiffSide;
  to: DiffSide;
  diff: ContractDiff;
  before: Workflow[];
  after: Workflow[];
  preview: { workflow: string; routines: number; items: RoutingItem[] }[];
}

/** Another harness and model for an agent ("default": the harness's own model). */
export interface AgentOverride {
  harness: string;
  model: string;
}
export type AgentOverrides = Record<string, AgentOverride>;

/** An agent a routine's overrides can name (`AgentSlot` in src/core/overrides.ts). */
export interface AgentSlot extends AgentManifest {
  key: string;
  workflow: string;
  state: string;
  stateTitle: string;
  /** For a child workflow's agent: the parent's state that starts it. */
  via: string | null;
}

/** `GET /api/agent-choices?workflow=`: what agents may switch to, and the workflow's agents. */
export interface AgentChoices {
  harnesses: { name: string; models: string[] }[];
  profiles: { name: string; harness: string; family: string }[];
  slots: AgentSlot[];
}
