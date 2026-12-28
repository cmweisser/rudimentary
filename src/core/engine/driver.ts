// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AnyWorkflow, EventHandler, StateDef, Transition } from "../define.ts";
import { parseDuration } from "../duration.ts";
import { isRecord, toJson, type Json } from "../json.ts";
import type { EventRecord, RoutineRecord } from "../model.ts";
import type { SlotRequest } from "../pools.ts";
import { NonDeterministicReplay } from "../replay.ts";
import { Ctx, type CtxDeps } from "./ctx/index.ts";
import { Cancelled, HOLD, changed, delay, errorText, holds, isAborted, mustGet, parseWith, poolNames, type EngineDeps } from "./kit.ts";
import type { RoutineLifecycle } from "./lifecycle.ts";
import { isModelUnavailable } from "./sessions.ts";
import type { WaitRegistry } from "./waits.ts";

type Driver = { controller: AbortController; done: Promise<void> };
type AnyHandler = EventHandler<string, unknown, unknown>;
/** A handler whose wait resolved, with what it resolved with. */
interface Fired {
  h: AnyHandler;
  result: Json;
}
type DriverLifecycle = Pick<RoutineLifecycle, "commit" | "finish" | "fail" | "cancelNow">;

/** Runs a routine's coroutine, one journaled visit at a time. */
export class RoutineDriver {
  private readonly drivers = new Map<string, Driver>();
  private stopped = false;
  private readonly d: EngineDeps;
  private readonly waits: WaitRegistry;
  private readonly ctxDeps: CtxDeps;
  private readonly lifecycle: DriverLifecycle;

  constructor(ctxDeps: CtxDeps, lifecycle: DriverLifecycle) {
    this.ctxDeps = ctxDeps;
    this.d = ctxDeps.d;
    this.waits = ctxDeps.waits;
    this.lifecycle = lifecycle;
  }

  drive(id: string): void {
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

  async stopDriver(id: string): Promise<void> {
    const drv = this.drivers.get(id);
    if (!drv) return;
    drv.controller.abort();
    this.waits.rejectResolvers(id);
    // A step that ignores the abort signal may keep running; don't hang the caller on it.
    await Promise.race([drv.done, delay(5000)]);
    this.drivers.delete(id);
  }

  private async loop(id: string, signal: AbortSignal): Promise<void> {
    let first = true;
    while (!signal.aborted) {
      // Between visits, let the rest of the process run: a state that leaves at once, again and again (a poller
      // with no wait), would otherwise starve timers, I/O and every other routine.
      if (!first) await new Promise((r) => setImmediate(r));
      first = false;
      if (isAborted(signal)) return;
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
            this.lifecycle.cancelNow(mustGet(this.d, id), "workflow", reason);
            return;
          }
          if (h.patch) this.patchFromEvent(def, id, h, outcome.result);
          this.lifecycle.commit(mustGet(this.d, id), h.goto ?? r.state, reason, "workflow");
          continue;
        }
        if (holds(mustGet(this.d, id).control, outcome.t.to)) {
          // Stopped for a person: Continue resolves this; a move by hand abandons the visit instead.
          await this.waits.park(ctx, HOLD, "hold", toJson({ from: r.state, to: outcome.t.to, reason: outcome.t.reason ?? "" }), {});
          if (isAborted(signal)) return;
          ctx.throwIfReplayDiverged();
        }
        this.lifecycle.commit(mustGet(this.d, id), outcome.t.to, outcome.t.reason ?? "", "workflow", outcome.t.exit);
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
    const current = mustGet(this.d, id).data;
    const data = isRecord(current) ? current : {};
    const update = h.patch(value as unknown as EventRecord, { input: mustGet(this.d, id).input, data });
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
    changed(this.d, r.id);
    if (attempts <= policy.max) {
      const backoff = parseDuration(policy.backoff ?? "5s") * 2 ** (attempts - 1);
      await delay(backoff, signal);
      return !signal.aborted;
    }
    this.lifecycle.fail(r, message);
    return false;
  }

  async checkGuard(def: AnyWorkflow, r: RoutineRecord, to: string, ctx?: Ctx): Promise<string | undefined> {
    const target = def.states[to];
    if (!target?.guard) return undefined;
    // A manual guard shares the visit with the live driver, not its operation sequence.
    const c = ctx ?? new Ctx(this.ctxDeps, r, def, new AbortController().signal, { recordOps: false });
    const verdict = await target.guard(c);
    return verdict === true ? undefined : verdict;
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    const all = [...this.drivers.values()];
    for (const drv of all) drv.controller.abort();
    this.waits.rejectAll();
    // Cancel the delay when the coroutines finish first: a timer left behind would keep the process alive for 3s.
    const late = new AbortController();
    await Promise.race([Promise.allSettled(all.map((x) => x.done)), delay(3000, late.signal)]);
    late.abort();
  }

  /** Resolves once no coroutine is running a step (tests use this). */
  async idle(): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < 2000) {
      const busy = [...this.drivers.keys()].filter((id) => !this.waits.isParked(id));
      if (busy.length === 0) return;
      // Most steps finish within a few event loop turns (a file read, a fake); check every turn at first, then every 10 ms.
      await (Date.now() - start < 10 ? new Promise((r) => setImmediate(r)) : delay(10));
    }
  }
}
