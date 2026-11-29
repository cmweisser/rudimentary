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
  createdAt: number;
  updatedAt: number;
}

export interface HistoryEntry {
  id: number;
  routineId: string;
  at: number;
  kind: "transition" | "log" | "error" | "retry" | "cancel" | "start";
  from: string | null;
  to: string | null;
  message: string;
  by: string;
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
  at: number;
}

export type AttentionKind = "approval" | "failure";

export interface AttentionItem {
  id: string;
  routineId: string | null;
  waitId: string | null;
  kind: AttentionKind;
  title: string;
  /** Markdown, e.g. a plan to review. */
  body: string;
  options: string[];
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
