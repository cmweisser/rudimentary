// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Json } from "../core/json.ts";
import type {
  AttentionItem,
  DocumentRecord,
  EventRecord,
  HistoryEntry,
  JournalEntry,
  LeaseRecord,
  RoutineRecord,
  RoutineStatus,
  ScheduleRecord,
  SessionRecord,
  WaitRecord,
} from "../core/model.ts";
import type { PromptPart } from "../core/prompt.ts";

/**
 * Driven port: durable storage. Synchronous on purpose: the engine relies on
 * read-modify-write sequences inside `tx` being atomic, which an embedded
 * database gives us for free. A networked adapter would need an async variant.
 */
export interface Store {
  tx<T>(fn: () => T): T;
  close(): void;

  routines: {
    insert(r: RoutineRecord): void;
    get(id: string): RoutineRecord | undefined;
    update(id: string, patch: Partial<Omit<RoutineRecord, "id">>): void;
    /** `space: null` lists global routines only; leave it out for every space. */
    list(filter?: { status?: RoutineStatus[]; workflow?: string; parentId?: string; space?: string | null; limit?: number }): RoutineRecord[];
    /** Where each routine is, in `list`'s order (latest update first), without reading their data: cheap to poll. */
    positions(limit: number): Pick<RoutineRecord, "id" | "status" | "state" | "visit">[];
    findOpenByKey(space: string | null, workflow: string, key: string): RoutineRecord | undefined;
    /** Put every global routine into `space`; returns how many moved. */
    adopt(space: string): number;
  };
  history: {
    /** `data`: the routine's data as it is at this entry (kept for starts and transitions: what the next state receives). */
    append(e: Omit<HistoryEntry, "id" | "exit"> & { exit?: string | null }, data?: Json): void;
    list(routineId: string, limit?: number): HistoryEntry[];
    /** The data kept with a routine's entries, by entry id. Entries from before this was kept have none. */
    data(routineId: string): Map<number, Json>;
  };
  journal: {
    get(routineId: string, visit: number, key: string): JournalEntry | undefined;
    put(e: JournalEntry): void;
    list(routineId: string, visit: number): JournalEntry[];
    /** Every visit's entries, by visit then time. */
    all(routineId: string): JournalEntry[];
  };
  waits: {
    insert(w: WaitRecord): void;
    get(id: string): WaitRecord | undefined;
    byKey(routineId: string, visit: number, key: string): WaitRecord | undefined;
    update(id: string, patch: Partial<Pick<WaitRecord, "status" | "result" | "progress" | "resolvedAt">>): void;
    pending(filter?: { kind?: string; topic?: string; routineId?: string }): WaitRecord[];
    /** The ids of `pending()`, in its order, without reading the waits: cheap to poll. */
    pendingIds(): string[];
    dueBefore(at: number): WaitRecord[];
    /** A routine's waits of every visit and status, oldest first. */
    ofRoutine(routineId: string): WaitRecord[];
  };
  events: {
    append(e: Omit<EventRecord, "seq">): EventRecord;
    lastSeq(): number;
    after(seq: number, filter?: { topic?: string; limit?: number }): EventRecord[];
    /** `space`: that space's events and global ones (`null`: global only); left out: all. */
    recent(filter?: { topic?: string; space?: string | null; limit?: number }): EventRecord[];
  };
  attention: {
    insert(a: AttentionItem): void;
    get(id: string): AttentionItem | undefined;
    byWait(waitId: string): AttentionItem | undefined;
    update(id: string, patch: Partial<Pick<AttentionItem, "status" | "response" | "resolvedAt">>): void;
    list(filter?: { status?: AttentionItem["status"]; routineId?: string }): AttentionItem[];
  };
  sessions: {
    insert(s: SessionRecord): void;
    get(id: string): SessionRecord | undefined;
    update(id: string, patch: Partial<Omit<SessionRecord, "id" | "routineId">>): void;
    list(filter?: { routineId?: string; open?: boolean }): SessionRecord[];
    /** The statuses of `list()`, in its order, without reading the sessions: cheap to poll. */
    statuses(): SessionRecord["status"][];
    /** The prompt a session was started with, in parts (kept apart from the record: it can be long). */
    setPrompt(id: string, parts: PromptPart[]): void;
    prompt(id: string): PromptPart[] | null;
  };
  schedules: {
    get(name: string): ScheduleRecord | undefined;
    upsert(s: ScheduleRecord): void;
    list(): ScheduleRecord[];
  };
  leases: {
    insert(l: LeaseRecord): void;
    /** Leases not yet released. */
    held(filter?: { pool?: string; routineId?: string }): LeaseRecord[];
    /** Release a routine's leases: all of them, or only those of one scope (and visit). */
    release(routineId: string, at: number, filter?: { scope?: LeaseRecord["scope"]; beforeVisit?: number; sessionId?: string; pool?: string }): number;
    /** Leases of a pool acquired at or after `since`, released or not. */
    acquiredSince(pool: string, since: number): number;
    /** Forget released leases older than `before`. */
    prune(before: number): void;
  };
  documents: {
    /**
     * Store a new version; returns it. Versions are never changed. With
     * `dedupe` (the default), storing the same body as the latest version
     * returns that version instead.
     */
    put(
      routineId: string,
      name: string,
      body: string,
      at: number,
      options?: { dedupe?: boolean; state?: string; visit?: number; meta?: Record<string, Json> },
    ): DocumentRecord;
    get(routineId: string, name: string, version?: number): DocumentRecord | undefined;
    /** Every version, by name then version; with `prefix`, only names starting with it. */
    list(routineId: string, filter?: { prefix?: string }): DocumentRecord[];
  };
  /** Small named JSON documents: job state, trigger cursors. */
  kv: {
    get(key: string): Json | undefined;
    set(key: string, value: Json): void;
  };
}
