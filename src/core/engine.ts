import { z } from "zod";
import type { Bus } from "./bus.ts";
import type { Changes } from "./changes.ts";
import type {
  AnyWorkflow,
  ApprovalResponse,
  SessionResult,
  StartRequest,
  StateContext,
  StateDef,
  Transition,
  WaitResult,
  Waits,
} from "./define.ts";
import { parseDuration, type Duration } from "./duration.ts";
import { isRecord, toJson, type Json } from "./json.ts";
import { matches } from "./match.ts";
import type { EventRecord, RoutineRecord, SessionRecord, WaitRecord } from "./model.ts";
import { Invalid, NotFound, type Registry } from "./registry.ts";
import type { AgentSpec } from "../ports/runner.ts";
import type { Store } from "../ports/store.ts";
import type { Clock, Exec, FileSystem, Logger, Notifier } from "../ports/system.ts";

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
}

/** Thrown into a coroutine whose visit was abandoned (moved, retried, cancelled). */
export class Cancelled extends Error {
  constructor() {
    super("visit cancelled");
  }
}

type Resolver = { routineId: string; resolve: (v: Json) => void; reject: (e: unknown) => void };
type Driver = { controller: AbortController; done: Promise<void> };

const FINISHED = new Set(["done", "cancelled"]);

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
  private stopped = false;
  private readonly d: EngineDeps;

  constructor(deps: EngineDeps) {
    this.d = deps;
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
    return active.length;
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

  start(workflow: string, req: StartRequest, by: string): { routine: RoutineRecord; created: boolean } {
    const { store, clock } = this.d;
    const def = this.d.registry.workflow(workflow);
    const input = parseWith(def.input, req.input, `input for ${workflow}`);
    const data = def.data ? parseWith(def.data, {}, `initial data for ${workflow}`) : {};
    const key = req.key ?? null;
    const now = clock.now();
    const result = store.tx(() => {
      if (key !== null) {
        const existing = store.routines.findOpenByKey(workflow, key);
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
        attempts: 0,
        error: null,
        createdAt: now,
        updatedAt: now,
      };
      store.routines.insert(r);
      store.history.append({ routineId: r.id, at: now, kind: "start", from: null, to: r.state, message: "started", by });
      return { routine: r, created: true };
    });
    if (result.created) {
      this.d.bus.publish("routine.started", { routineId: result.routine.id, workflow, key, by }, "engine");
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

  async cancel(id: string, by: string, reason = "cancelled"): Promise<void> {
    const r = this.mustGet(id);
    if (FINISHED.has(r.status)) return;
    await this.stopDriver(id);
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.cancelWaits(id, r.visit);
      this.dismissFailures(id);
      this.d.store.routines.update(id, { status: "cancelled", updatedAt: now });
      this.d.store.history.append({ routineId: id, at: now, kind: "cancel", from: r.state, to: null, message: reason, by });
    });
    this.d.bus.publish("routine.finished", { routineId: id, workflow: r.workflow, status: "cancelled" }, "engine");
    this.changed(id);
  }

  /** Answer an approval item from the dashboard. */
  resolveAttention(attentionId: string, decision: string, comment: string, by: string): void {
    const a = this.d.store.attention.get(attentionId);
    if (!a) throw new NotFound(`unknown attention item: ${attentionId}`);
    if (a.status !== "open") throw new Invalid(`attention item is ${a.status}`);
    if (a.kind !== "approval" || !a.waitId) throw new Invalid("only approvals can be answered; retry or cancel the routine instead");
    if (!a.options.includes(decision)) throw new Invalid(`decision must be one of: ${a.options.join(", ")}`);
    const response: ApprovalResponse = { decision, comment };
    this.resolveWait(a.waitId, toJson(response));
    if (a.routineId) {
      this.d.store.history.append({
        routineId: a.routineId,
        at: this.d.clock.now(),
        kind: "log",
        from: null,
        to: null,
        message: `${a.title}: ${decision}${comment ? ` — ${comment}` : ""}`,
        by,
      });
    }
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
      if (e.seq > w.createdSeq && matches(e.payload, specWhere(w.spec))) {
        this.resolveWait(w.id, toJson({ timedOut: false, value: e }));
      }
    }
  }

  private catchUp(w: WaitRecord): void {
    if (w.kind !== "event" || !w.topic) return;
    const where = specWhere(w.spec);
    const hit = this.d.store.events.after(w.createdSeq, { topic: w.topic }).find((e) => matches(e.payload, where));
    if (hit) this.resolveWait(w.id, toJson({ timedOut: false, value: hit }));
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
    for (const [wid, r] of this.resolvers) {
      if (r.routineId === id) {
        this.resolvers.delete(wid);
        r.reject(new Cancelled());
      }
    }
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
        this.fail(r, `workflow ${r.workflow} or its state ${r.state} is no longer loaded`);
        return;
      }
      const ctx = new Ctx(this, this.d, r, def, signal);
      try {
        if (st.terminal) {
          await ctx.phase("enter", () => st.onEnter?.(ctx));
          this.finish(r, "done");
          return;
        }
        await ctx.phase("enter", () => st.onEnter?.(ctx));
        const t = (await ctx.phase("run", async () => {
          const out = st.run ? await st.run(ctx) : await ctx.waitForever();
          return toJson(typeof out === "string" ? { to: out } : out);
        })) as unknown as Transition<string>;
        if (!st.next?.includes(t.to)) throw new Error(`${r.state} returned ${t.to}, which is not in next: [${st.next?.join(", ") ?? ""}]`);
        const refusal = await this.checkGuard(def, r, t.to, ctx);
        if (refusal) throw new Error(`guard of ${t.to} refused: ${refusal}`);
        await ctx.phase("exit", () => st.onExit?.(ctx));
        if (isAborted(signal)) return;
        this.commit(this.mustGet(id), t.to, t.reason ?? "", "workflow");
      } catch (e) {
        if (isAborted(signal) || e instanceof Cancelled) return;
        if (!(await this.afterFailure(r, def, st, e, signal))) return;
      }
    }
  }

  /** Returns true when the loop should try again. */
  private async afterFailure(
    r: RoutineRecord,
    def: AnyWorkflow,
    st: StateDef<string, unknown, unknown>,
    e: unknown,
    signal: AbortSignal,
  ): Promise<boolean> {
    const policy = st.retry ?? def.retry ?? { max: 0 };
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
    const c = ctx ?? new Ctx(this, this.d, r, def, new AbortController().signal);
    const verdict = await target.guard(c);
    return verdict === true ? undefined : verdict;
  }

  private commit(r: RoutineRecord, to: string, reason: string, by: string): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.cancelWaits(r.id, r.visit);
      this.dismissFailures(r.id);
      this.d.store.routines.update(r.id, { state: to, visit: r.visit + 1, attempts: 0, error: null, updatedAt: now });
      this.d.store.history.append({ routineId: r.id, at: now, kind: "transition", from: r.state, to, message: reason, by });
    });
    this.d.bus.publish("routine.transition", { routineId: r.id, workflow: r.workflow, from: r.state, to, reason, by }, "engine");
    this.changed(r.id);
  }

  private finish(r: RoutineRecord, status: "done"): void {
    this.d.store.routines.update(r.id, { status, updatedAt: this.d.clock.now() });
    this.d.bus.publish("routine.finished", { routineId: r.id, workflow: r.workflow, status }, "engine");
    this.changed(r.id);
  }

  private fail(r: RoutineRecord, message: string): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.d.store.routines.update(r.id, { status: "failed", error: message, updatedAt: now });
      this.dismissFailures(r.id);
      this.d.store.attention.insert({
        id: newId(),
        routineId: r.id,
        waitId: null,
        kind: "failure",
        title: `${r.title}: failed in ${r.state}`,
        body: "```\n" + message + "\n```",
        options: ["retry", "cancel"],
        status: "open",
        response: null,
        createdAt: now,
        resolvedAt: null,
      });
    });
    this.d.bus.publish("routine.finished", { routineId: r.id, workflow: r.workflow, status: "failed" }, "engine");
    void this.d.notifier.notify(`rudimentary: ${r.title} failed in ${r.state}: ${message.slice(0, 120)}`);
    this.changed(r.id);
  }

  private cancelWaits(routineId: string, visit: number): void {
    const now = this.d.clock.now();
    for (const w of this.d.store.waits.pending({ routineId })) {
      if (w.visit > visit) continue;
      this.d.store.waits.update(w.id, { status: "cancelled", resolvedAt: now });
      // Losers of a Promise.race stay pending forever; rejecting them could surface as unhandled.
      this.resolvers.delete(w.id);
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
  async park(
    ctx: Ctx,
    key: string,
    kind: string,
    spec: Json,
    opts: { topic?: string; dueAt?: number | null; attention?: { title: string; body: string; options: string[] } },
  ): Promise<Json> {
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
        createdSeq: store.events.lastSeq(),
        dueAt: opts.dueAt ?? null,
        progress: null,
        createdAt: now,
        resolvedAt: null,
      };
      store.tx(() => {
        store.waits.insert(fresh);
        if (opts.attention) {
          store.attention.insert({
            id: newId(),
            routineId: r.id,
            waitId: fresh.id,
            kind: "approval",
            title: opts.attention.title,
            body: opts.attention.body,
            options: opts.attention.options,
            status: "open",
            response: null,
            createdAt: now,
            resolvedAt: null,
          });
        }
      });
      if (opts.attention) void this.d.notifier.notify(`rudimentary: ${r.title} needs you: ${opts.attention.title}`);
      this.changed(r.id);
      w = fresh;
    }
    if (w.status === "resolved") return w.result;
    if (w.status === "cancelled" || ctx.signal.aborted) throw new Cancelled();
    const waitId = w.id;
    const parked = new Promise<Json>((resolve, reject) => {
      this.resolvers.set(waitId, { routineId: r.id, resolve, reject });
    });
    this.catchUp(w);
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
  readonly input: unknown;
  data: unknown;
  readonly wait: Waits;
  readonly agent: StateContext<string, unknown, unknown>["agent"];
  readonly record: RoutineRecord;
  readonly signal: AbortSignal;
  private readonly engine: Engine;
  private readonly d: EngineDeps;
  private readonly def: AnyWorkflow;
  private phaseName = "init";
  private counter = 0;

  constructor(engine: Engine, d: EngineDeps, record: RoutineRecord, def: AnyWorkflow, signal: AbortSignal) {
    this.engine = engine;
    this.d = d;
    this.record = record;
    this.def = def;
    this.signal = signal;
    this.routine = { id: record.id, workflow: record.workflow, key: record.key, state: record.state, visit: record.visit };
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
    };
  }

  /** Run a whole hook once per visit. */
  async phase(name: string, fn: () => unknown): Promise<Json> {
    const key = `__${name}`;
    const done = this.d.store.journal.get(this.record.id, this.record.visit, key);
    if (done) return done.result;
    this.phaseName = name;
    this.counter = 0;
    const result = toJson(await fn());
    this.throwIfAborted();
    this.d.store.journal.put({ routineId: this.record.id, visit: this.record.visit, key, result, at: this.d.clock.now() });
    return result;
  }

  private nextKey(op: string, name: string): string {
    return `${this.phaseName}/${this.counter++}:${op}:${name}`;
  }

  private throwIfAborted(): void {
    if (this.signal.aborted) throw new Cancelled();
  }

  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- steps may return nothing
  async step<T extends Json | void>(name: string, fn: () => Promise<T> | T): Promise<T> {
    this.throwIfAborted();
    const key = this.nextKey("step", name);
    const done = this.d.store.journal.get(this.record.id, this.record.visit, key);
    if (done) return done.result as T;
    const result = toJson(await fn());
    this.throwIfAborted();
    this.d.store.journal.put({ routineId: this.record.id, visit: this.record.visit, key, result, at: this.d.clock.now() });
    return result as T;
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
    await this.step(`publish:${topic}`, () => {
      this.d.bus.publish(topic, payload, `routine:${this.record.id}`);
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

  go(to: string, reason?: string): Transition<string> {
    return reason === undefined ? { to } : { to, reason };
  }

  waitForever(): Promise<never> {
    return this.engine.park(this, this.nextKey("wait", "manual"), "manual", null, {}) as Promise<never>;
  }

  private async startAgent(spec: AgentSpec & { runner?: string }): Promise<string> {
    return this.step(`agent:${spec.description}`, async () => {
      const { runner: runnerName, ...rest } = spec;
      const runner = this.d.registry.runner(runnerName);
      const ref = await runner.start(rest);
      const now = this.d.clock.now();
      const s: SessionRecord = {
        id: newId(),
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
      };
      this.d.store.sessions.insert(s);
      this.d.changes.emit({ kind: "session", id: s.id });
      return s.id;
    });
  }

  private makeWaits(): Waits {
    const timeoutAt = (t: Duration | undefined) => (t === undefined ? null : this.d.clock.now() + parseDuration(t));
    const timed = <T>(raw: Json) => raw as unknown as WaitResult<T>;
    const park = (kind: string, name: string, spec: Json, opts: Parameters<Engine["park"]>[4]) => {
      this.throwIfAborted();
      return this.engine.park(this, this.nextKey("wait", name), kind, spec, opts);
    };
    return {
      event: async <P>(topic: string, options: { where?: Json; timeout?: Duration } = {}) => {
        if (!this.d.registry.topics.has(topic)) throw new Error(`unknown topic: ${topic}`);
        const spec = { topic, where: options.where ?? null };
        return timed<EventRecord & { payload: P }>(await park("event", topic, spec, { topic, dueAt: timeoutAt(options.timeout) }));
      },
      signal: async (name, options = {}) => {
        const spec = { topic: "routine.signal", where: { routineId: this.record.id, name } };
        const raw = timed<EventRecord>(
          await park("event", `signal:${name}`, spec, { topic: "routine.signal", dueAt: timeoutAt(options.timeout) }),
        );
        if (raw.timedOut) return raw;
        const payload = raw.value.payload;
        return { timedOut: false, value: isRecord(payload) ? (payload["data"] ?? null) : null };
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
        return (await park("approval", req.title, toJson(attention), { attention })) as unknown as ApprovalResponse;
      },
      custom: async (kind, spec, options = {}) => {
        if (!this.d.registry.providers.has(kind)) throw new Error(`no wait provider for kind ${kind}`);
        return timed<Json>(await park(kind, kind, spec, { dueAt: timeoutAt(options.timeout) }));
      },
    };
  }
}

/* ======================================================================= */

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
