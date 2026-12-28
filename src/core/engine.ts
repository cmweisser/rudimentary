// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";
import type { AnyWorkflow, ApprovalResponse, ReviewResponse, StartRequest } from "./define.ts";
import { field, isRecord, toJson, type Json } from "./json.ts";
import { NO_CONTROL, type AgentOverrides, type RoutineControl, type RoutineRecord, type SessionRecord, type WaitRecord } from "./model.ts";
import { Pools } from "./pools.ts";
import { reviewAnswerSchema } from "./review.ts";
import { Invalid, NotFound } from "./registry.ts";
import { VERSION_KEY, versionOf } from "./replay.ts";
import type { AgentChoices, Conversation } from "../ports/runner.ts";
import { agentSlots, checkOverrides, mergeChoices, overrideText, type AgentSlot } from "./overrides.ts";
import { FINISHED, HOLD, changed, holds, mustGet, newId, parseWith, specWhere, type EngineDeps } from "./engine/kit.ts";
import type { RoutineCommands } from "./engine/ctx/routines.ts";
import { RoutineDriver } from "./engine/driver.ts";
import { RoutineLifecycle } from "./engine/lifecycle.ts";
import { Admission } from "./engine/admission.ts";
import { SessionManager } from "./engine/sessions.ts";
import { WaitRegistry } from "./engine/waits.ts";
import { writersStopped } from "./engine/writers.ts";

export { START_UNKNOWN_GRACE_MS } from "./engine/sessions.ts";
export { Cancelled, errorText, newId, type EngineDeps } from "./engine/kit.ts";

/** Public commands and wiring for the routine engine. */
/** Overrides in one line: "* → claude/opus, plan.maker → pi/gpt-6.2-sol". */
function overridesText(o: AgentOverrides): string {
  return Object.entries(o).map(([k, v]) => `${k} → ${overrideText(v)}`).join(", ");
}

export class Engine implements RoutineCommands {
  private readonly driver: RoutineDriver;
  private readonly waits: WaitRegistry;
  private readonly lifecycle: RoutineLifecycle;
  private readonly admission: Admission;
  private readonly d: EngineDeps;
  private readonly sessions: SessionManager;
  readonly pools: Pools;

  constructor(deps: EngineDeps) {
    this.d = deps;
    this.pools = new Pools(deps.store, deps.registry, deps.clock);
    this.sessions = new SessionManager(deps, this.pools);
    this.waits = new WaitRegistry(deps, () => { this.admission.scheduleAdmit(); });
    this.admission = new Admission(deps, this.pools, this.waits, this.sessions);
    this.lifecycle = new RoutineLifecycle(deps, this.waits, this.sessions, this.admission, (id, by, reason) => this.cancel(id, by, reason));
    this.driver = new RoutineDriver({ d: deps, waits: this.waits, sessions: this.sessions, commands: this, admission: this.admission }, this.lifecycle);
  }

  /* ------------------------------------------------------------ lifecycle */

  /** Pick up every routine that was active when the process stopped. */
  recover(): number {
    const active = this.d.store.routines.list({ status: ["active"] });
    for (const r of active) this.driver.drive(r.id);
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

  shutdown(): Promise<void> {
    this.admission.stop();
    return this.driver.shutdown();
  }

  /** Resolves once no coroutine is running a step (tests use this). */
  idle(): Promise<void> {
    return this.driver.idle();
  }

  /* ---------------------------------------------------------- commands */

  /**
   * Start a routine (or return the open one with the same key in its space).
   * `opts.space` is where the caller lives (a space's trigger, a parent
   * routine): the routine starts there, and `req.space` may not name another.
   * Without it (global triggers, the API) `req.space` picks, default global.
   */
  start(
    workflow: string,
    req: StartRequest,
    by: string,
    opts: { parentId?: string; space?: string | null; agents?: AgentOverrides } = {},
  ): { routine: RoutineRecord; created: boolean } {
    const { store, clock } = this.d;
    const def = this.d.registry.workflow(workflow);
    // A child takes its parent's choices as they are now, unchecked: they name the parent's agents too.
    const parent = opts.parentId === undefined ? undefined : store.routines.get(opts.parentId);
    const agents = opts.agents ?? parent?.agentOverrides ?? {};
    if (opts.agents) this.checkAgents(def, opts.agents);
    if (opts.space !== undefined && opts.space !== null && req.space !== undefined && req.space !== opts.space) {
      throw new Invalid(`cannot start ${workflow} in space ${req.space} from space ${opts.space}`);
    }
    const space = this.d.registry.space(opts.space ?? req.space)?.name ?? null;
    if (def.spaces && !def.spaces.includes(space)) {
      const where = (sp: string | null) => sp ?? "global";
      throw new Invalid(`${workflow} runs only in ${def.spaces.map(where).join(", ")}, not in ${where(space)}`);
    }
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
        agentOverrides: { ...agents },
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
      if (Object.keys(agents).length) store.history.append({ routineId: r.id, at: now, kind: "log", from: null, to: null, message: `agents: ${overridesText(agents)}`, by });
      return { routine: r, created: true };
    });
    if (result.created) {
      this.d.bus.publish("routine.started", { routineId: result.routine.id, workflow, key, by }, "engine", { space });
      this.changed(result.routine.id);
      this.driver.drive(result.routine.id);
    }
    return result;
  }

  /** Move a routine by hand. Without force the move must be allowed by the state's `next` and the target's guard. */
  async transition(id: string, to: string, opts: { force?: boolean; reason?: string; by: string }): Promise<void> {
    const r = mustGet(this.d, id);
    const def = this.d.registry.workflow(r.workflow);
    if (!(to in def.states)) throw new Invalid(`unknown state: ${to}`);
    if (FINISHED.has(r.status) && !opts.force) throw new Invalid(`routine is ${r.status}; use force to reopen it`);
    if (!opts.force) {
      const st = def.states[r.state];
      if (!st?.next?.includes(to)) throw new Invalid(`${r.state} cannot move to ${to} (allowed: ${st?.next?.join(", ") || "none"})`);
      const refusal = await this.driver.checkGuard(def, r, to);
      if (refusal) throw new Invalid(`guard of ${to} refused: ${refusal}`);
    }
    await this.driver.stopDriver(id);
    const fresh = mustGet(this.d, id);
    this.lifecycle.commit(fresh, to, opts.reason ?? (opts.force ? "forced" : "manual"), opts.by);
    this.d.store.routines.update(id, { status: "active" });
    this.driver.drive(id);
  }

  /** Run the current state again, keeping journaled steps. */
  async retry(id: string, by: string): Promise<void> {
    const r = mustGet(this.d, id);
    if (r.status === "done" || r.status === "cancelled") throw new Invalid(`routine is ${r.status}`);
    await this.driver.stopDriver(id);
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.d.store.routines.update(id, { status: "active", attempts: 0, error: null, updatedAt: now });
      this.d.store.history.append({ routineId: id, at: now, kind: "retry", from: r.state, to: r.state, message: "retry", by });
      this.lifecycle.dismissFailures(id);
    });
    this.changed(id);
    this.driver.drive(id);
  }

  /**
   * Run the current state again from scratch: a new visit of the same state,
   * so nothing journaled is reused; an agent the state starts is a new
   * session, not the one that failed. Retry, by contrast, keeps the visit's
   * journal (right for a crash in plain code, useless after a failed agent
   * session). Sessions of the current visit still running are stopped.
   */
  async rerun(id: string, by: string): Promise<void> {
    const r = mustGet(this.d, id);
    if (r.status === "done" || r.status === "cancelled") throw new Invalid(`routine is ${r.status}`);
    await this.driver.stopDriver(id);
    await this.sessions.stopVisitSessions(id, r.visit);
    const fresh = mustGet(this.d, id);
    this.lifecycle.commit(fresh, fresh.state, "run again from scratch", by);
    this.d.store.routines.update(id, { status: "active" });
    this.driver.drive(id);
  }

  /** Cancel a routine: its waits, its pool slots and its agent sessions (where the runner can stop them). */
  async cancel(id: string, by: string, reason = "cancelled"): Promise<void> {
    const r = mustGet(this.d, id);
    if (FINISHED.has(r.status)) return;
    await this.driver.stopDriver(id);
    this.lifecycle.cancelNow(mustGet(this.d, id), by, reason);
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
  takeOver(sessionId: string, by: string): Promise<SessionRecord> {
    return this.sessions.takeOver(sessionId, by);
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
    const r = mustGet(this.d, id);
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

  /**
   * What every runner offers to switch a routine's agents to, and the agents
   * a routine of `workflow` can switch (its fan-out children's too).
   */
  agentChoices(workflow?: string): AgentChoices & { slots: AgentSlot[] } {
    const choices = mergeChoices([...this.d.registry.runners.values()].flatMap((r) => (r.choices ? [r.choices()] : [])));
    const slots = workflow === undefined ? [] : agentSlots(this.d.registry.workflow(workflow), (n) => this.d.registry.workflows.get(n));
    return { ...choices, slots };
  }

  private checkAgents(def: AnyWorkflow, overrides: AgentOverrides): void {
    const { slots, ...choices } = this.agentChoices(def.name);
    const wrong = checkOverrides(overrides, slots, choices);
    if (wrong) throw new Invalid(`agents: ${wrong}`);
  }

  /**
   * Replace a routine's agent overrides. Agents started from now on take
   * them; sessions running or done keep what they ran on.
   */
  setAgentOverrides(id: string, overrides: AgentOverrides, by: string): AgentOverrides {
    const r = mustGet(this.d, id);
    if (FINISHED.has(r.status)) throw new Invalid(`routine is ${r.status}`);
    this.checkAgents(this.d.registry.workflow(r.workflow), overrides);
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.d.store.routines.update(id, { agentOverrides: overrides, updatedAt: now });
      const said = Object.keys(overrides).length ? overridesText(overrides) : "as the workflow declares (no overrides)";
      this.d.store.history.append({ routineId: id, at: now, kind: "log", from: null, to: null, message: `agents from now on: ${said}`, by });
    });
    this.changed(id);
    return overrides;
  }

  /** Let a held routine make the move it chose. */
  continue(id: string, by: string): void {
    const r = mustGet(this.d, id);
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
    const r = mustGet(this.d, id);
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
        const response: ApprovalResponse = { ...b, by };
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
    const r = mustGet(this.d, routineId);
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
