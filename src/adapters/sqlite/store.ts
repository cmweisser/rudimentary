// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { Json } from "../../core/json.ts";
import type {
  AttentionItem,
  DocumentRecord,
  EventRecord,
  HistoryEntry,
  JournalEntry,
  LeaseRecord,
  AgentOverrides,
  RoutineControl,
  RoutineRecord,
  ScheduleRecord,
  SessionRecord,
  WaitRecord,
} from "../../core/model.ts";
import type { PromptPart } from "../../core/prompt.ts";
import type { Store } from "../../ports/store.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY, workflow TEXT NOT NULL, key TEXT, title TEXT NOT NULL, status TEXT NOT NULL,
  state TEXT NOT NULL, visit INTEGER NOT NULL, input TEXT NOT NULL, data TEXT NOT NULL,
  attempts INTEGER NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS routines_status ON routines(status);
CREATE INDEX IF NOT EXISTS routines_key ON routines(workflow, key);
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT, routine_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
  from_state TEXT, to_state TEXT, message TEXT NOT NULL, by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS history_routine ON history(routine_id, id);
CREATE TABLE IF NOT EXISTS journal (
  routine_id TEXT NOT NULL, visit INTEGER NOT NULL, key TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (routine_id, visit, key));
CREATE TABLE IF NOT EXISTS waits (
  id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, visit INTEGER NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL,
  topic TEXT, spec TEXT NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL, created_seq INTEGER NOT NULL,
  due_at INTEGER, progress TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER,
  UNIQUE (routine_id, visit, key));
CREATE INDEX IF NOT EXISTS waits_pending ON waits(status, kind, topic);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, payload TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS events_topic ON events(topic, seq);
CREATE TABLE IF NOT EXISTS attention (
  id TEXT PRIMARY KEY, routine_id TEXT, wait_id TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  options TEXT NOT NULL, status TEXT NOT NULL, response TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER);
CREATE INDEX IF NOT EXISTS attention_status ON attention(status);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, visit INTEGER NOT NULL, runner TEXT NOT NULL, ref TEXT NOT NULL,
  description TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL, exit_code INTEGER, attention TEXT,
  attention_at INTEGER, attach_hint TEXT, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, resumes TEXT,
  takeover INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS schedules (
  name TEXT PRIMARY KEY, next_at INTEGER, last_at INTEGER, last_error TEXT, last_duration_ms INTEGER, runs INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leases (
  id TEXT PRIMARY KEY, pool TEXT NOT NULL, routine_id TEXT NOT NULL, visit INTEGER NOT NULL, scope TEXT NOT NULL,
  acquired_at INTEGER NOT NULL, released_at INTEGER);
CREATE INDEX IF NOT EXISTS leases_pool ON leases(pool, released_at);
CREATE INDEX IF NOT EXISTS leases_routine ON leases(routine_id, released_at);
CREATE TABLE IF NOT EXISTS history_data (history_id INTEGER PRIMARY KEY, routine_id TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS history_data_routine ON history_data(routine_id);
CREATE TABLE IF NOT EXISTS session_prompts (session_id TEXT PRIMARY KEY, parts TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS documents (
  routine_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (routine_id, name, version));
`;

/** Columns added after the first release, for databases created before them. */
const ADDED_COLUMNS: [table: string, column: string, definition: string][] = [
  ["leases", "session_id", "TEXT"],
  ["routines", "priority", "INTEGER NOT NULL DEFAULT 0"],
  ["routines", "parent_id", "TEXT"],
  ["attention", "spec", "TEXT NOT NULL DEFAULT 'null'"],
  ["routines", "space", "TEXT"],
  ["events", "space", "TEXT"],
  ["sessions", "resumes", "TEXT"],
  ["sessions", "takeover", "INTEGER NOT NULL DEFAULT 0"],
  ["sessions", "fork_of", "TEXT"],
  ["sessions", "profile", "TEXT NOT NULL DEFAULT ''"],
  ["sessions", "model", "TEXT"],
  ["sessions", "model_requested", "TEXT"],
  ["sessions", "usage", "TEXT"],
  ["sessions", "cwd", "TEXT"],
  ["sessions", "tags", "TEXT NOT NULL DEFAULT '{}'"],
  ["routines", "progress", "TEXT NOT NULL DEFAULT 'null'"],
  ["documents", "sha256", "TEXT NOT NULL DEFAULT ''"],
  ["documents", "state", "TEXT"],
  ["documents", "visit", "INTEGER"],
  ["documents", "meta", "TEXT NOT NULL DEFAULT '{}'"],
  ["routines", "control", "TEXT NOT NULL DEFAULT 'null'"],
  ["routines", "agent_overrides", "TEXT NOT NULL DEFAULT '{}'"],
  ["history", "exit", "TEXT"],
];

/** Filled in once, when the column is added, for rows from before it. */
const BACKFILL: Record<string, string> = {
  "sessions.takeover": `UPDATE sessions SET takeover = 1 WHERE description LIKE 'take over: %'`,
};

type Row = Record<string, SQLInputValue>;

const j = (v: Json | string[]): string => JSON.stringify(v);
const pj = (v: unknown): Json => JSON.parse(str(v)) as Json;
const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "bigint" ? v.toString() : "");
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : str(v));

/** A routine's control as stored; anything else (null for rows from before it) is none. */
function control(v: Json): RoutineControl {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { step: false, breakpoints: [] };
  const bp = v["breakpoints"];
  return { step: v["step"] === true, breakpoints: Array.isArray(bp) ? bp.filter((x): x is string => typeof x === "string") : [] };
}

/** A routine's agent overrides as stored; entries that are not a harness and a model are dropped. */
function overrides(v: Json): AgentOverrides {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return {};
  const out: AgentOverrides = {};
  for (const [k, o] of Object.entries(v)) {
    if (o && typeof o === "object" && !Array.isArray(o) && typeof o["harness"] === "string" && typeof o["model"] === "string") out[k] = { harness: o["harness"], model: o["model"] };
  }
  return out;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Column names for camelCase record fields. */
const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Creates the tables a database lacks, and the columns added since it was made. */
function migrate(db: DatabaseSync): void {
  db.exec(SCHEMA);
  for (const [table, column, definition] of ADDED_COLUMNS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => str(c["name"]));
    if (cols.includes(column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    const backfill = BACKFILL[`${table}.${column}`];
    if (backfill) db.exec(backfill);
  }
}

let empty: Uint8Array | undefined;
/**
 * An empty, migrated database as bytes, made once per process: an in-memory store starts from a copy of it.
 * Migrating costs milliseconds (two dozen ALTER TABLEs), and tests and the explorer open a store per run.
 */
function emptyDatabase(): Uint8Array {
  if (!empty) {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    empty = db.serialize();
    db.close();
  }
  return empty;
}

export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private depth = 0;
  /** Prepared statements by their SQL: preparing costs more than running one on a small table. */
  private readonly statements = new Map<string, StatementSync>();

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    if (path === ":memory:") this.db.deserialize(emptyDatabase());
    else migrate(this.db);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  }

  close(): void {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.depth++;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.depth--;
    }
  }

  private prepared(sql: string): StatementSync {
    let st = this.statements.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.statements.set(sql, st);
    }
    return st;
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.prepared(sql).all(...params);
  }

  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.prepared(sql).get(...params);
  }

  private run(sql: string, ...params: SQLInputValue[]): void {
    this.prepared(sql).run(...params);
  }

  /** UPDATE table SET <patch> WHERE <idCol> = id, encoding JSON fields. */
  private patch(table: string, idCol: string, id: string, patch: object, jsonFields: string[]): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    const cols = entries.map(([k]) => `${snake(k)} = ?`).join(", ");
    const vals = entries.map(([k, v]) => (jsonFields.includes(k) ? JSON.stringify(v) : (v as SQLInputValue)));
    this.run(`UPDATE ${table} SET ${cols} WHERE ${idCol} = ?`, ...vals, id);
  }

  /* ------------------------------------------------------------- mappers */

  private routine = (r: Row): RoutineRecord => ({
    id: str(r["id"]),
    workflow: str(r["workflow"]),
    key: strOrNull(r["key"]),
    title: str(r["title"]),
    status: str(r["status"]) as RoutineRecord["status"],
    state: str(r["state"]),
    visit: num(r["visit"]),
    input: pj(r["input"]),
    data: pj(r["data"]),
    attempts: num(r["attempts"]),
    error: strOrNull(r["error"]),
    priority: num(r["priority"] ?? 0),
    parentId: strOrNull(r["parent_id"]),
    space: strOrNull(r["space"]),
    progress: pj(r["progress"] ?? "null"),
    control: control(pj(r["control"] ?? "null")),
    agentOverrides: overrides(pj(r["agent_overrides"] ?? "{}")),
    createdAt: num(r["created_at"]),
    updatedAt: num(r["updated_at"]),
  });

  private wait = (r: Row): WaitRecord => ({
    id: str(r["id"]),
    routineId: str(r["routine_id"]),
    visit: num(r["visit"]),
    key: str(r["key"]),
    kind: str(r["kind"]),
    topic: strOrNull(r["topic"]),
    spec: pj(r["spec"]),
    status: str(r["status"]) as WaitRecord["status"],
    result: pj(r["result"]),
    createdSeq: num(r["created_seq"]),
    dueAt: numOrNull(r["due_at"]),
    progress: pj(r["progress"]),
    createdAt: num(r["created_at"]),
    resolvedAt: numOrNull(r["resolved_at"]),
  });

  private event = (r: Row): EventRecord => ({
    seq: num(r["seq"]),
    topic: str(r["topic"]),
    payload: pj(r["payload"]),
    source: str(r["source"]),
    space: strOrNull(r["space"]),
    at: num(r["at"]),
  });

  private attentionItem = (r: Row): AttentionItem => ({
    id: str(r["id"]),
    routineId: strOrNull(r["routine_id"]),
    waitId: strOrNull(r["wait_id"]),
    kind: str(r["kind"]) as AttentionItem["kind"],
    title: str(r["title"]),
    body: str(r["body"]),
    options: JSON.parse(str(r["options"])) as string[],
    spec: pj(r["spec"] ?? "null"),
    status: str(r["status"]) as AttentionItem["status"],
    response: pj(r["response"]),
    createdAt: num(r["created_at"]),
    resolvedAt: numOrNull(r["resolved_at"]),
  });

  private session = (r: Row): SessionRecord => ({
    id: str(r["id"]),
    routineId: str(r["routine_id"]),
    visit: num(r["visit"]),
    runner: str(r["runner"]),
    ref: pj(r["ref"]),
    description: str(r["description"]),
    mode: str(r["mode"]) as SessionRecord["mode"],
    status: str(r["status"]) as SessionRecord["status"],
    exitCode: numOrNull(r["exit_code"]),
    attention: strOrNull(r["attention"]),
    attentionAt: numOrNull(r["attention_at"]),
    attachHint: strOrNull(r["attach_hint"]),
    startedAt: num(r["started_at"]),
    updatedAt: num(r["updated_at"]),
    resumes: strOrNull(r["resumes"]),
    takeover: num(r["takeover"]) === 1,
    forkOf: strOrNull(r["fork_of"]),
    profile: str(r["profile"]),
    model: strOrNull(r["model"]),
    modelRequested: strOrNull(r["model_requested"]),
    cwd: strOrNull(r["cwd"]),
    tags: pj(r["tags"] ?? "{}") as Record<string, string>,
    usage: r["usage"] ? (pj(r["usage"]) as unknown as SessionRecord["usage"]) : null,
  });

  private schedule = (r: Row): ScheduleRecord => ({
    name: str(r["name"]),
    nextAt: numOrNull(r["next_at"]),
    lastAt: numOrNull(r["last_at"]),
    lastError: strOrNull(r["last_error"]),
    lastDurationMs: numOrNull(r["last_duration_ms"]),
    runs: num(r["runs"]),
  });

  /* -------------------------------------------------------------- tables */

  routines: Store["routines"] = {
    insert: (r) => {
      this.run(
        `INSERT INTO routines (id, workflow, key, title, status, state, visit, input, data, attempts, error, priority, parent_id, space, agent_overrides, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.id, r.workflow, r.key, r.title, r.status, r.state, r.visit, j(r.input), j(r.data), r.attempts, r.error, r.priority, r.parentId, r.space, j(r.agentOverrides as unknown as Json), r.createdAt, r.updatedAt,
      );
    },
    get: (id) => {
      const r = this.one(`SELECT * FROM routines WHERE id = ?`, id);
      return r && this.routine(r);
    },
    update: (id, p) => {
      this.patch("routines", "id", id, p, ["input", "data", "progress", "control", "agentOverrides"]);
    },
    list: (f = {}) => {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (f.status?.length) {
        where.push(`status IN (${f.status.map(() => "?").join(",")})`);
        params.push(...f.status);
      }
      if (f.workflow) {
        where.push("workflow = ?");
        params.push(f.workflow);
      }
      if (f.parentId) {
        where.push("parent_id = ?");
        params.push(f.parentId);
      }
      if (f.space === null) where.push("space IS NULL");
      else if (f.space !== undefined) {
        where.push("space = ?");
        params.push(f.space);
      }
      const sql = `SELECT * FROM routines ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC LIMIT ?`;
      return this.all(sql, ...params, f.limit ?? 500).map(this.routine);
    },
    positions: (limit) =>
      this.all(`SELECT id, status, state, visit FROM routines ORDER BY updated_at DESC LIMIT ?`, limit).map((r) => ({
        id: str(r["id"]),
        status: str(r["status"]) as RoutineRecord["status"],
        state: str(r["state"]),
        visit: num(r["visit"]),
      })),
    findOpenByKey: (space, workflow, key) => {
      const r = this.one(
        `SELECT * FROM routines WHERE space IS ? AND workflow = ? AND key = ? AND status IN ('active','failed') LIMIT 1`,
        space, workflow, key,
      );
      return r && this.routine(r);
    },
    adopt: (space) => Number(this.prepared(`UPDATE routines SET space = ? WHERE space IS NULL`).run(space).changes),
  };

  history: Store["history"] = {
    append: (e, data) => {
      const r = this.prepared(`INSERT INTO history (routine_id, at, kind, from_state, to_state, message, by, exit) VALUES (?,?,?,?,?,?,?,?)`)
        .run(e.routineId, e.at, e.kind, e.from, e.to, e.message, e.by, e.exit ?? null);
      if (data !== undefined) this.run(`INSERT INTO history_data (history_id, routine_id, data) VALUES (?,?,?)`, Number(r.lastInsertRowid), e.routineId, j(data));
    },
    data: (routineId) =>
      new Map(this.all(`SELECT history_id, data FROM history_data WHERE routine_id = ?`, routineId).map((r) => [num(r["history_id"]), pj(r["data"])])),
    list: (routineId, limit = 500) =>
      this.all(`SELECT * FROM history WHERE routine_id = ? ORDER BY id DESC LIMIT ?`, routineId, limit).map(
        (r): HistoryEntry => ({
          id: num(r["id"]),
          routineId: str(r["routine_id"]),
          at: num(r["at"]),
          kind: str(r["kind"]) as HistoryEntry["kind"],
          from: strOrNull(r["from_state"]),
          to: strOrNull(r["to_state"]),
          message: str(r["message"]),
          by: str(r["by"]),
          exit: strOrNull(r["exit"]),
        }),
      ),
  };

  journal: Store["journal"] = {
    get: (routineId, visit, key) => {
      const r = this.one(`SELECT * FROM journal WHERE routine_id = ? AND visit = ? AND key = ?`, routineId, visit, key);
      return r && { routineId, visit, key, result: pj(r["result"]), at: num(r["at"]) };
    },
    put: (e) => {
      this.run(`INSERT OR REPLACE INTO journal VALUES (?,?,?,?,?)`, e.routineId, e.visit, e.key, j(e.result), e.at);
    },
    list: (routineId, visit) =>
      this.all(`SELECT * FROM journal WHERE routine_id = ? AND visit = ? ORDER BY at`, routineId, visit).map(
        (r): JournalEntry => ({ routineId, visit, key: str(r["key"]), result: pj(r["result"]), at: num(r["at"]) }),
      ),
    all: (routineId) =>
      this.all(`SELECT * FROM journal WHERE routine_id = ? ORDER BY visit, at`, routineId).map(
        (r): JournalEntry => ({ routineId, visit: num(r["visit"]), key: str(r["key"]), result: pj(r["result"]), at: num(r["at"]) }),
      ),
  };

  waits: Store["waits"] = {
    insert: (w) => {
      this.run(`INSERT INTO waits VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        w.id, w.routineId, w.visit, w.key, w.kind, w.topic, j(w.spec), w.status, j(w.result), w.createdSeq, w.dueAt, j(w.progress), w.createdAt, w.resolvedAt);
    },
    get: (id) => {
      const r = this.one(`SELECT * FROM waits WHERE id = ?`, id);
      return r && this.wait(r);
    },
    byKey: (routineId, visit, key) => {
      const r = this.one(`SELECT * FROM waits WHERE routine_id = ? AND visit = ? AND key = ?`, routineId, visit, key);
      return r && this.wait(r);
    },
    update: (id, p) => {
      this.patch("waits", "id", id, p, ["result", "progress"]);
    },
    pending: (f = {}) => {
      const where = ["status = 'pending'"];
      const params: SQLInputValue[] = [];
      if (f.kind) {
        where.push("kind = ?");
        params.push(f.kind);
      }
      if (f.topic) {
        where.push("topic = ?");
        params.push(f.topic);
      }
      if (f.routineId) {
        where.push("routine_id = ?");
        params.push(f.routineId);
      }
      return this.all(`SELECT * FROM waits WHERE ${where.join(" AND ")} ORDER BY created_at`, ...params).map(this.wait);
    },
    pendingIds: () => this.all(`SELECT id FROM waits WHERE status = 'pending' ORDER BY created_at`).map((r) => str(r["id"])),
    dueBefore: (at) => this.all(`SELECT * FROM waits WHERE status = 'pending' AND due_at IS NOT NULL AND due_at <= ?`, at).map(this.wait),
    ofRoutine: (routineId) => this.all(`SELECT * FROM waits WHERE routine_id = ? ORDER BY visit, created_at`, routineId).map(this.wait),
  };

  events: Store["events"] = {
    append: (e) => {
      const r = this.prepared(`INSERT INTO events (topic, payload, source, space, at) VALUES (?,?,?,?,?)`).run(e.topic, j(e.payload), e.source, e.space, e.at);
      return { ...e, seq: Number(r.lastInsertRowid) };
    },
    lastSeq: () => num(this.one(`SELECT COALESCE(MAX(seq), 0) AS s FROM events`)?.["s"] ?? 0),
    after: (seq, f = {}) =>
      (f.topic
        ? this.all(`SELECT * FROM events WHERE seq > ? AND topic = ? ORDER BY seq LIMIT ?`, seq, f.topic, f.limit ?? 1000)
        : this.all(`SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?`, seq, f.limit ?? 1000)
      ).map(this.event),
    recent: (f = {}) => {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (f.topic) {
        where.push("topic = ?");
        params.push(f.topic);
      }
      if (f.space === null) where.push("space IS NULL");
      else if (f.space !== undefined) {
        where.push("(space = ? OR space IS NULL)");
        params.push(f.space);
      }
      const sql = `SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq DESC LIMIT ?`;
      return this.all(sql, ...params, f.limit ?? 100).map(this.event);
    },
  };

  attention: Store["attention"] = {
    insert: (a) => {
      this.run(`INSERT INTO attention (id, routine_id, wait_id, kind, title, body, options, spec, status, response, created_at, resolved_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        a.id, a.routineId, a.waitId, a.kind, a.title, a.body, j(a.options), j(a.spec), a.status, j(a.response), a.createdAt, a.resolvedAt);
    },
    get: (id) => {
      const r = this.one(`SELECT * FROM attention WHERE id = ?`, id);
      return r && this.attentionItem(r);
    },
    byWait: (waitId) => {
      const r = this.one(`SELECT * FROM attention WHERE wait_id = ?`, waitId);
      return r && this.attentionItem(r);
    },
    update: (id, p) => {
      this.patch("attention", "id", id, p, ["response"]);
    },
    list: (f = {}) => {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (f.status) {
        where.push("status = ?");
        params.push(f.status);
      }
      if (f.routineId) {
        where.push("routine_id = ?");
        params.push(f.routineId);
      }
      const sql = `SELECT * FROM attention ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT 500`;
      return this.all(sql, ...params).map(this.attentionItem);
    },
  };

  sessions: Store["sessions"] = {
    insert: (s) => {
      this.run(`INSERT INTO sessions (id, routine_id, visit, runner, ref, description, mode, status, exit_code, attention, attention_at, attach_hint,
          started_at, updated_at, resumes, takeover, fork_of, profile, model, model_requested, cwd, tags, usage) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        s.id, s.routineId, s.visit, s.runner, j(s.ref), s.description, s.mode, s.status, s.exitCode, s.attention, s.attentionAt, s.attachHint, s.startedAt, s.updatedAt, s.resumes, s.takeover ? 1 : 0,
        s.forkOf, s.profile, s.model, s.modelRequested, s.cwd, JSON.stringify(s.tags), s.usage ? JSON.stringify(s.usage) : null);
    },
    get: (id) => {
      const r = this.one(`SELECT * FROM sessions WHERE id = ?`, id);
      return r && this.session(r);
    },
    update: (id, p) => {
      this.patch("sessions", "id", id, p, ["ref", "tags", "usage"]);
    },
    list: (f = {}) => {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (f.routineId) {
        where.push("routine_id = ?");
        params.push(f.routineId);
      }
      if (f.open) where.push("status != 'ended'");
      const sql = `SELECT * FROM sessions ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY started_at DESC LIMIT 500`;
      return this.all(sql, ...params).map(this.session);
    },
    statuses: () => this.all(`SELECT status FROM sessions ORDER BY started_at DESC LIMIT 500`).map((r) => str(r["status"]) as SessionRecord["status"]),
    setPrompt: (id, parts) => {
      this.run(`INSERT OR REPLACE INTO session_prompts (session_id, parts) VALUES (?,?)`, id, JSON.stringify(parts));
    },
    prompt: (id) => {
      const r = this.one(`SELECT parts FROM session_prompts WHERE session_id = ?`, id);
      return r ? (JSON.parse(str(r["parts"])) as PromptPart[]) : null;
    },
  };

  schedules: Store["schedules"] = {
    get: (name) => {
      const r = this.one(`SELECT * FROM schedules WHERE name = ?`, name);
      return r && this.schedule(r);
    },
    upsert: (s) => {
      this.run(`INSERT OR REPLACE INTO schedules VALUES (?,?,?,?,?,?)`, s.name, s.nextAt, s.lastAt, s.lastError, s.lastDurationMs, s.runs);
    },
    list: () => this.all(`SELECT * FROM schedules ORDER BY name`).map(this.schedule),
  };

  private lease = (r: Row): LeaseRecord => ({
    id: str(r["id"]),
    pool: str(r["pool"]),
    routineId: str(r["routine_id"]),
    visit: num(r["visit"]),
    scope: str(r["scope"]) as LeaseRecord["scope"],
    sessionId: strOrNull(r["session_id"]),
    acquiredAt: num(r["acquired_at"]),
    releasedAt: numOrNull(r["released_at"]),
  });

  leases: Store["leases"] = {
    insert: (l) => {
      this.run(`INSERT INTO leases (id,pool,routine_id,visit,scope,acquired_at,released_at,session_id) VALUES (?,?,?,?,?,?,?,?)`, l.id, l.pool, l.routineId, l.visit, l.scope, l.acquiredAt, l.releasedAt, l.sessionId ?? null);
    },
    held: (f = {}) => {
      const where = ["released_at IS NULL"];
      const params: SQLInputValue[] = [];
      if (f.pool) {
        where.push("pool = ?");
        params.push(f.pool);
      }
      if (f.routineId) {
        where.push("routine_id = ?");
        params.push(f.routineId);
      }
      return this.all(`SELECT * FROM leases WHERE ${where.join(" AND ")} ORDER BY acquired_at`, ...params).map(this.lease);
    },
    release: (routineId, at, f = {}) => {
      const where = ["routine_id = ?", "released_at IS NULL"];
      const params: SQLInputValue[] = [routineId];
      if (f.scope) {
        where.push("scope = ?");
        params.push(f.scope);
      }
      if (f.pool !== undefined) {
        where.push("pool = ?");
        params.push(f.pool);
      }
      if (f.sessionId !== undefined) {
        where.push("session_id = ?");
        params.push(f.sessionId);
      }
      if (f.beforeVisit !== undefined) {
        where.push("visit < ?");
        params.push(f.beforeVisit);
      }
      const r = this.prepared(`UPDATE leases SET released_at = ? WHERE ${where.join(" AND ")}`).run(at, ...params);
      return Number(r.changes);
    },
    acquiredSince: (pool, since) => num(this.one(`SELECT COUNT(*) AS n FROM leases WHERE pool = ? AND acquired_at >= ?`, pool, since)?.["n"] ?? 0),
    prune: (before) => {
      this.run(`DELETE FROM leases WHERE released_at IS NOT NULL AND released_at < ?`, before);
    },
  };

  private document = (r: Row): DocumentRecord => ({
    routineId: str(r["routine_id"]),
    name: str(r["name"]),
    version: num(r["version"]),
    body: str(r["body"]),
    createdAt: num(r["created_at"]),
    sha256: str(r["sha256"]) || sha256(str(r["body"])),
    state: strOrNull(r["state"]),
    visit: numOrNull(r["visit"]),
    meta: pj(r["meta"] ?? "{}") as Record<string, Json>,
  });

  documents: Store["documents"] = {
    put: (routineId, name, body, at, o = {}) => {
      const latest = this.documents.get(routineId, name);
      if ((o.dedupe ?? true) && latest?.body === body) return latest;
      const doc: DocumentRecord = {
        routineId,
        name,
        version: (latest?.version ?? 0) + 1,
        body,
        createdAt: at,
        sha256: sha256(body),
        state: o.state ?? null,
        visit: o.visit ?? null,
        meta: o.meta ?? {},
      };
      // INSERT, never REPLACE: the primary key refuses a second writer of the same version.
      this.run(
        `INSERT INTO documents (routine_id, name, version, body, created_at, sha256, state, visit, meta) VALUES (?,?,?,?,?,?,?,?,?)`,
        routineId, name, doc.version, body, at, doc.sha256, doc.state, doc.visit, JSON.stringify(doc.meta),
      );
      return doc;
    },
    get: (routineId, name, version) => {
      const r =
        version === undefined
          ? this.one(`SELECT * FROM documents WHERE routine_id = ? AND name = ? ORDER BY version DESC LIMIT 1`, routineId, name)
          : this.one(`SELECT * FROM documents WHERE routine_id = ? AND name = ? AND version = ?`, routineId, name, version);
      return r && this.document(r);
    },
    list: (routineId, f = {}) =>
      (f.prefix === undefined
        ? this.all(`SELECT * FROM documents WHERE routine_id = ? ORDER BY name, version`, routineId)
        : this.all(`SELECT * FROM documents WHERE routine_id = ? AND substr(name, 1, ?) = ? ORDER BY name, version`, routineId, f.prefix.length, f.prefix)
      ).map(this.document),
  };

  kv: Store["kv"] = {
    get: (key) => {
      const r = this.one(`SELECT value FROM kv WHERE key = ?`, key);
      return r ? pj(r["value"]) : undefined;
    },
    set: (key, value) => {
      this.run(`INSERT OR REPLACE INTO kv VALUES (?,?)`, key, j(value));
    },
  };
}
