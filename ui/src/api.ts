/** Shapes the dashboard reads. They mirror the server's read models (src/core/queries.ts). */

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export interface Session {
  id: string;
  routineId: string;
  runner: string;
  description: string;
  mode: string;
  status: string;
  exitCode: number | null;
  attention: string | null;
  attentionAt: number | null;
  attachHint: string | null;
  startedAt: number;
  profile: string;
  /** What ran ("default": the harness's own); null until the runner says. */
  model: string | null;
  modelRequested: string | null;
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
  createdAt: number;
  updatedAt: number;
  waiting: { id: string; kind: string; spec: Json; dueAt: number | null; progress: Json; since: number }[];
  sessions: Session[];
}

export interface Attention {
  id: string;
  routineId: string | null;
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

/** `ctx.progress` as one line: "label · round 2/3 · phase" for that shape, JSON otherwise; null for nothing. */
export function progressText(p: Json): string | null {
  if (p === null) return null;
  if (typeof p !== "object" || Array.isArray(p)) return JSON.stringify(p);
  const { label, round, of, phase, ...rest } = p;
  const parts: string[] = [];
  if (typeof label === "string") parts.push(label);
  if (typeof round === "number") parts.push(typeof of === "number" ? `round ${String(round)}/${String(of)}` : `round ${String(round)}`);
  if (typeof phase === "string") parts.push(phase);
  for (const [k, v] of Object.entries(rest)) parts.push(`${k} ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return parts.length ? parts.join(" · ") : null;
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
  attention: { items: Attention[]; sessions: (Session & { routine: Routine | null })[] };
  modules: string[];
}

export interface RoutineDetail {
  routine: Routine;
  workflow: Workflow | null;
  history: { id: number; at: number; kind: string; from: string | null; to: string | null; message: string; by: string }[];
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
  /** When the routine finished in this visit (a terminal state, or cancelled). */
  endedAt: number | null;
  /** The data as the visit got it, and as it left it; null from before data was kept (or, for leftData, still here). */
  enteredData: Json | null;
  leftData: Json | null;
  history: RoutineDetail["history"];
  journal: { key: string; result: Json; at: number }[];
  waits: { id: string; key: string; kind: string; topic: string | null; spec: Json; status: string; result: Json; progress: Json; createdAt: number; resolvedAt: number | null }[];
  sessions: Session[];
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

function token(): string | null {
  const fromHash = new URLSearchParams(location.hash.split("?")[1] ?? "").get("token");
  try {
    if (fromHash) sessionStorage.setItem("rudimentary-token", fromHash);
    return fromHash ?? sessionStorage.getItem("rudimentary-token");
  } catch {
    return fromHash;
  }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const t = token();
  if (t) headers["authorization"] = `Bearer ${t}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? res.statusText);
  return json;
}

const listeners = new Set<() => void>();
let stream: EventSource | null = null;

/** Re-run `fn` whenever the server says something changed. */
export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (!stream) {
    const t = token();
    stream = new EventSource(`/api/stream${t ? `?token=${encodeURIComponent(t)}` : ""}`);
    stream.addEventListener("change", () => {
      for (const l of [...listeners]) l();
    });
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && stream) {
      stream.close();
      stream = null;
    }
  };
}

