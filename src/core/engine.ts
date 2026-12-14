import { z } from "zod";
import type { Bus } from "./bus.ts";
import type { Changes } from "./changes.ts";
import type {
  AgentStart,
  AnyWorkflow,
  Artifact,
  ArtifactRef,
  Artifacts,
  SessionInfo,
  Sessions,
  ApprovalResponse,
  EventHandler,
  ReviewResponse,
  RoutineResult,
  SessionResult,
  StartRequest,
  StateContext,
  StateDef,
  Transition,
  Uses,
  WaitResult,
  Waits,
} from "./define.ts";
import { parseDuration, type Duration } from "./duration.ts";
import { field, isRecord, toJson, type Json } from "./json.ts";
import { matches } from "./match.ts";
import { promptParts, promptText } from "./prompt.ts";
import { NO_CONTROL, type AttentionItem, type DocumentRecord, type EventRecord, type RoutineControl, type RoutineRecord, type SessionRecord, type WaitRecord } from "./model.ts";
import { Pools, type SlotRequest } from "./pools.ts";
import { reviewAnswerSchema } from "./review.ts";
import { Invalid, NotFound, visibleIn, type Registry } from "./registry.ts";
import { compareOp, NonDeterministicReplay, opRecordKey, readOp, readVersion, VERSION_KEY, versionOf, type Operation } from "./replay.ts";
import type { AgentSpec, Conversation } from "../ports/runner.ts";
import type { Store } from "../ports/store.ts";
import type { Clock, Exec, FileSystem, Logger, Notifier } from "../ports/system.ts";

/** The wait a routine is held at before a move, in step mode or at a breakpoint. */
const HOLD = "__hold";

function holds(c: RoutineControl, to: string): boolean {
  return c.step || c.breakpoints.includes(to);
}

/** Prefix of the description of a session started by `takeOver`. */
const TAKE_OVER = "take over: ";

export interface EngineDeps {
  store: Store;
  registry: Registry;
  bus: Bus;
  changes: Changes;
  clock: Clock;
  exec: Exec;
  fs: FileSystem;
  notifier: Notifier;
  logger: Logger;
  /** How an agent reaches this instance, e.g. `rudimentary signal {routine} {name}`. */
  signalCommand: (routineId: string, name: string) => string;
  /** A directory for a routine's files, e.g. what its agents write for it. Made when first written to. */
  workDir: (routineId: string) => string;
}

/** Thrown into a coroutine whose visit was abandoned (moved, retried, cancelled). */
export class Cancelled extends Error {
  constructor() {
    super("visit cancelled");
  }
}

type Resolver = { routineId: string; resolve: (v: Json) => void; reject: (e: unknown) => void };
type Driver = { controller: AbortController; done: Promise<void> };
type AnyHandler = EventHandler<string, unknown, unknown>;
/** A handler whose wait resolved, with what it resolved with. */
interface Fired {
  h: AnyHandler;
  result: Json;
}
type ParkOptions = {
  topic?: string;
  dueAt?: number | null;
  /** Events after this sequence number count (default: the latest one now). */
  sinceSeq?: number;
  attention?: Pick<AttentionItem, "kind" | "title" | "body" | "options" | "spec">;
  /** Checks a signal's data or a form's values; kept in memory, registered again on every replay. */
  validator?: z.ZodType;
};

const FINISHED = new Set(["done", "cancelled"]);

/** How long a session reservation is held after a runner start failed with an unknown outcome. Longer than any runner start may take. */
export const START_UNKNOWN_GRACE_MS = 5 * 60_000;

/** Set just before a runner is asked to start the session: from then on, a writer may exist. */
function startInvokedKey(sessionId: string): string {
  return `start-invoked:${sessionId}`;
}

export function newId(): string {
  return globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

/**
 * Runs routines. A routine's current state runs as an ordinary async
 * coroutine; everything with an effect (steps, waits, patches, agent starts)
 * goes through the journal. After a restart the coroutine runs again from the
 * top and journaled operations return their recorded results, so it
 * converges on where it was without repeating work.
 */
export class Engine {
  private readonly drivers = new Map<string, Driver>();
  private readonly resolvers = new Map<string, Resolver>();
  private readonly validators = new Map<string, z.ZodType>();
  private readonly takeoverStarting = new Set<string>();
  private stopped = false;
  private admitQueued = false;
  private readonly d: EngineDeps;
  readonly pools: Pools;

  constructor(deps: EngineDeps) {
    this.d = deps;
    this.pools = new Pools(deps.store, deps.registry, deps.clock);
    const d = deps;
    d.bus.subscribe((e) => {
      this.onEvent(e);
    });
  }

  /* ------------------------------------------------------------ lifecycle */

  /** Pick up every routine that was active when the process stopped. */
  recover(): number {
    const active = this.d.store.routines.list({ status: ["active"] });
    for (const r of active) this.drive(r.id);
    for (const r of this.d.store.routines.list({ status: ["cancelled"] })) {
      if (!this.writersStopped(r.id)) this.resumeCancellation(r);
    }
    this.scheduleAdmit();
    return active.length;
  }

  /** Hand out free pool slots to routines queued for them. The scheduler calls it every tick, too. */
  admit(): void {
    this.reconcileLeases();
    this.pools.admit(
      (w) => {
        this.resolveWait(w.id, { granted: true });
      },
      (w, progress) => {
        this.updateWaitProgress(w, progress);
        const warning = isRecord(w.spec) ? w.spec["warningAfterMs"] : undefined;
        const key = `queue-warning:${w.id}`;
        if (typeof warning === "number" && this.d.clock.now() - w.createdAt >= warning && !this.d.store.kv.get(key)) {
          this.d.store.kv.set(key, true);
          const r = this.d.store.routines.get(w.routineId);
          void this.d.notifier.notify(`${r?.title ?? w.routineId}: still queued for an agent slot; execution budget has not started`).catch((e: unknown) => this.d.logger.warn("queue notification failed", { error: errorText(e) }));
        }
      },
    );
    for (const w of this.d.store.waits.pending({ kind: "routine" })) this.catchUp(w);
    const cleanupCandidates = new Set(this.d.store.sessions.list({ open: true }).map((s) => s.routineId));
    for (const id of cleanupCandidates) {
      const parent = this.d.store.routines.get(id)?.parentId;
      if (parent) cleanupCandidates.add(parent);
    }
    for (const id of cleanupCandidates) {
      const r = this.d.store.routines.get(id);
      if (!r || !FINISHED.has(r.status) || this.writersStopped(r.id) || this.d.clock.now() - r.updatedAt < 30_000 || this.d.store.kv.get(`cleanup-warning:${r.id}`)) continue;
      this.d.store.kv.set(`cleanup-warning:${r.id}`, true);
      this.d.store.routines.update(r.id, { progress: { phase: "cleanup blocked" } });
      void this.d.notifier.notify(`${r.title}: cleanup blocked; writers have not confirmed exit and capacity remains reserved`).catch(() => undefined);
    }
  }

  /** A lease is capacity, not a promise to stop: only confirmed exits free it. */
  private reconcileLeases(): void {
    const now = this.d.clock.now();
    for (const l of this.d.store.leases.held()) {
      if (l.scope === "session" && l.sessionId) {
        const s = this.d.store.sessions.get(l.sessionId);
        if (s?.status === "ended") this.d.store.leases.release(l.routineId, now, { sessionId: l.sessionId });
        else if (!s) this.reconcileReservation(l.routineId, l.visit, l.sessionId, now);
        continue;
      }
      const r = this.d.store.routines.get(l.routineId);
      const open = this.d.store.sessions.list({ routineId: l.routineId, open: true });
      if ((!r || r.status !== "active") && this.writersStopped(l.routineId)) this.d.store.leases.release(l.routineId, now);
      else if (r && l.scope === "visit" && l.visit < r.visit && !open.some((s) => s.visit <= l.visit)) {
        this.d.store.leases.release(l.routineId, now, { scope: "visit", beforeVisit: l.visit + 1 });
      }
    }
  }

  /**
   * A session reservation without a session record: admission granted, but
   * no session was recorded. If the runner was never asked to start one, no
   * writer can exist; the reservation is kept only while the visit that made
   * it may still use it (in flight, or replayed after a restart). If the
   * runner was asked and failed without saying whether it spawned anything,
   * nothing will ever confirm an exit, so it is held for a grace period that
   * outlasts any start in flight, then released with a notice.
   */
  private reconcileReservation(routineId: string, visit: number, sessionId: string, now: number): void {
    const invokedAt = this.d.store.kv.get(startInvokedKey(sessionId));
    const r = this.d.store.routines.get(routineId);
    if (typeof invokedAt === "number") {
      if (now - invokedAt < START_UNKNOWN_GRACE_MS) return;
      this.d.store.leases.release(routineId, now, { sessionId });
      this.d.store.kv.set(startInvokedKey(sessionId), null);
      void this.d.notifier.notify(`${r?.title ?? routineId}: an agent start failed without saying whether it spawned a session; its capacity was released after ${String(START_UNKNOWN_GRACE_MS / 60_000)}m. Check for a stray agent.`).catch(() => undefined);
      return;
    }
    if (!r || r.status !== "active" || r.visit > visit) this.d.store.leases.release(routineId, now, { sessionId });
  }

  private writersStopped(id: string): boolean {
    if (this.d.store.leases.held({ routineId: id }).some((l) => l.scope === "session" && l.sessionId && !this.d.store.sessions.get(l.sessionId))) return false;
    if (this.d.store.sessions.list({ routineId: id, open: true }).length > 0) return false;
    return this.d.store.routines.list({ parentId: id }).filter((r) => this.d.store.kv.get(`owned:${r.id}`) === true)
      .every((r) => FINISHED.has(r.status) && this.writersStopped(r.id));
  }

  private scheduleAdmit(): void {
    if (this.admitQueued) return;
    this.admitQueued = true;
    queueMicrotask(() => {
      this.admitQueued = false;
      if (!this.stopped) this.admit();
    });
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    const all = [...this.drivers.values()];
    for (const drv of all) drv.controller.abort();
    for (const [id, r] of this.resolvers) {
      this.resolvers.delete(id);
      r.reject(new Cancelled());
    }
    await Promise.race([Promise.allSettled(all.map((x) => x.done)), delay(3000)]);
  }

  /** Resolves once no coroutine is running a step (tests use this). */
  async idle(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const busy = [...this.drivers.keys()].filter((id) => !this.isParked(id));
      if (busy.length === 0) return;
      await delay(10);
    }
  }

  private isParked(routineId: string): boolean {
    return [...this.resolvers.values()].some((r) => r.routineId === routineId);
  }

  /* ---------------------------------------------------------- commands */

  /**
   * Start a routine (or return the open one with the same key in its space).
   * `opts.space` is where the caller lives (a space's trigger, a parent
   * routine): the routine starts there, and `req.space` may not name another.
   * Without it (global triggers, the API) `req.space` picks, default global.
   */
  start(workflow: string, req: StartRequest, by: string, opts: { parentId?: string; space?: string | null } = {}): { routine: RoutineRecord; created: boolean } {
    const { store, clock } = this.d;
    const def = this.d.registry.workflow(workflow);
    if (opts.space !== undefined && opts.space !== null && req.space !== undefined && req.space !== opts.space) {
      throw new Invalid(`cannot start ${workflow} in space ${req.space} from space ${opts.space}`);
    }
    const space = this.d.registry.space(opts.space ?? req.space)?.name ?? null;
    const input = parseWith(def.input, req.input, `input for ${workflow}`);
    const data = def.data ? parseWith(def.data, {}, `initial data for ${workflow}`) : {};
    const key = req.key ?? null;
    if (key !== null && req.replaceFailed) {
      const old = store.routines.findOpenByKey(space, workflow, key);
      if (old?.status === "failed") this.cancelNow(old, by, "replaced by a new start");
    }
    const now = clock.now();
    const result = store.tx(() => {
      if (key !== null) {
        const existing = store.routines.findOpenByKey(space, workflow, key);
        if (existing) return { routine: existing, created: false };
      }
      const r: RoutineRecord = {
        id: newId(),
        workflow,
        key,
        title: req.title ?? def.titleOf?.(input) ?? def.title ?? workflow,
        status: "active",
        state: def.initial,
        visit: 1,
        input: toJson(input),
        data: toJson(data),
        progress: null,
        control: { ...NO_CONTROL },
        attempts: 0,
        error: null,
        priority: req.priority ?? 0,
        parentId: opts.parentId ?? null,
        space,
        createdAt: now,
        updatedAt: now,
      };
      store.routines.insert(r);
      store.journal.put({ routineId: r.id, visit: 1, key: "__seq", result: store.events.lastSeq(), at: now });
      store.journal.put({ routineId: r.id, visit: 1, key: VERSION_KEY, result: versionOf(def), at: now });
      store.history.append({ routineId: r.id, at: now, kind: "start", from: null, to: r.state, message: "started", by }, r.data);
      return { routine: r, created: true };
    });
    if (result.created) {
      this.d.bus.publish("routine.started", { routineId: result.routine.id, workflow, key, by }, "engine", { space });
      this.changed(result.routine.id);
      this.drive(result.routine.id);
    }
    return result;
  }

  /** Move a routine by hand. Without force the move must be allowed by the state's `next` and the target's guard. */
  async transition(id: string, to: string, opts: { force?: boolean; reason?: string; by: string }): Promise<void> {
    const r = this.mustGet(id);
    const def = this.d.registry.workflow(r.workflow);
    if (!(to in def.states)) throw new Invalid(`unknown state: ${to}`);
    if (FINISHED.has(r.status) && !opts.force) throw new Invalid(`routine is ${r.status}; use force to reopen it`);
    if (!opts.force) {
      const st = def.states[r.state];
      if (!st?.next?.includes(to)) throw new Invalid(`${r.state} cannot move to ${to} (allowed: ${st?.next?.join(", ") || "none"})`);
      const refusal = await this.checkGuard(def, r, to);
      if (refusal) throw new Invalid(`guard of ${to} refused: ${refusal}`);
    }
    await this.stopDriver(id);
    const fresh = this.mustGet(id);
    this.commit(fresh, to, opts.reason ?? (opts.force ? "forced" : "manual"), opts.by);
    this.d.store.routines.update(id, { status: "active" });
    this.drive(id);
  }

  /** Run the current state again, keeping journaled steps. */
  async retry(id: string, by: string): Promise<void> {
    const r = this.mustGet(id);
    if (r.status === "done" || r.status === "cancelled") throw new Invalid(`routine is ${r.status}`);
    await this.stopDriver(id);
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.d.store.routines.update(id, { status: "active", attempts: 0, error: null, updatedAt: now });
      this.d.store.history.append({ routineId: id, at: now, kind: "retry", from: r.state, to: r.state, message: "retry", by });
      this.dismissFailures(id);
    });
    this.changed(id);
    this.drive(id);
  }

  /**
   * Run the current state again from scratch: a new visit of the same state,
   * so nothing journaled is reused; an agent the state starts is a new
   * session, not the one that failed. Retry, by contrast, keeps the visit's
   * journal (right for a crash in plain code, useless after a failed agent
   * session). Sessions of the current visit still running are stopped.
   */
  async rerun(id: string, by: string): Promise<void> {
    const r = this.mustGet(id);
    if (r.status === "done" || r.status === "cancelled") throw new Invalid(`routine is ${r.status}`);
    await this.stopDriver(id);
    for (const s of this.d.store.sessions.list({ routineId: id, open: true })) {
      if (s.visit !== r.visit || s.takeover) continue;
      try {
        await this.d.registry.runners.get(s.runner)?.stop?.(s.ref);
      } catch (e) {
        this.d.logger.warn("could not stop session", { session: s.id, error: errorText(e) });
      }
    }
    const fresh = this.mustGet(id);
    this.commit(fresh, fresh.state, "run again from scratch", by);
    this.d.store.routines.update(id, { status: "active" });
    this.drive(id);
  }

  /** Cancel a routine: its waits, its pool slots and its agent sessions (where the runner can stop them). */
  async cancel(id: string, by: string, reason = "cancelled"): Promise<void> {
    const r = this.mustGet(id);
    if (FINISHED.has(r.status)) return;
    await this.stopDriver(id);
    this.cancelNow(this.mustGet(id), by, reason);
  }

  private cancelNow(r: RoutineRecord, by: string, reason: string): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.cancelWaits(r.id, r.visit);
      this.dismissFailures(r.id);
      if (this.writersStopped(r.id)) this.d.store.leases.release(r.id, now);
      this.d.store.routines.update(r.id, { status: "cancelled", progress: null, updatedAt: now });
      this.d.store.history.append({ routineId: r.id, at: now, kind: "cancel", from: r.state, to: null, message: reason, by });
    });
    this.d.bus.publish("routine.finished", { routineId: r.id, workflow: r.workflow, status: "cancelled" }, "engine", { space: r.space });
    this.wakeRoutineWaiters(r.id);
    this.scheduleAdmit();
    this.resumeCancellation(r);
    this.changed(r.id);
  }

  private resumeCancellation(r: RoutineRecord): void {
    for (const child of this.d.store.routines.list({ parentId: r.id })) {
      if (this.d.store.kv.get(`owned:${child.id}`) === true && !FINISHED.has(child.status)) {
        void this.cancel(child.id, "engine", `parent ${r.id} cancelled`).catch((e: unknown) => this.d.logger.warn("child cancellation failed", { error: errorText(e) }));
      }
    }
    void this.stopSessions(r.id);
  }

  private async stopSessions(routineId: string): Promise<void> {
    for (const s of this.d.store.sessions.list({ routineId, open: true })) {
      const runner = this.d.registry.runners.get(s.runner);
      try {
        if (!runner?.stop) throw new Error("runner cannot stop sessions");
        await runner.stop(s.ref);
      } catch (e) {
        this.d.logger.warn("could not stop session", { session: s.id, error: errorText(e) });
        void this.d.notifier.notify(`Cleanup blocked for ${routineId}: could not stop session ${s.id}; capacity remains reserved`).catch(() => undefined);
      }
    }
  }

  /** A session's conversation as text, from its runner; null if the runner has none. */
  async transcript(sessionId: string): Promise<{ session: SessionRecord; text: string | null }> {
    const session = this.d.store.sessions.get(sessionId);
    if (!session) throw new NotFound(`no session ${sessionId}`);
    const runner = this.d.registry.runners.get(session.runner);
    const text = runner?.transcript ? await runner.transcript(session.ref) : null;
    return { session, text };
  }

  /** The session's conversation as turns, tool calls and results whole; null where the runner cannot tell. */
  async conversation(sessionId: string): Promise<Conversation | null> {
    const session = this.d.store.sessions.get(sessionId);
    if (!session) throw new NotFound(`no session ${sessionId}`);
    const runner = this.d.registry.runners.get(session.runner);
    return runner?.conversation ? await runner.conversation(session.ref) : null;
  }

  /**
   * Take over a session that ended: continue its conversation in an
   * interactive session of the same runner, for the human to drive. The new
   * session belongs to the same routine, so it shows (and notifies) where the
   * old one did; the routine itself carries on as it was, e.g. waiting for
   * the agent's `turn` signal. Refused while the routine has a session
   * running, so one conversation never has two writers.
   */
  async takeOver(sessionId: string, by: string): Promise<SessionRecord> {
    const prev = this.d.store.sessions.get(sessionId);
    if (!prev) throw new NotFound(`no session ${sessionId}`);
    if (prev.status !== "ended") throw new Invalid(`session ${sessionId} is still ${prev.status}; take it over once it has ended`);
    if (this.takeoverStarting.has(prev.routineId)) throw new Invalid("a take-over is already starting");
    const running = this.d.store.sessions.list({ routineId: prev.routineId, open: true });
    if (running.length > 0) throw new Invalid(`routine ${prev.routineId} has a session running (${running.map((s) => s.description).join(", ")})`);
    const runner = this.d.registry.runner(prev.runner);
    const description = prev.description.startsWith(TAKE_OVER) ? prev.description : `${TAKE_OVER}${prev.description}`;
    const routine = this.d.store.routines.get(prev.routineId);
    const id = newId();
    this.reconcileLeases();
    const held = this.d.store.leases.held({ routineId: prev.routineId });
    if (held.some((l) => l.scope === "session")) throw new Invalid("a session reservation is still awaiting confirmed cleanup");
    const hasAgents = this.d.registry.pools.has("agents") || this.d.registry.pools.has(`${routine?.space ?? ""}:agents`);
    const wanted: SlotRequest[] = (hasAgents ? this.d.registry.slots(routine?.space ?? null, "agents") : [])
      .filter((pool) => !held.some((l) => l.pool === pool))
      .map((pool) => ({ pool, scope: "session", sessionId: id }));
    const refusal = this.pools.reserve(prev.routineId, routine?.visit ?? prev.visit, wanted);
    if (refusal) throw new Invalid(`take-over waits for capacity: ${refusal}; try again when a slot is free`);
    // The runner resumes the conversation where it ran, with its own profile.
    this.takeoverStarting.add(prev.routineId);
    let ref: Json;
    try {
      if (wanted.length > 0) this.d.store.kv.set(startInvokedKey(id), this.d.clock.now());
      ref = await runner.start({ profile: "", mode: "interactive", description, resume: prev.ref });
    } catch (e) {
      if (isModelUnavailable(e)) {
        this.d.store.leases.release(prev.routineId, this.d.clock.now(), { sessionId: id });
        this.d.store.kv.set(startInvokedKey(id), null);
      } else if (wanted.length > 0) {
        void this.d.notifier.notify(`Take-over start outcome unknown for ${prev.routineId}; its capacity is held for ${String(START_UNKNOWN_GRACE_MS / 60_000)}m, then released`).catch(() => undefined);
      }
      throw e;
    } finally {
      this.takeoverStarting.delete(prev.routineId);
    }
    const now = this.d.clock.now();
    const s: SessionRecord = {
      ...prev,
      id,
      visit: routine?.visit ?? prev.visit,
      ref,
      description,
      mode: "interactive",
      status: "starting",
      exitCode: null,
      attention: null,
      attentionAt: null,
      attachHint: null,
      startedAt: now,
      updatedAt: now,
      resumes: prev.id,
      takeover: true,
      forkOf: null,
    };
    this.d.store.tx(() => {
      this.d.store.sessions.insert(s);
      this.d.store.history.append({ routineId: s.routineId, at: now, kind: "log", from: null, to: null, message: `took over ${prev.description}`, by });
    });
    this.d.changes.emit({ kind: "session", id: s.id });
    this.changed(s.routineId);
    return s;
  }

  /**
   * The sessions still running in `sessionId`'s conversation: those leading
   * back to the same first session, including unknown status: losing contact
   * with a writer is not evidence that it stopped.
   */
  runningInConversation(sessionId: string): SessionRecord[] {
    const s = this.d.store.sessions.get(sessionId);
    if (!s) return [];
    const root = this.conversationRoot(s);
    return this.d.store.sessions
      .list({ routineId: s.routineId, open: true })
      .filter((o) => this.conversationRoot(o) === root);
  }

  private conversationRoot(s: SessionRecord): string {
    let cur = s;
    const seen = new Set<string>();
    while (cur.resumes && !seen.has(cur.id)) {
      seen.add(cur.id);
      const prev = this.d.store.sessions.get(cur.resumes);
      if (!prev) return cur.resumes;
      cur = prev;
    }
    return cur.id;
  }

  /** A space's name, checked against the config (unknown names are refused). */
  space(name: string): string {
    const sp = this.d.registry.space(name);
    if (!sp) throw new Invalid(`unknown space: ${name}`);
    return sp.name;
  }

  /**
   * Set when the routine stops for a person: before every move (`step`), or
   * before moves into the `breakpoints`. A routine already held that no
   * longer would be is let go at once.
   */
  setControl(id: string, patch: Partial<RoutineControl>, by: string): RoutineControl {
    const r = this.mustGet(id);
    const def = this.d.registry.workflow(r.workflow);
    const unknown = (patch.breakpoints ?? []).filter((b) => !(b in def.states));
    if (unknown.length) throw new Invalid(`unknown state: ${unknown.join(", ")}`);
    const control: RoutineControl = { step: patch.step ?? r.control.step, breakpoints: [...new Set(patch.breakpoints ?? r.control.breakpoints)] };
    const now = this.d.clock.now();
    const said = [control.step ? "step mode" : null, control.breakpoints.length ? `breakpoints ${control.breakpoints.join(", ")}` : null].filter(Boolean).join(", ");
    this.d.store.tx(() => {
      this.d.store.routines.update(id, { control, updatedAt: now });
      this.d.store.history.append({ routineId: id, at: now, kind: "log", from: null, to: null, message: said ? `pause on: ${said}` : "pausing off", by });
    });
    const held = this.held(r);
    if (held && !holds(control, field(held.spec, "to"))) this.resolveWait(held.id, toJson({ by }));
    this.changed(id);
    return control;
  }

  /** Let a held routine make the move it chose. */
  continue(id: string, by: string): void {
    const r = this.mustGet(id);
    const held = this.held(r);
    if (!held) throw new Invalid("the routine is not held");
    this.resolveWait(held.id, toJson({ by }));
  }

  /** The hold the current visit is stopped at, if any. */
  private held(r: RoutineRecord): WaitRecord | undefined {
    const w = this.d.store.waits.byKey(r.id, r.visit, HOLD);
    return w?.status === "pending" ? w : undefined;
  }

  setPriority(id: string, priority: number, by: string): void {
    const r = this.mustGet(id);
    if (!Number.isInteger(priority)) throw new Invalid("priority must be a whole number");
    const now = this.d.clock.now();
    this.d.store.routines.update(id, { priority, updatedAt: now });
    this.d.store.history.append({ routineId: id, at: now, kind: "log", from: null, to: null, message: `priority ${String(r.priority)} → ${String(priority)}`, by });
    this.scheduleAdmit();
    this.changed(id);
  }

  /** Answer an approval with a decision and a comment. */
  resolveAttention(attentionId: string, decision: string, comment: string, by: string): void {
    this.answer(attentionId, { decision, comment }, by);
  }

  /**
   * Answer a "Needs you" item. The body depends on its kind:
   * approval `{ decision, comment }`, input `{ values }`, review `{ decision, comment, threads }`.
   */
  answer(attentionId: string, body: unknown, by: string): void {
    const a = this.d.store.attention.get(attentionId);
    if (!a) throw new NotFound(`unknown attention item: ${attentionId}`);
    if (a.status !== "open") throw new Invalid(`attention item is ${a.status}`);
    if (!a.waitId) throw new Invalid("failures cannot be answered; retry or cancel the routine instead");
    let result: Json;
    let summary: string;
    switch (a.kind) {
      case "approval": {
        const b = parseWith(z.object({ decision: z.string(), comment: z.string().default("") }), body, "answer");
        if (!a.options.includes(b.decision)) throw new Invalid(`decision must be one of: ${a.options.join(", ")}`);
        const response: ApprovalResponse = b;
        result = toJson(response);
        summary = `${b.decision}${b.comment ? ` — ${b.comment}` : ""}`;
        break;
      }
      case "input": {
        const values = isRecord(body) ? body["values"] : undefined;
        const validator = this.validators.get(a.waitId);
        if (!validator) throw new Invalid("the routine is not running right now; try again in a moment");
        parseWith(validator, values, "values");
        result = toJson(values ?? null);
        summary = "submitted";
        break;
      }
      case "review": {
        const b = parseWith(reviewAnswerSchema, body, "review");
        if (!a.options.includes(b.decision)) throw new Invalid(`decision must be one of: ${a.options.join(", ")}`);
        const response: ReviewResponse = { ...b, document: field(a.spec, "document"), version: Number(isRecord(a.spec) ? a.spec["version"] : 0) };
        result = toJson(response);
        summary = `${b.decision}${b.threads.length ? `, ${String(b.threads.length)} comments` : ""}${b.comment ? ` — ${b.comment}` : ""}`;
        break;
      }
      case "failure":
        throw new Invalid("failures cannot be answered; retry or cancel the routine instead");
    }
    this.resolveWait(a.waitId, result);
    if (a.routineId) {
      this.d.store.history.append({ routineId: a.routineId, at: this.d.clock.now(), kind: "log", from: null, to: null, message: `${a.title}: ${summary}`, by });
    }
  }

  /**
   * Send a signal to a routine. If it is waiting for that signal with a schema,
   * data that does not match is refused here, so the sender (an agent) sees why.
   */
  signal(routineId: string, name: string, data: Json | undefined, by: string): void {
    const r = this.mustGet(routineId);
    for (const w of this.d.store.waits.pending({ routineId, topic: "routine.signal" })) {
      if (field(specWhere(w.spec), "name") !== name) continue;
      const v = this.validators.get(w.id);
      if (!v) continue;
      const parsed = v.safeParse(data ?? null);
      if (!parsed.success) throw new Invalid(`signal ${name} refused: ${z.prettifyError(parsed.error)}`);
    }
    this.d.bus.publish("routine.signal", data === undefined ? { routineId, name } : { routineId, name, data }, by, { external: true, space: r.space });
  }

  /* ------------------------------------------------------- wait plumbing */

  /** Resolve a pending wait; the waiting coroutine (if running) continues. */
  resolveWait(waitId: string, result: Json): boolean {
    const { store, clock } = this.d;
    const resolved = store.tx(() => {
      const w = store.waits.get(waitId);
      if (w?.status !== "pending") return undefined;
      const now = clock.now();
      store.waits.update(waitId, { status: "resolved", result, resolvedAt: now });
      store.journal.put({ routineId: w.routineId, visit: w.visit, key: w.key, result, at: now });
      const a = store.attention.byWait(waitId);
      if (a?.status === "open") store.attention.update(a.id, { status: "resolved", response: result, resolvedAt: now });
      return w;
    });
    if (!resolved) return false;
    const r = this.resolvers.get(waitId);
    if (r) {
      this.resolvers.delete(waitId);
      r.resolve(result);
    }
    this.changed(resolved.routineId);
    return true;
  }

  updateWaitProgress(w: WaitRecord, progress: Json): void {
    if (JSON.stringify(progress) === JSON.stringify(w.progress)) return;
    this.d.store.waits.update(w.id, { progress });
    this.changed(w.routineId);
  }

  private onEvent(e: EventRecord): void {
    for (const w of this.d.store.waits.pending({ kind: "event", topic: e.topic })) {
      if (e.seq > w.createdSeq && this.accepts(w, e)) {
        this.resolveWait(w.id, toJson({ timedOut: false, value: e }));
      }
    }
  }

  /**
   * Does event `e` satisfy wait `w`? Only events the routine's space can see
   * count; validated signal waits also need data that matches their schema.
   */
  private accepts(w: WaitRecord, e: EventRecord): boolean {
    if (!matches(e.payload, specWhere(w.spec))) return false;
    if (e.space !== null && !visibleIn(e.space, this.d.store.routines.get(w.routineId)?.space ?? null)) return false;
    if (!(isRecord(w.spec) && w.spec["validated"] === true)) return true;
    const v = this.validators.get(w.id);
    if (!v) return false; // not re-registered yet after a restart; the catch-up on park decides
    return v.safeParse(isRecord(e.payload) ? (e.payload["data"] ?? null) : null).success;
  }

  private catchUp(w: WaitRecord): void {
    if (w.kind === "routine") {
      const id = field(w.spec, "routineId");
      const child = this.d.store.routines.get(id);
      if (!child || ((FINISHED.has(child.status) || (child.status === "failed" && isRecord(w.spec) && w.spec["failures"] === true)) && this.writersStopped(id))) this.resolveWait(w.id, toJson({ timedOut: false, value: routineResult(id, child) }));
      return;
    }
    if (w.kind !== "event" || !w.topic) return;
    const hit = this.d.store.events.after(w.createdSeq, { topic: w.topic }).find((e) => this.accepts(w, e));
    if (hit) this.resolveWait(w.id, toJson({ timedOut: false, value: hit }));
  }

  private wakeRoutineWaiters(routineId: string): void {
    for (const w of this.d.store.waits.pending({ kind: "routine" })) {
      if (field(w.spec, "routineId") === routineId) this.catchUp(w);
    }
  }

  /* --------------------------------------------------------------- driving */

  private drive(id: string): void {
    if (this.stopped || this.drivers.has(id)) return;
    const controller = new AbortController();
    const drv: Driver = { controller, done: Promise.resolve() };
    drv.done = this.loop(id, controller.signal)
      .catch((e: unknown) => {
        this.d.logger.error("routine driver crashed", { routine: id, error: errorText(e) });
      })
      .finally(() => {
        if (this.drivers.get(id) === drv) this.drivers.delete(id);
      });
    this.drivers.set(id, drv);
  }

  private async stopDriver(id: string): Promise<void> {
    const drv = this.drivers.get(id);
    if (!drv) return;
    drv.controller.abort();
    this.rejectResolvers(id);
    // A step that ignores the abort signal may keep running; don't hang the caller on it.
    await Promise.race([drv.done, delay(5000)]);
    this.drivers.delete(id);
  }

  private rejectResolvers(routineId: string): void {
    for (const [wid, r] of this.resolvers) {
      if (r.routineId === routineId) {
        this.resolvers.delete(wid);
        this.validators.delete(wid);
        r.reject(new Cancelled());
      }
    }
  }

  private async loop(id: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const r = this.d.store.routines.get(id);
      if (r?.status !== "active") return;
      const def = this.d.registry.workflows.get(r.workflow);
      const st = def?.states[r.state];
      if (!def || !st) {
        this.fail(r, `workflow ${r.workflow} or its state ${r.state} is no longer loaded`);
        return;
      }
      // One controller per visit, so an event handler can abandon the visit without stopping the driver.
      const visit = new AbortController();
      const abortVisit = () => {
        visit.abort();
      };
      signal.addEventListener("abort", abortVisit, { once: true });
      const ctx = new Ctx(this, this.d, r, def, visit.signal);
      try {
        if (st.terminal) {
          await ctx.phase("enter", () => st.onEnter?.(ctx));
          this.finish(r, "done");
          return;
        }
        const handlers = this.watch(ctx, def, r);
        let outcome: { kind: "move"; t: Transition<string> } | ({ kind: "handler" } & Fired);
        if (handlers.fired) {
          outcome = { kind: "handler", ...handlers.fired };
        } else {
          const body = this.runVisit(ctx, def, st, r);
          body.catch(() => undefined); // if a handler wins, the abandoned body rejects with Cancelled
          outcome = await Promise.race([
            body.then((t) => ({ kind: "move" as const, t })),
            handlers.next.then((f) => ({ kind: "handler" as const, ...f })),
          ]);
        }
        if (isAborted(signal)) return;
        ctx.throwIfReplayDiverged();
        if (outcome.kind === "handler") {
          visit.abort();
          this.rejectResolvers(id);
          const h = outcome.h;
          const reason = h.reason ?? `on ${h.event}`;
          if (h.cancel) {
            this.cancelNow(this.mustGet(id), "workflow", reason);
            return;
          }
          if (h.patch) this.patchFromEvent(def, id, h, outcome.result);
          this.commit(this.mustGet(id), h.goto ?? r.state, reason, "workflow");
          continue;
        }
        if (holds(this.mustGet(id).control, outcome.t.to)) {
          // Stopped for a person: Continue resolves this; a move by hand abandons the visit instead.
          await this.park(ctx, HOLD, "hold", toJson({ from: r.state, to: outcome.t.to, reason: outcome.t.reason ?? "" }), {});
          if (isAborted(signal)) return;
          ctx.throwIfReplayDiverged();
        }
        this.commit(this.mustGet(id), outcome.t.to, outcome.t.reason ?? "", "workflow");
      } catch (e) {
        if (isAborted(signal) || e instanceof Cancelled) return;
        if (!(await this.afterFailure(r, def, st, ctx.replayError ?? e, signal))) return;
      } finally {
        signal.removeEventListener("abort", abortVisit);
      }
    }
  }

  /** Slots, then enter, run and exit. Returns the move the workflow chose. */
  private async runVisit(ctx: Ctx, def: AnyWorkflow, st: StateDef<string, unknown, unknown>, r: RoutineRecord): Promise<Transition<string>> {
    await this.acquire(ctx, def, st);
    await ctx.phase("enter", () => st.onEnter?.(ctx));
    const t = (await ctx.phase("run", async () => {
      const out = st.run ? await st.run(ctx) : await ctx.waitForever();
      return toJson(typeof out === "string" ? { to: out } : out);
    })) as unknown as Transition<string>;
    if (!st.next?.includes(t.to)) throw new Error(`${r.state} returned ${t.to}, which is not in next: [${st.next?.join(", ") ?? ""}]`);
    ctx.enterPhase(`guard:${t.to}`);
    const refusal = await this.checkGuard(def, r, t.to, ctx);
    ctx.checkPhaseEnd();
    if (refusal) throw new Error(`guard of ${t.to} refused: ${refusal}`);
    await ctx.phase("exit", () => st.onExit?.(ctx));
    ctx.throwIfAborted();
    return t;
  }

  /**
   * Queue for the pool slots this visit needs (the workflow's and the state's)
   * until it holds all of them. A name stands for the global pool and the
   * space's pool of that name, whichever are declared: a slot in each.
   */
  private async acquire(ctx: Ctx, def: AnyWorkflow, st: StateDef<string, unknown, unknown>): Promise<void> {
    const view = { input: ctx.input, data: ctx.data };
    const r = ctx.record;
    const expand = (names: string[], scope: SlotRequest["scope"]) =>
      [...new Set(names.flatMap((n) => this.d.registry.slots(r.space, n)))].map((pool) => ({ pool, scope }));
    const sessionPools = new Set(poolNames(st.sessionUses, view));
    const want: SlotRequest[] = [...expand(poolNames(def.uses, view), "routine"), ...expand(poolNames(st.uses, view).filter((p) => !sessionPools.has(p)), "visit")];
    if (want.length === 0) return;
    for (let n = 0; ; n++) {
      const held = this.d.store.leases.held({ routineId: r.id });
      const missing = want.filter(
        (w) => !held.some((l) => l.pool === w.pool && l.scope === w.scope && (w.scope === "routine" || l.visit === r.visit)),
      );
      if (missing.length === 0) return;
      const key = `__slot/${String(n)}`;
      const existing = this.d.store.waits.byKey(r.id, r.visit, key);
      if (existing && existing.status !== "pending") continue;
      await this.park(ctx, key, "slot", toJson({ pools: missing }), {});
    }
  }

  /**
   * The workflow's event handlers for this visit, as waits. `fired` is a
   * handler whose wait already resolved (on a replay), so it wins without
   * running the state again.
   */
  private watch(ctx: Ctx, def: AnyWorkflow, r: RoutineRecord): { fired: Fired | null; next: Promise<Fired> } {
    const active = (def.on ?? []).map((h, i) => ({ h, i })).filter(({ h }) => (h.in ? h.in.includes(r.state) : !def.states[r.state]?.terminal));
    if (active.length === 0) return { fired: null, next: new Promise<never>(() => undefined) };
    for (const { h, i } of active) {
      const w = this.d.store.waits.byKey(r.id, r.visit, `__on/${String(i)}`);
      if (w?.status === "resolved") return { fired: { h, result: w.result }, next: new Promise<never>(() => undefined) };
    }
    const since = this.d.store.journal.get(r.id, r.visit, "__seq")?.result;
    const view = { input: ctx.input, data: ctx.data, routineId: r.id };
    const next = Promise.race(
      active.map(({ h, i }) => {
        const where = typeof h.where === "function" ? h.where(view) : (h.where ?? null);
        const spec = toJson({ topic: h.event, where });
        return this.park(ctx, `__on/${String(i)}`, "event", spec, { topic: h.event, ...(typeof since === "number" ? { sinceSeq: since } : {}) }).then((result) => ({ h, result }));
      }),
    );
    next.catch(() => undefined);
    return { fired: null, next };
  }

  /** A handler's `patch`, from the event its wait resolved with. Deterministic, so a replay that repeats it changes nothing. */
  private patchFromEvent(def: AnyWorkflow, id: string, h: AnyHandler, result: Json): void {
    const value = isRecord(result) ? result["value"] : undefined;
    if (!h.patch || !isRecord(value)) return;
    const current = this.mustGet(id).data;
    const data = isRecord(current) ? current : {};
    const update = h.patch(value as unknown as EventRecord, { input: this.mustGet(id).input, data });
    const merged = { ...data, ...(update as object) };
    const json = toJson(def.data ? parseWith(def.data, merged, "data") : merged);
    this.d.store.routines.update(id, { data: json, updatedAt: this.d.clock.now() });
  }

  /** Returns true when the loop should try again. */
  private async afterFailure(
    r: RoutineRecord,
    def: AnyWorkflow,
    st: StateDef<string, unknown, unknown>,
    e: unknown,
    signal: AbortSignal,
  ): Promise<boolean> {
    // Reusing the same journal cannot repair divergence, nor can a retry policy make a model appear.
    const policy = e instanceof NonDeterministicReplay || isModelUnavailable(e) ? { max: 0 } : (st.retry ?? def.retry ?? { max: 0 });
    const attempts = r.attempts + 1;
    const message = errorText(e);
    const now = this.d.clock.now();
    this.d.store.routines.update(r.id, { attempts, error: message, updatedAt: now });
    this.d.store.history.append({ routineId: r.id, at: now, kind: "error", from: r.state, to: null, message, by: "engine" });
    this.changed(r.id);
    if (attempts <= policy.max) {
      const backoff = parseDuration(policy.backoff ?? "5s") * 2 ** (attempts - 1);
      await delay(backoff, signal);
      return !signal.aborted;
    }
    this.fail(r, message);
    return false;
  }

  private async checkGuard(def: AnyWorkflow, r: RoutineRecord, to: string, ctx?: Ctx): Promise<string | undefined> {
    const target = def.states[to];
    if (!target?.guard) return undefined;
    // A manual guard shares the visit with the live driver, not its operation sequence.
    const c = ctx ?? new Ctx(this, this.d, r, def, new AbortController().signal, { recordOps: false });
    const verdict = await target.guard(c);
    return verdict === true ? undefined : verdict;
  }

  private commit(r: RoutineRecord, to: string, reason: string, by: string): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.cancelWaits(r.id, r.visit);
      this.dismissFailures(r.id);
      if (!this.d.store.sessions.list({ routineId: r.id, open: true }).some((s) => s.visit <= r.visit)) this.d.store.leases.release(r.id, now, { scope: "visit" });
      this.d.store.routines.update(r.id, { state: to, visit: r.visit + 1, attempts: 0, error: null, progress: null, updatedAt: now });
      this.d.store.journal.put({ routineId: r.id, visit: r.visit + 1, key: "__seq", result: this.d.store.events.lastSeq(), at: now });
      const def = this.d.registry.workflows.get(r.workflow);
      if (def) this.d.store.journal.put({ routineId: r.id, visit: r.visit + 1, key: VERSION_KEY, result: versionOf(def), at: now });
      // What the next state receives: the data as the visit left it.
      const data = this.d.store.routines.get(r.id)?.data ?? r.data;
      this.d.store.history.append({ routineId: r.id, at: now, kind: "transition", from: r.state, to, message: reason, by }, data);
    });
    this.d.bus.publish("routine.transition", { routineId: r.id, workflow: r.workflow, from: r.state, to, reason, by }, "engine", { space: r.space });
    this.cancelVisitChildren(r);
    this.scheduleAdmit();
    this.changed(r.id);
  }

  /** Owned children started in the visit `r` just left: nothing will read them any more. */
  private cancelVisitChildren(r: RoutineRecord): void {
    for (const child of this.d.store.routines.list({ parentId: r.id })) {
      if (FINISHED.has(child.status) || this.d.store.kv.get(`owned-visit:${child.id}`) !== r.visit) continue;
      void this.cancel(child.id, "engine", `parent ${r.id} left ${r.state} (visit ${String(r.visit)})`).catch((e: unknown) => this.d.logger.warn("child cancellation failed", { error: errorText(e) }));
    }
  }

  private finish(r: RoutineRecord, status: "done"): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.d.store.routines.update(r.id, { status, progress: null, updatedAt: now });
      if (this.writersStopped(r.id)) this.d.store.leases.release(r.id, now);
    });
    this.d.bus.publish("routine.finished", { routineId: r.id, workflow: r.workflow, status }, "engine", { space: r.space });
    this.wakeRoutineWaiters(r.id);
    this.scheduleAdmit();
    this.changed(r.id);
  }

  private fail(r: RoutineRecord, message: string): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.d.store.routines.update(r.id, { status: "failed", error: message, updatedAt: now });
      if (this.writersStopped(r.id)) this.d.store.leases.release(r.id, now);
      this.dismissFailures(r.id);
      this.d.store.attention.insert({
        id: newId(),
        routineId: r.id,
        waitId: null,
        kind: "failure",
        title: `${r.title}: failed in ${r.state}`,
        body: "```\n" + message + "\n```",
        options: ["retry", "cancel"],
        spec: null,
        status: "open",
        response: null,
        createdAt: now,
        resolvedAt: null,
      });
    });
    this.d.bus.publish("routine.finished", { routineId: r.id, workflow: r.workflow, status: "failed" }, "engine", { space: r.space });
    this.scheduleAdmit();
    void this.d.notifier.notify(`${prefix(r)}${r.title} failed in ${r.state}: ${message.slice(0, 120)}`);
    this.changed(r.id);
  }

  private cancelWaits(routineId: string, visit: number): void {
    const now = this.d.clock.now();
    for (const w of this.d.store.waits.pending({ routineId })) {
      if (w.visit > visit) continue;
      this.d.store.waits.update(w.id, { status: "cancelled", resolvedAt: now });
      // Losers of a Promise.race stay pending forever; rejecting them could surface as unhandled.
      this.resolvers.delete(w.id);
      this.validators.delete(w.id);
      const a = this.d.store.attention.byWait(w.id);
      if (a?.status === "open") this.d.store.attention.update(a.id, { status: "dismissed", resolvedAt: now });
    }
  }

  private dismissFailures(routineId: string): void {
    const now = this.d.clock.now();
    for (const a of this.d.store.attention.list({ status: "open", routineId })) {
      if (a.kind === "failure") this.d.store.attention.update(a.id, { status: "dismissed", resolvedAt: now });
    }
  }

  /* ------------------------------------------------- used by contexts */

  /** @internal Register (or re-attach to) a wait and park the coroutine on it. */
  async park(ctx: Ctx, key: string, kind: string, spec: Json, opts: ParkOptions): Promise<Json> {
    const { store, clock } = this.d;
    const r = ctx.record;
    let w = store.waits.byKey(r.id, r.visit, key);
    if (!w) {
      const now = clock.now();
      const fresh: WaitRecord = {
        id: newId(),
        routineId: r.id,
        visit: r.visit,
        key,
        kind,
        topic: opts.topic ?? null,
        spec,
        status: "pending",
        result: null,
        createdSeq: opts.sinceSeq ?? store.events.lastSeq(),
        dueAt: opts.dueAt ?? null,
        progress: null,
        createdAt: now,
        resolvedAt: null,
      };
      const attention = opts.attention;
      store.tx(() => {
        store.waits.insert(fresh);
        if (attention) {
          store.attention.insert({
            id: newId(),
            routineId: r.id,
            waitId: fresh.id,
            ...attention,
            status: "open",
            response: null,
            createdAt: now,
            resolvedAt: null,
          });
        }
      });
      if (attention) void this.d.notifier.notify(`${prefix(r)}${r.title} needs you: ${attention.title}`);
      this.changed(r.id);
      w = fresh;
    }
    if (w.status === "resolved") return w.result;
    if (w.status === "cancelled" || ctx.signal.aborted) throw new Cancelled();
    const waitId = w.id;
    if (opts.validator) this.validators.set(waitId, opts.validator);
    const parked = new Promise<Json>((resolve, reject) => {
      this.resolvers.set(waitId, {
        routineId: r.id,
        resolve: (v) => {
          this.validators.delete(waitId);
          resolve(v);
        },
        reject,
      });
    });
    this.catchUp(w);
    if (kind === "slot") this.scheduleAdmit();
    return parked;
  }

  /** @internal */
  changed(routineId: string): void {
    this.d.changes.emit({ kind: "routine", id: routineId });
  }

  private mustGet(id: string): RoutineRecord {
    const r = this.d.store.routines.get(id);
    if (!r) throw new NotFound(`unknown routine: ${id}`);
    return r;
  }
}

/* ======================================================================= */

/** The `ctx` a state's hooks receive. One per drive of a visit. */
class Ctx implements StateContext<string, unknown, unknown> {
  readonly routine: StateContext<string, unknown, unknown>["routine"];
  readonly space: StateContext<string, unknown, unknown>["space"];
  readonly input: unknown;
  data: unknown;
  readonly wait: Waits;
  readonly agent: StateContext<string, unknown, unknown>["agent"];
  readonly routines: StateContext<string, unknown, unknown>["routines"];
  readonly artifacts: Artifacts;
  readonly sessions: Sessions;
  readonly record: RoutineRecord;
  readonly signal: AbortSignal;
  private readonly engine: Engine;
  private readonly d: EngineDeps;
  private readonly def: AnyWorkflow;
  private readonly recordOps: boolean;
  private phaseName = "init";
  private counter = 0;
  private tailUnbound = false;
  private divergence: NonDeterministicReplay | undefined;

  get replayError(): NonDeterministicReplay | undefined {
    return this.divergence;
  }

  constructor(engine: Engine, d: EngineDeps, record: RoutineRecord, def: AnyWorkflow, signal: AbortSignal, { recordOps = true } = {}) {
    this.engine = engine;
    this.d = d;
    this.record = record;
    this.def = def;
    this.signal = signal;
    this.recordOps = recordOps;
    if (!d.store.journal.get(record.id, record.visit, VERSION_KEY)) {
      d.store.journal.put({ routineId: record.id, visit: record.visit, key: VERSION_KEY, result: versionOf(def), at: d.clock.now() });
    }
    this.routine = { id: record.id, workflow: record.workflow, key: record.key, state: record.state, visit: record.visit, space: record.space };
    this.space = {
      name: record.space,
      settings: record.space === null ? undefined : d.registry.spaces.get(record.space)?.settings,
      waitingOnYou: () => d.store.attention.list({ status: "open" }).filter((a) => (a.routineId === null ? null : (d.store.routines.get(a.routineId)?.space ?? null)) === record.space).length,
    };
    this.input = record.input;
    // Replays must see data as it was when the visit began, not as it is now.
    const snap = d.store.journal.get(record.id, record.visit, "__data");
    if (snap) {
      this.data = snap.result;
    } else {
      this.data = record.data;
      d.store.journal.put({ routineId: record.id, visit: record.visit, key: "__data", result: record.data, at: d.clock.now() });
    }
    this.wait = this.makeWaits();
    this.agent = {
      start: (spec) => this.startAgent(spec),
      run: async (spec) => {
        const id = await this.startAgent(spec);
        const res = await this.wait.session(id);
        if (res.timedOut) throw new Error("unreachable: session wait without timeout timed out");
        return res.value;
      },
      elapsed: (sessionId) => this.step(`elapsed:${sessionId}`, () => {
        const s = this.d.store.sessions.get(sessionId);
        if (!s || s.routineId !== record.id || s.status !== "ended") throw new Error(`session ${sessionId} has not confirmed exit`);
        return Math.max(0, s.updatedAt - s.startedAt);
      }),
      stop: async (sessionId) => {
        await this.step(`stop:${sessionId}`, async () => {
          const s = this.d.store.sessions.get(sessionId);
          if (!s || s.routineId !== record.id) throw new Error(`unknown session: ${sessionId}`);
          if (s.status === "ended") return null;
          const runner = this.d.registry.runners.get(s.runner);
          if (!runner?.stop) throw new Error(`runner ${s.runner} cannot stop sessions`);
          await runner.stop(s.ref);
          return null;
        });
      },
    };
    const ref = (d: DocumentRecord): ArtifactRef => ({ name: d.name, version: d.version, sha256: d.sha256, state: d.state, visit: d.visit, meta: d.meta, createdAt: d.createdAt });
    const put = (name: string, body: string, meta: Record<string, Json> | undefined) =>
      ref(this.d.store.documents.put(record.id, name, body, this.d.clock.now(), { dedupe: false, state: record.state, visit: record.visit, meta: meta ?? {} }));
    this.artifacts = {
      put: (name, body, meta) =>
        this.typedStep(`artifact:${name}`, () => {
          const a = put(name, body, meta);
          this.engine.changed(record.id);
          return a;
        }),
      putFile: (name, path, meta) =>
        this.typedStep(`artifact:${name}`, async () => {
          if (!(await this.d.fs.exists(path))) throw new Error(`artifact ${name}: no file at ${path}`);
          const a = put(name, await this.d.fs.readText(path), { ...meta, file: path });
          this.engine.changed(record.id);
          return a;
        }),
      get: (name, version) =>
        this.typedStep(`artifact get:${name}:${version === undefined ? "latest" : String(version)}`, (): Artifact | null => {
          const doc = this.d.store.documents.get(record.id, name, version);
          return doc ? { ...ref(doc), body: doc.body } : null;
        }),
      list: (filter) => this.typedStep(`artifact list:${filter?.prefix ?? ""}`, () => this.d.store.documents.list(record.id, filter ?? {}).map(ref)),
    };
    const info = (s: SessionRecord): SessionInfo => ({
      id: s.id,
      description: s.description,
      mode: s.mode,
      status: s.status,
      exitCode: s.exitCode,
      visit: s.visit,
      profile: s.profile,
      model: s.model,
      modelRequested: s.modelRequested,
      resumes: s.resumes,
      forkOf: s.forkOf,
      takeover: s.takeover,
      cwd: s.cwd,
      tags: s.tags,
      startedAt: s.startedAt,
      usage: s.usage,
    });
    const own = (id: string) => {
      const s = this.d.store.sessions.get(id);
      return s?.routineId === record.id ? s : undefined;
    };
    this.sessions = {
      list: (f = {}) =>
        this.typedStep("sessions", () =>
          this.d.store.sessions
            .list({ routineId: record.id })
            .filter((s) => (f.visit === undefined || s.visit === f.visit) && (f.status === undefined || s.status === f.status))
            .filter((s) => Object.entries(f.tags ?? {}).every(([k, v]) => s.tags[k] === v))
            .sort((a, b) => a.startedAt - b.startedAt)
            .map(info),
        ),
      get: (id) => this.typedStep(`session:${id}`, () => {
        const s = own(id);
        return s ? info(s) : null;
      }),
      transcript: (id) =>
        this.typedStep(`transcript:${id}`, async () => {
          if (!own(id)) throw new Error(`session ${id} is not one of this routine's`);
          return (await this.engine.transcript(id)).text;
        }),
    };
    this.routines = {
      cancel: (id, reason = "cancelled by parent") => this.step(`cancel child:${id}`, async () => {
        if (this.d.store.routines.get(id)?.parentId !== record.id || this.d.store.kv.get(`owned:${id}`) !== true) throw new Error(`routine ${id} is not an owned child`);
        await this.engine.cancel(id, `routine:${record.id}`, reason);
      }),
      start: (workflow, req) =>
        this.step(`start:${workflow}:${req.key ?? ""}`, () => {
          if (req.space !== undefined && req.space !== record.space) throw new Error(`a routine in ${record.space ?? "global"} cannot start one in ${req.space}`);
          const id = this.engine.start(workflow, req, `routine:${record.id}`, { parentId: record.id, space: record.space }).routine.id;
          if (req.owned) this.d.store.kv.set(`owned:${id}`, true);
          if (req.owned === true) this.d.store.kv.set(`owned-visit:${id}`, record.visit);
          return id;
        }),
    };
  }

  now(): Promise<number> {
    return this.step("now", () => this.d.clock.now());
  }

  async document(name: string, version?: number): Promise<{ version: number; body: string } | null> {
    return this.step(`document:${name}:${version === undefined ? "latest" : String(version)}`, () => {
      const doc = this.d.store.documents.get(this.record.id, name, version);
      return doc ? { version: doc.version, body: doc.body } : null;
    });
  }

  enterPhase(name: string): void {
    this.phaseName = name;
    this.counter = 0;
    this.tailUnbound = false;
  }

  /** Run a whole hook once per visit. */
  async phase(name: string, fn: () => unknown): Promise<Json> {
    this.throwIfReplayDiverged();
    const key = `__${name}`;
    const done = this.d.store.journal.get(this.record.id, this.record.visit, key);
    if (done) return done.result;
    this.enterPhase(name);
    const out = await fn();
    this.throwIfAborted();
    this.checkPhaseEnd();
    const result = toJson(out);
    this.putJournal(key, result);
    return result;
  }

  private putJournal(key: string, result: Json): void {
    this.d.store.journal.put({ routineId: this.record.id, visit: this.record.visit, key, result, at: this.d.clock.now() });
  }

  private recordedOp(n: number): Operation | undefined {
    return readOp(this.d.store.journal.get(this.record.id, this.record.visit, opRecordKey(this.phaseName, n))?.result);
  }

  private nextKey(op: Operation["op"], name: string): string {
    return this.nextOp(op, name).key;
  }

  private nextOp(op: Operation["op"], name: string): { key: string; recorded: boolean } {
    this.throwIfReplayDiverged();
    const n = this.counter++;
    const key = `${this.phaseName}/${n}:${op}:${name}`;
    if (!this.recordOps) return { key, recorded: false };
    const expected = this.recordedOp(n);
    if (!expected) this.putJournal(opRecordKey(this.phaseName, n), { op, name });
    else if (!compareOp(expected, op, name)) this.diverged(n, expected, { op, name });
    return { key, recorded: expected !== undefined };
  }

  checkPhaseEnd(): void {
    this.throwIfReplayDiverged();
    if (!this.recordOps || this.tailUnbound) return;
    const expected = this.recordedOp(this.counter);
    if (expected) this.diverged(this.counter, expected);
  }

  /** A replay that re-executes an unfinished step can legitimately take another branch. */
  private unbindTail(): void {
    if (this.tailUnbound) return;
    this.tailUnbound = true;
    const start = this.counter;
    if (!this.recordedOp(start)) return;
    // Persist the discarded suffix: a second restart after the step succeeds must not see it either.
    this.d.store.tx(() => {
      for (let n = start; this.recordedOp(n); n++) this.putJournal(opRecordKey(this.phaseName, n), null);
    });
  }

  private diverged(n: number, expected: Operation, actual?: Operation): never {
    const running = versionOf(this.def);
    const recorded = readVersion(this.d.store.journal.get(this.record.id, this.record.visit, VERSION_KEY)?.result) ?? running;
    this.divergence ??= new NonDeterministicReplay(`${this.phaseName}/${n}`, expected, actual, recorded, running);
    throw this.divergence;
  }

  throwIfReplayDiverged(): void {
    if (this.divergence) throw this.divergence;
  }

  throwIfAborted(): void {
    if (this.signal.aborted) throw new Cancelled();
    this.throwIfReplayDiverged();
  }

  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- steps may return nothing
  async step<T extends Json | void>(name: string, fn: () => Promise<T> | T): Promise<T> {
    this.throwIfAborted();
    const { key, recorded } = this.nextOp("step", name);
    const done = this.d.store.journal.get(this.record.id, this.record.visit, key);
    if (done) return done.result as T;
    if (recorded) this.unbindTail();
    const result = toJson(await fn());
    this.throwIfAborted();
    this.putJournal(key, result);
    return result as T;
  }

  /**
   * Say where the state is, for the dashboard. Not journaled: a replay says
   * it again, which leaves it as it was. Ignored once the visit is over.
   */
  progress(value: Json): Promise<void> {
    this.throwIfAborted();
    const now = this.d.store.routines.get(this.record.id);
    if (now?.visit !== this.record.visit || now.status !== "active") return Promise.resolve();
    this.d.store.routines.update(this.record.id, { progress: value, updatedAt: this.d.clock.now() });
    this.engine.changed(this.record.id);
    return Promise.resolve();
  }

  /** `step` for a result that is JSON in fact but not by its type (records with known fields). */
  typedStep<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    return this.step(name, async () => toJson(await fn())) as Promise<unknown> as Promise<T>;
  }

  async patch(update: object): Promise<void> {
    const next = await this.step("patch", () => {
      const current = this.d.store.routines.get(this.record.id)?.data;
      const merged = { ...(isRecord(current) ? current : {}), ...update };
      const value = this.def.data ? parseWith(this.def.data, merged, "data") : merged;
      const json = toJson(value);
      this.d.store.routines.update(this.record.id, { data: json, updatedAt: this.d.clock.now() });
      this.engine.changed(this.record.id);
      return json;
    });
    this.data = next;
  }

  async publish(topic: string, payload: Json): Promise<void> {
    if (this.def.emits && !this.def.emits.includes(topic)) throw new Error(`workflow ${this.def.name} publishes ${topic}, which is not in its emits`);
    await this.step(`publish:${topic}`, () => {
      this.d.bus.publish(topic, payload, `routine:${this.record.id}`, { space: this.record.space });
      return null;
    });
  }

  async notify(message: string): Promise<void> {
    await this.step("notify", async () => {
      await this.d.notifier.notify(message);
      return null;
    });
  }

  async log(message: string): Promise<void> {
    await this.step("log", () => {
      this.d.store.history.append({
        routineId: this.record.id,
        at: this.d.clock.now(),
        kind: "log",
        from: null,
        to: null,
        message,
        by: this.record.state,
      });
      this.engine.changed(this.record.id);
      return null;
    });
  }

  exec(command: string, args: string[], options?: { cwd?: string; input?: string }) {
    return this.d.exec.run(command, args, options);
  }

  readFile(path: string): Promise<string> {
    return this.d.fs.readText(path);
  }

  writeFile(path: string, text: string): Promise<void> {
    return this.d.fs.writeText(path, text);
  }

  signalCommand(name: string): string {
    return this.d.signalCommand(this.record.id, name);
  }

  get workDir(): string {
    return this.d.workDir(this.record.id);
  }

  go(to: string, reason?: string): Transition<string> {
    return reason === undefined ? { to } : { to, reason };
  }

  waitForever(): Promise<never> {
    return this.engine.park(this, this.nextKey("wait", "manual"), "manual", null, {}) as Promise<never>;
  }

  private async startAgent(spec: AgentStart): Promise<string> {
    if (spec.resume !== undefined && spec.fork !== undefined) throw new Error(`${spec.description}: resume or fork, not both`);
    const source = spec.resume ?? spec.fork;
    // A fork reads the conversation, so it waits for its writers too; forks themselves are not writers of it.
    if (source !== undefined) await this.conversationFree(source, spec.description);
    // A fixed key (not nested counter-based steps) keeps replay stable when admission parks.
    const { key, recorded } = this.nextOp("step", `agent:${spec.description}`);
    const done = this.d.store.journal.get(this.record.id, this.record.visit, key);
    if (done) return done.result as string;
    if (recorded) this.unbindTail();
    const idKey = `${key}/id`;
    const reservation = this.d.store.journal.get(this.record.id, this.record.visit, idKey);
    const id = typeof reservation?.result === "string" ? reservation.result : newId();
    if (!reservation) this.d.store.journal.put({ routineId: this.record.id, visit: this.record.visit, key: idKey, result: id, at: this.d.clock.now() });
    const state = this.def.states[this.record.state];
    const view = { input: this.input, data: this.data };
    const sessionNames = poolNames(state?.sessionUses, view);
    const wanted = [...new Set([...spec.uses ?? [], ...sessionNames].flatMap((n) => this.d.registry.slots(this.record.space, n)))];
    // Upgrade old loop-wide agent leases between turns, never under a live writer.
    if (this.d.store.sessions.list({ routineId: this.record.id, open: true }).length === 0) {
      for (const name of sessionNames) for (const pool of this.d.registry.slots(this.record.space, name)) {
        this.d.store.leases.release(this.record.id, this.d.clock.now(), { scope: "visit", pool });
      }
    }
    const held = this.d.store.leases.held({ routineId: this.record.id });
    if (wanted.some((pool) => held.some((l) => l.pool === pool && l.scope !== "session"))) throw new Error("session pools must not also be held by the state or routine");
    try {
      // A replayed grant is only good while its leases are: a reservation
      // released in the meantime (an unknown start outcome, say) queues again.
      for (let n = 0; ; n++) {
        const have = this.d.store.leases.held({ routineId: this.record.id }).filter((l) => l.sessionId === id).map((l) => l.pool);
        const missing = wanted.filter((pool) => !have.includes(pool));
        if (missing.length === 0) break;
        const slotKey = n === 0 ? `${key}/slot` : `${key}/slot/${String(n)}`;
        const existing = this.d.store.waits.byKey(this.record.id, this.record.visit, slotKey);
        if (existing && existing.status !== "pending") continue;
        await this.engine.park(this, slotKey, "slot", toJson({
          pools: missing.map((pool) => ({ pool, scope: "session", sessionId: id })),
          ...(spec.queueWarningAfter === undefined ? {} : { warningAfterMs: parseDuration(spec.queueWarningAfter) }),
        }), {});
        this.throwIfReplayDiverged();
      }
      this.throwIfAborted();
    } catch (e) {
      // Admission was abandoned before the runner was invoked.
      this.d.store.leases.release(this.record.id, this.d.clock.now(), { sessionId: id });
      throw e;
    }
    let invoked = false;
    try {
      // Admission metadata is engine-only, never sent to a runner.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { runner: runnerName, resume, fork, tags, uses: _uses, queueWarningAfter: _warning, ...rest } = spec;
      let runner = this.d.registry.runner(runnerName);
      let prev: SessionRecord | undefined;
      if (source !== undefined) {
        prev = this.d.store.sessions.get(source);
        if (!prev) throw new Error(`cannot ${resume === undefined ? "fork" : "resume"} unknown session ${source}`);
        if (runnerName !== undefined && runnerName !== prev.runner) throw new Error(`session ${source} ran on ${prev.runner}, not ${runnerName}`);
        runner = this.d.registry.runner(prev.runner);
      }
      const { prompt: given, ...place } = rest;
      const text = given === undefined ? undefined : promptText(given);
      const base: AgentSpec = { ...place, ...(text === undefined ? {} : { prompt: text }) };
      if (wanted.length > 0) this.d.store.kv.set(startInvokedKey(id), this.d.clock.now());
      invoked = true;
      const ref = await runner.start(prev === undefined ? base : resume !== undefined ? { ...base, resume: prev.ref } : { ...base, fork: prev.ref });
      const now = this.d.clock.now();
      const asked = spec.model === undefined ? null : typeof spec.model === "string" ? spec.model : spec.model.id;
      const s: SessionRecord = {
        id,
        routineId: this.record.id,
        visit: this.record.visit,
        runner: runner.name,
        ref,
        description: spec.description,
        mode: spec.mode,
        status: "starting",
        exitCode: null,
        attention: null,
        attentionAt: null,
        attachHint: null,
        startedAt: now,
        updatedAt: now,
        resumes: resume ?? null,
        takeover: false,
        forkOf: fork ?? null,
        profile: prev?.profile || spec.profile,
        model: asked === null ? (prev?.model ?? null) : null,
        modelRequested: asked ?? prev?.modelRequested ?? null,
        cwd: prev?.cwd ?? null,
        tags: tags ?? {},
        usage: null,
      };
      this.d.store.sessions.insert(s);
      if (given !== undefined) this.d.store.sessions.setPrompt(s.id, promptParts(given));
      this.d.changes.emit({ kind: "session", id: s.id });
      this.throwIfAborted();
      this.d.store.journal.put({ routineId: this.record.id, visit: this.record.visit, key, result: s.id, at: now });
      return s.id;
    } catch (e) {
      // No writer exists if the runner was never asked, or refused before spawning
      // (model unavailable). Any other runner failure is an unknown outcome:
      // reconcileReservation holds the capacity for a grace period, then frees it.
      const spawned = this.d.store.sessions.get(id);
      if (spawned && this.signal.aborted) await this.d.registry.runners.get(spawned.runner)?.stop?.(spawned.ref);
      if (!spawned && (!invoked || isModelUnavailable(e))) {
        this.d.store.leases.release(this.record.id, this.d.clock.now(), { sessionId: id });
        this.d.store.kv.set(startInvokedKey(id), null);
      }
      this.engine.admit();
      throw e;
    }
  }

  /**
   * One writer per conversation: before resuming `sessionId`, wait for every
   * session still running in its conversation to end (a take-over you still
   * have open, say). What is running is journaled, so a replay waits on the
   * same sessions.
   */
  private async conversationFree(sessionId: string, description: string): Promise<void> {
    for (;;) {
      const busy = await this.step(`conversation free: ${description}`, () => {
        const running = this.engine.runningInConversation(sessionId);
        if (running.length > 0) {
          this.d.store.history.append({
            routineId: this.record.id,
            at: this.d.clock.now(),
            kind: "log",
            from: null,
            to: null,
            message: `${description} waits for ${running.map((s) => s.description).join(", ")} to end: one writer per conversation`,
            by: this.record.state,
          });
          this.engine.changed(this.record.id);
        }
        return running.map((s) => s.id);
      });
      if (busy.length === 0) return;
      for (const id of busy) await this.wait.session(id);
    }
  }

  private makeWaits(): Waits {
    const timeoutAt = (t: Duration | undefined) => (t === undefined ? null : this.d.clock.now() + parseDuration(t));
    const timed = <T>(raw: Json) => raw as unknown as WaitResult<T>;
    const park = (kind: string, name: string, spec: Json, opts: Parameters<Engine["park"]>[4]) => {
      this.throwIfAborted();
      return this.engine.park(this, this.nextKey("wait", name), kind, spec, opts);
    };
    return {
      event: async <P>(topic: string, options: { where?: Json; timeout?: Duration; after?: number } = {}) => {
        if (!this.d.registry.topics.has(topic)) throw new Error(`unknown topic: ${topic}`);
        const spec = { topic, where: options.where ?? null };
        const since = options.after === undefined ? {} : { sinceSeq: options.after };
        return timed<EventRecord & { payload: P }>(await park("event", topic, spec, { topic, dueAt: timeoutAt(options.timeout), ...since }));
      },
      signal: async <T>(name: string, options: { timeout?: Duration; schema?: z.ZodType<T> } = {}): Promise<WaitResult<T>> => {
        const schema = options.schema;
        const spec = toJson({
          topic: "routine.signal",
          where: { routineId: this.record.id, name },
          ...(schema ? { validated: true, schema: jsonSchemaOf(schema) } : {}),
        });
        const raw = timed<EventRecord>(
          await park("event", `signal:${name}`, spec, {
            topic: "routine.signal",
            dueAt: timeoutAt(options.timeout),
            ...(schema ? { validator: schema } : {}),
          }),
        );
        if (raw.timedOut) return raw;
        const payload = raw.value.payload;
        const data = isRecord(payload) ? (payload["data"] ?? null) : null;
        return { timedOut: false, value: schema ? schema.parse(data) : (data as T) };
      },
      sleep: async (duration) => {
        await park("timer", "sleep", null, { dueAt: this.d.clock.now() + parseDuration(duration) });
      },
      until: async (at) => {
        await park("timer", "until", null, { dueAt: typeof at === "number" ? at : at.getTime() });
      },
      file: async (path, options = {}) => timed<string>(await park("file", path, { path }, { dueAt: timeoutAt(options.timeout) })),
      process: async (pid, options = {}) => timed<null>(await park("process", String(pid), { pid }, { dueAt: timeoutAt(options.timeout) })),
      session: async (sessionId, options = {}) =>
        timed<SessionResult>(await park("session", sessionId, { sessionId }, { dueAt: timeoutAt(options.timeout) })),
      approval: async (req) => {
        const options = req.options ?? ["approve", "rework"];
        const attention = { title: req.title, body: req.body ?? "", options };
        return (await park("approval", req.title, toJson(attention), {
          attention: { kind: "approval", ...attention, spec: null },
        })) as unknown as ApprovalResponse;
      },
      input: async <T>(req: { title: string; body?: string; schema: z.ZodType<T>; initial?: Json }): Promise<T> => {
        const spec = toJson({ schema: jsonSchemaOf(req.schema), initial: req.initial ?? null });
        const raw = await park("input", req.title, spec, {
          attention: { kind: "input", title: req.title, body: req.body ?? "", options: [], spec },
          validator: req.schema,
        });
        return req.schema.parse(raw);
      },
      review: async (req) => {
        const options = req.options ?? ["approve", "rework"];
        const { version } = await this.step(`document:${req.document}`, () => {
          const doc = this.d.store.documents.put(this.record.id, req.document, req.body, this.d.clock.now(), { state: this.record.state, visit: this.record.visit, meta: { ...req.meta, review: true } });
          return { version: doc.version };
        });
        const previous = this.d.store.attention
          .list({ routineId: this.record.id })
          .find((a) => a.kind === "review" && a.status === "resolved" && field(a.spec, "document") === req.document);
        const spec = toJson({
          document: req.document,
          version,
          format: req.format ?? "markdown",
          description: req.description ?? "",
          previous: previous ? { version: isRecord(previous.spec) ? previous.spec["version"] : null, review: previous.response, replies: req.replies ?? [] } : null,
        });
        const raw = await park("review", req.document, spec, {
          attention: { kind: "review", title: req.title, body: req.body, options, spec },
        });
        return raw as unknown as ReviewResponse;
      },
      routine: (async (routineId: string, options?: { timeout?: Duration; failures?: boolean }) => {
        const res = timed<RoutineResult>(await park("routine", routineId, { routineId, failures: options?.failures ?? false }, { dueAt: timeoutAt(options?.timeout) }));
        if (options?.timeout !== undefined) return res;
        if (res.timedOut) throw new Error("unreachable: routine wait without timeout timed out");
        return res.value;
      }) as Waits["routine"],
      custom: async (kind, spec, options = {}) => {
        if (!this.d.registry.providers.has(kind)) throw new Error(`no wait provider for kind ${kind}`);
        return timed<Json>(await park(kind, kind, spec, { dueAt: timeoutAt(options.timeout) }));
      },
    };
  }
}

/* ======================================================================= */

/** Notifications name the space, so you can tell projects apart without opening the dashboard. */
function prefix(r: RoutineRecord): string {
  return r.space === null ? "rudimentary: " : `rudimentary [${r.space}]: `;
}

function poolNames(uses: Uses<unknown, unknown> | undefined, view: { input: unknown; data: unknown }): string[] {
  if (!uses) return [];
  return [...new Set(typeof uses === "function" ? uses(view) : uses)];
}

function routineResult(routineId: string, r: RoutineRecord | undefined): RoutineResult {
  return { routineId, status: r?.status === "done" ? "done" : r?.status === "failed" ? "failed" : "cancelled", data: r?.data ?? null };
}

/** JSON schema for display (forms, `rudimentary show`); null for schemas zod cannot express. */
function jsonSchemaOf(schema: z.ZodType): Json {
  try {
    return toJson(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }));
  } catch {
    return null;
  }
}

function specWhere(spec: Json): Json | undefined {
  return isRecord(spec) ? spec["where"] : undefined;
}

function parseWith<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Invalid(`invalid ${what}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Reads the flag through a call so narrowing from an earlier check does not stick across awaits. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

/** The runner's `ModelUnavailableError`, told by name so core needs no runtime import from the ports. */
function isModelUnavailable(e: unknown): boolean {
  return e instanceof Error && e.name === "ModelUnavailableError";
}
