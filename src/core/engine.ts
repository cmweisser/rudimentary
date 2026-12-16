import { z } from "zod";
import type { AnyWorkflow, ApprovalResponse, EventHandler, ReviewResponse, StartRequest, StateDef, Transition } from "./define.ts";
import { parseDuration } from "./duration.ts";
import { field, isRecord, toJson, type Json } from "./json.ts";
import { NO_CONTROL, type EventRecord, type RoutineControl, type RoutineRecord, type SessionRecord, type WaitRecord } from "./model.ts";
import { Pools, type SlotRequest } from "./pools.ts";
import { reviewAnswerSchema } from "./review.ts";
import { Invalid, NotFound } from "./registry.ts";
import { NonDeterministicReplay, VERSION_KEY, versionOf } from "./replay.ts";
import type { Conversation } from "../ports/runner.ts";
import { Cancelled, FINISHED, changed, delay, errorText, isAborted, newId, parseWith, poolNames, specWhere, type EngineDeps } from "./engine/kit.ts";
import { Ctx, type CtxDeps, type RoutineCommands } from "./engine/ctx/index.ts";
import { RoutineLifecycle } from "./engine/lifecycle.ts";
import { Admission } from "./engine/admission.ts";
import { SessionManager, START_UNKNOWN_GRACE_MS, isModelUnavailable, startInvokedKey } from "./engine/sessions.ts";
import { WaitRegistry } from "./engine/waits.ts";
import { writersStopped } from "./engine/writers.ts";

export { START_UNKNOWN_GRACE_MS } from "./engine/sessions.ts";
export { Cancelled, errorText, newId, type EngineDeps } from "./engine/kit.ts";

/** The wait a routine is held at before a move, in step mode or at a breakpoint. */
const HOLD = "__hold";

function holds(c: RoutineControl, to: string): boolean {
  return c.step || c.breakpoints.includes(to);
}

/** Prefix of the description of a session started by `takeOver`. */
const TAKE_OVER = "take over: ";

type Driver = { controller: AbortController; done: Promise<void> };
type AnyHandler = EventHandler<string, unknown, unknown>;
/** A handler whose wait resolved, with what it resolved with. */
interface Fired {
  h: AnyHandler;
  result: Json;
}
/**
 * Runs routines. A routine's current state runs as an ordinary async
 * coroutine; everything with an effect (steps, waits, patches, agent starts)
 * goes through the journal. After a restart the coroutine runs again from the
 * top and journaled operations return their recorded results, so it
 * converges on where it was without repeating work.
 */
export class Engine implements RoutineCommands {
  private readonly drivers = new Map<string, Driver>();
  private readonly waits: WaitRegistry;
  private readonly lifecycle: RoutineLifecycle;
  private readonly ctxDeps: CtxDeps;
  private readonly takeoverStarting = new Set<string>();
  private readonly admission: Admission;
  private readonly d: EngineDeps;
  private readonly sessions: SessionManager;
  readonly pools: Pools;

  constructor(deps: EngineDeps) {
    this.d = deps;
    this.sessions = new SessionManager(deps);
    this.pools = new Pools(deps.store, deps.registry, deps.clock);
    this.waits = new WaitRegistry(deps, () => { this.admission.scheduleAdmit(); });
    this.admission = new Admission(deps, this.pools, this.waits, this.sessions);
    this.lifecycle = new RoutineLifecycle(deps, this.waits, this.sessions, this.admission, (id, by, reason) => this.cancel(id, by, reason));
    this.ctxDeps = { d: deps, waits: this.waits, sessions: this.sessions, commands: this, admission: this.admission };
  }

  /* ------------------------------------------------------------ lifecycle */

  /** Pick up every routine that was active when the process stopped. */
  recover(): number {
    const active = this.d.store.routines.list({ status: ["active"] });
    for (const r of active) this.drive(r.id);
    for (const r of this.d.store.routines.list({ status: ["cancelled"] })) {
      if (!writersStopped(this.d.store, r.id)) this.lifecycle.resumeCancellation(r);
    }
    this.admission.scheduleAdmit();
    return active.length;
  }

  /** Hand out free pool slots to routines queued for them. The scheduler calls it every tick, too. */
  admit(): void {
    this.admission.admit();
  }

  async shutdown(): Promise<void> {
    this.admission.stop();
    const all = [...this.drivers.values()];
    for (const drv of all) drv.controller.abort();
    this.waits.rejectAll();
    await Promise.race([Promise.allSettled(all.map((x) => x.done)), delay(3000)]);
  }

  /** Resolves once no coroutine is running a step (tests use this). */
  async idle(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const busy = [...this.drivers.keys()].filter((id) => !this.waits.isParked(id));
      if (busy.length === 0) return;
      await delay(10);
    }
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
      if (old?.status === "failed") this.lifecycle.cancelNow(old, by, "replaced by a new start");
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
    this.lifecycle.commit(fresh, to, opts.reason ?? (opts.force ? "forced" : "manual"), opts.by);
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
      this.lifecycle.dismissFailures(id);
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
    await this.sessions.stopVisitSessions(id, r.visit);
    const fresh = this.mustGet(id);
    this.lifecycle.commit(fresh, fresh.state, "run again from scratch", by);
    this.d.store.routines.update(id, { status: "active" });
    this.drive(id);
  }

  /** Cancel a routine: its waits, its pool slots and its agent sessions (where the runner can stop them). */
  async cancel(id: string, by: string, reason = "cancelled"): Promise<void> {
    const r = this.mustGet(id);
    if (FINISHED.has(r.status)) return;
    await this.stopDriver(id);
    this.lifecycle.cancelNow(this.mustGet(id), by, reason);
  }

  /** A session's conversation as text, from its runner; null if the runner has none. */
  transcript(sessionId: string): Promise<{ session: SessionRecord; text: string | null }> {
    return this.sessions.transcript(sessionId);
  }

  /** The session's conversation as turns, tool calls and results whole; null where the runner cannot tell. */
  conversation(sessionId: string): Promise<Conversation | null> {
    return this.sessions.conversation(sessionId);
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
    this.sessions.reconcileLeases();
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
    return this.sessions.runningInConversation(sessionId);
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
    this.admission.scheduleAdmit();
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
        const validator = this.waits.validatorFor(a.waitId);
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
      const v = this.waits.validatorFor(w.id);
      if (!v) continue;
      const parsed = v.safeParse(data ?? null);
      if (!parsed.success) throw new Invalid(`signal ${name} refused: ${z.prettifyError(parsed.error)}`);
    }
    this.d.bus.publish("routine.signal", data === undefined ? { routineId, name } : { routineId, name, data }, by, { external: true, space: r.space });
  }

  /** Resolve a pending wait; the waiting coroutine (if running) continues. */
  resolveWait(waitId: string, result: Json): boolean {
    return this.waits.resolveWait(waitId, result);
  }

  updateWaitProgress(w: WaitRecord, progress: Json): void {
    this.waits.updateWaitProgress(w, progress);
  }

  /* --------------------------------------------------------------- driving */

  private drive(id: string): void {
    if (this.admission.isStopped || this.drivers.has(id)) return;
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
    this.waits.rejectResolvers(id);
    // A step that ignores the abort signal may keep running; don't hang the caller on it.
    await Promise.race([drv.done, delay(5000)]);
    this.drivers.delete(id);
  }

  private async loop(id: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const r = this.d.store.routines.get(id);
      if (r?.status !== "active") return;
      const def = this.d.registry.workflows.get(r.workflow);
      const st = def?.states[r.state];
      if (!def || !st) {
        this.lifecycle.fail(r, `workflow ${r.workflow} or its state ${r.state} is no longer loaded`);
        return;
      }
      // One controller per visit, so an event handler can abandon the visit without stopping the driver.
      const visit = new AbortController();
      const abortVisit = () => {
        visit.abort();
      };
      signal.addEventListener("abort", abortVisit, { once: true });
      const ctx = new Ctx(this.ctxDeps, r, def, visit.signal);
      try {
        if (st.terminal) {
          await ctx.phase("enter", () => st.onEnter?.(ctx));
          this.lifecycle.finish(r, "done");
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
          this.waits.rejectResolvers(id);
          const h = outcome.h;
          const reason = h.reason ?? `on ${h.event}`;
          if (h.cancel) {
            this.lifecycle.cancelNow(this.mustGet(id), "workflow", reason);
            return;
          }
          if (h.patch) this.patchFromEvent(def, id, h, outcome.result);
          this.lifecycle.commit(this.mustGet(id), h.goto ?? r.state, reason, "workflow");
          continue;
        }
        if (holds(this.mustGet(id).control, outcome.t.to)) {
          // Stopped for a person: Continue resolves this; a move by hand abandons the visit instead.
          await this.waits.park(ctx, HOLD, "hold", toJson({ from: r.state, to: outcome.t.to, reason: outcome.t.reason ?? "" }), {});
          if (isAborted(signal)) return;
          ctx.throwIfReplayDiverged();
        }
        this.lifecycle.commit(this.mustGet(id), outcome.t.to, outcome.t.reason ?? "", "workflow");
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
      await this.waits.park(ctx, key, "slot", toJson({ pools: missing }), {});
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
        return this.waits.park(ctx, `__on/${String(i)}`, "event", spec, { topic: h.event, ...(typeof since === "number" ? { sinceSeq: since } : {}) }).then((result) => ({ h, result }));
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
    this.lifecycle.fail(r, message);
    return false;
  }

  private async checkGuard(def: AnyWorkflow, r: RoutineRecord, to: string, ctx?: Ctx): Promise<string | undefined> {
    const target = def.states[to];
    if (!target?.guard) return undefined;
    // A manual guard shares the visit with the live driver, not its operation sequence.
    const c = ctx ?? new Ctx(this.ctxDeps, r, def, new AbortController().signal, { recordOps: false });
    const verdict = await target.guard(c);
    return verdict === true ? undefined : verdict;
  }

  /** @internal */
  changed(routineId: string): void {
    changed(this.d, routineId);
  }

  private mustGet(id: string): RoutineRecord {
    const r = this.d.store.routines.get(id);
    if (!r) throw new NotFound(`unknown routine: ${id}`);
    return r;
  }
}
