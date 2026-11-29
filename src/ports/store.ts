import type { Json } from "../core/json.ts";
import type {
  AttentionItem,
  EventRecord,
  HistoryEntry,
  JournalEntry,
  RoutineRecord,
  RoutineStatus,
  ScheduleRecord,
  SessionRecord,
  WaitRecord,
} from "../core/model.ts";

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
    list(filter?: { status?: RoutineStatus[]; workflow?: string; limit?: number }): RoutineRecord[];
    findOpenByKey(workflow: string, key: string): RoutineRecord | undefined;
  };
  history: {
    append(e: Omit<HistoryEntry, "id">): void;
    list(routineId: string, limit?: number): HistoryEntry[];
  };
  journal: {
    get(routineId: string, visit: number, key: string): JournalEntry | undefined;
    put(e: JournalEntry): void;
    list(routineId: string, visit: number): JournalEntry[];
  };
  waits: {
    insert(w: WaitRecord): void;
    get(id: string): WaitRecord | undefined;
    byKey(routineId: string, visit: number, key: string): WaitRecord | undefined;
    update(id: string, patch: Partial<Pick<WaitRecord, "status" | "result" | "progress" | "resolvedAt">>): void;
    pending(filter?: { kind?: string; topic?: string; routineId?: string }): WaitRecord[];
    dueBefore(at: number): WaitRecord[];
  };
  events: {
    append(e: Omit<EventRecord, "seq">): EventRecord;
    lastSeq(): number;
    after(seq: number, filter?: { topic?: string; limit?: number }): EventRecord[];
    recent(filter?: { topic?: string; limit?: number }): EventRecord[];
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
  };
  schedules: {
    get(name: string): ScheduleRecord | undefined;
    upsert(s: ScheduleRecord): void;
    list(): ScheduleRecord[];
  };
  /** Small named JSON documents: job state, trigger cursors. */
  kv: {
    get(key: string): Json | undefined;
    set(key: string, value: Json): void;
  };
}
