// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { Cron } from "croner";
import type { Bus } from "./bus.ts";
import type { Changes } from "./changes.ts";
import { emitNames, refName, type Schedule, type ScheduleTrigger, type TopicDef, type WaitProvider } from "./define.ts";
import { parseDuration } from "./duration.ts";
import { errorText, type Engine } from "./engine.ts";
import { field, toJson } from "./json.ts";
import { matches } from "./match.ts";
import type { EventRecord, ScheduleRecord, SessionRecord } from "./model.ts";
import { visibleIn, type RegisteredEventTrigger, type RegisteredJob, type RegisteredTrigger, type Registry } from "./registry.ts";
import type { Store } from "../ports/store.ts";
import type { Clock, Exec, Logger } from "../ports/system.ts";

export interface SchedulerDeps {
  store: Store;
  registry: Registry;
  bus: Bus;
  engine: Engine;
  changes: Changes;
  clock: Clock;
  exec: Exec;
  logger: Logger;
  tickMs?: number;
  sessionPollMs?: number;
}

export function nextAfter(schedule: Schedule, from: number): number {
  if ("every" in schedule) return from + parseDuration(schedule.every);
  const next = new Cron(schedule.cron, { paused: true, ...(schedule.timezone ? { timezone: schedule.timezone } : {}) }).nextRun(new Date(from));
  if (!next) throw new Error(`cron expression never fires: ${schedule.cron}`);
  return next.getTime();
}

/**
 * The one timer in the process. Each tick it resolves due timers and
 * timeouts, polls wait providers, refreshes agent session status (one call
 * per runner for all sessions), runs due jobs and fires schedule triggers.
 * Event triggers are pumped from a durable cursor whenever an event lands.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private readonly lastPoll = new Map<string, number>();
  private readonly runningJobs = new Map<string, AbortController>();
  private ticking = false;
  private pumping = false;
  private pumpAgain = false;
  private unsubscribe: (() => void) | undefined;

  private readonly d: SchedulerDeps;

  constructor(deps: SchedulerDeps) {
    this.d = deps;
  }

  start(): void {
    const now = this.d.clock.now();
    for (const j of this.d.registry.jobs.values()) this.initSchedule(`job:${j.name}`, j.schedule, j.runOnStart ?? true, now);
    for (const t of this.d.registry.triggers.values()) {
      if ("schedule" in t.on) this.initSchedule(`trigger:${t.name}`, t.on.schedule, false, now);
    }
    if (this.d.store.kv.get("trigger-cursor") === undefined) this.d.store.kv.set("trigger-cursor", this.d.bus.lastSeq());
    this.unsubscribe = this.d.bus.subscribe(() => {
      this.pump();
    });
    this.pump();
    this.timer = setInterval(() => void this.tick(), this.d.tickMs ?? 1000);
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.unsubscribe?.();
    for (const c of this.runningJobs.values()) c.abort();
  }

  /** Run a job now, outside its schedule. */
  async runJob(name: string): Promise<void> {
    const j = this.d.registry.jobs.get(name);
    if (!j) throw new Error(`unknown job: ${name}`);
    await this.execJob(j);
  }

  private initSchedule(name: string, schedule: Schedule, runOnStart: boolean, now: number): void {
    const prev = this.d.store.schedules.get(name);
    // A slot missed while the process was down fires once, not once per missed slot.
    const nextAt = runOnStart ? now : prev?.nextAt != null ? Math.min(prev.nextAt, nextAfter(schedule, now)) : nextAfter(schedule, now);
    this.d.store.schedules.upsert({
      name,
      nextAt,
      lastAt: prev?.lastAt ?? null,
      lastError: prev?.lastError ?? null,
      lastDurationMs: prev?.lastDurationMs ?? null,
      runs: prev?.runs ?? 0,
    });
  }

  /** Exposed for tests: one pass of everything time-based. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.d.clock.now();
      this.resolveDue(now);
      this.d.engine.admit(); // rate windows move on with time, overrides expire
      await this.pollProviders(now);
      await this.refreshSessions(now);
      this.runDueJobs(now);
      this.fireScheduleTriggers(now);
    } catch (e) {
      this.d.logger.error("scheduler tick failed", { error: errorText(e) });
    } finally {
      this.ticking = false;
    }
  }

  private resolveDue(now: number): void {
    for (const w of this.d.store.waits.dueBefore(now)) {
      this.d.engine.resolveWait(w.id, w.kind === "timer" ? null : { timedOut: true });
    }
  }

  private async pollProviders(now: number): Promise<void> {
    const providers: WaitProvider[] = [...this.d.registry.providers.values(), this.sessionProvider()];
    for (const p of providers) {
      if (now - (this.lastPoll.get(p.kind) ?? 0) < p.intervalMs) continue;
      this.lastPoll.set(p.kind, now);
      for (const w of this.d.store.waits.pending({ kind: p.kind })) {
        try {
          const out = await p.check(w.spec);
          if (out.done) this.d.engine.resolveWait(w.id, toJson({ timedOut: false, value: out.result }));
          else if (out.progress !== undefined) this.d.engine.updateWaitProgress(w, out.progress);
        } catch (e) {
          this.d.engine.updateWaitProgress(w, { error: errorText(e) });
        }
      }
    }
  }

  private sessionProvider(): WaitProvider {
    return {
      kind: "session",
      // A test runtime's faster status refresh should also wake session waits
      // faster. Otherwise five settled turns can still take five real seconds.
      intervalMs: this.d.sessionPollMs ?? 1000,
      check: (spec) => {
        const id = field(spec, "sessionId");
        const s = this.d.store.sessions.get(id);
        if (!s) return Promise.resolve({ done: true, result: { sessionId: id, status: "unknown", exitCode: null } });
        if (s.status === "ended") return Promise.resolve({ done: true, result: { sessionId: id, status: s.status, exitCode: s.exitCode } });
        return Promise.resolve({ done: false, progress: { status: s.status, attention: s.attention } });
      },
    };
  }

  /** One status call per runner covers every open session of every routine. */
  private async refreshSessions(now: number): Promise<void> {
    if (now - (this.lastPoll.get("__sessions") ?? 0) < (this.d.sessionPollMs ?? 5000)) return;
    this.lastPoll.set("__sessions", now);
    const open = this.d.store.sessions.list({ open: true });
    const byRunner = Map.groupBy(open, (s) => s.runner);
    for (const [name, sessions] of byRunner) {
      const runner = this.d.registry.runners.get(name);
      if (!runner) continue;
      try {
        const statuses = await runner.status(sessions.map((s) => s.ref));
        sessions.forEach((s, i) => {
          const st = statuses[i];
          if (!st) return;
          const patch = {
            status: st.status,
            exitCode: st.exitCode,
            attention: st.attention?.message ?? null,
            attentionAt: st.attention?.at ?? null,
            attachHint: st.attachHint,
          };
          const learned = {
            ...(st.model === undefined || st.model === s.model ? {} : { model: st.model }),
            ...(st.modelRequested === undefined || s.modelRequested !== null ? {} : { modelRequested: st.modelRequested }),
            ...(st.cwd === undefined || st.cwd === null || st.cwd === s.cwd ? {} : { cwd: st.cwd }),
            ...(st.usage === undefined || st.usage === null || JSON.stringify(st.usage) === JSON.stringify(s.usage) ? {} : { usage: st.usage }),
          };
          const changed = (Object.keys(patch) as (keyof typeof patch)[]).some((k) => patch[k] !== s[k]) || Object.keys(learned).length > 0;
          if (!changed && st.ref === undefined) return;
          this.d.store.sessions.update(s.id, { ...patch, ...learned, ...(st.ref === undefined ? {} : { ref: st.ref }), updatedAt: now });
          if (st.status === "ended" && s.status !== "ended") this.sessionEnded({ ...s, exitCode: st.exitCode });
          this.d.changes.emit({ kind: "session", id: s.id });
          this.d.engine.changed(s.routineId);
        });
      } catch (e) {
        this.d.logger.warn("session status failed", { runner: name, error: errorText(e) });
      }
    }
  }

  /** Tell the routine's space that one of its sessions ended, so a workflow can notice a take-over it did not start. */
  private sessionEnded(s: SessionRecord): void {
    const space = this.d.store.routines.get(s.routineId)?.space ?? null;
    const payload = { routineId: s.routineId, sessionId: s.id, mode: s.mode, takeover: s.takeover, resumes: s.resumes, exitCode: s.exitCode, startedAt: s.startedAt };
    try {
      this.d.bus.publish("session.ended", payload, "scheduler", { space });
    } catch (e) {
      this.d.logger.warn("session.ended not published", { session: s.id, error: errorText(e) });
    }
  }

  private runDueJobs(now: number): void {
    for (const j of this.d.registry.jobs.values()) {
      const s = this.d.store.schedules.get(`job:${j.name}`);
      if (s?.nextAt == null || s.nextAt > now || this.runningJobs.has(j.name)) continue;
      void this.execJob(j);
    }
  }

  private async execJob(j: RegisteredJob): Promise<void> {
    if (this.runningJobs.has(j.name)) return;
    const controller = new AbortController();
    this.runningJobs.set(j.name, controller);
    const { store, clock, bus } = this.d;
    const started = clock.now();
    const stateKey = `job:${j.name}`;
    // A job renamed or moved into a space carries on from its old state instead of seeing everything as new.
    const state = store.kv.get(stateKey) ?? (j.stateFrom === undefined ? undefined : store.kv.get(`job:${j.stateFrom}`));
    let error: string | null = null;
    try {
      await j.job.run(
        {
          name: j.name,
          space: j.space,
          signal: controller.signal,
          state: state as never,
          setState: (st) => {
            store.kv.set(stateKey, toJson(st));
          },
          // eslint-disable-next-line @typescript-eslint/no-deprecated -- implements both overloads, calls neither
          publish: (ref: string | TopicDef, payload: unknown) => {
            const topic = refName(ref);
            if (j.job.emits && !emitNames(j.job).includes(topic)) throw new Error(`job ${j.job.name} publishes ${topic}, which is not in its emits`);
            bus.publish(topic, payload, `job:${j.name}`, { space: j.space });
          },
          exec: (cmd, args, opts) => this.d.exec.run(cmd, args, opts),
          log: (message) => {
            this.d.logger.info(message, { job: j.name });
          },
          now: () => clock.now(),
        },
        j.config as never,
      );
    } catch (e) {
      error = errorText(e);
      this.d.logger.warn("job failed", { job: j.name, error });
      bus.publish("job.failed", { job: j.name, error }, `job:${j.name}`, { space: j.space });
    } finally {
      this.runningJobs.delete(j.name);
      const prev = store.schedules.get(stateKey);
      const end = clock.now();
      store.schedules.upsert({
        name: stateKey,
        nextAt: nextAfter(j.schedule, Math.max(end, started)),
        lastAt: started,
        lastError: error,
        lastDurationMs: end - started,
        runs: (prev?.runs ?? 0) + 1,
      });
      this.d.changes.emit({ kind: "job", id: j.name });
    }
  }

  private fireScheduleTriggers(now: number): void {
    for (const t of this.d.registry.triggers.values()) {
      if (!("schedule" in t.on)) continue;
      const name = `trigger:${t.name}`;
      const s = this.d.store.schedules.get(name);
      if (s?.nextAt == null || s.nextAt > now) continue;
      const trig = t as ScheduleTrigger & RegisteredTrigger;
      let error: string | null = null;
      try {
        const req = trig.start(s.nextAt);
        if (req) this.d.engine.start(t.workflow, req, name, startIn(t));
      } catch (e) {
        error = errorText(e);
        this.d.bus.publish("trigger.failed", { trigger: t.name, seq: null, error }, name, { space: t.space });
      }
      const next: ScheduleRecord = { ...s, nextAt: nextAfter(trig.on.schedule, now), lastAt: now, lastError: error, runs: s.runs + 1 };
      this.d.store.schedules.upsert(next);
    }
  }

  /** Feed events past the durable cursor to event triggers. Safe to call any time. */
  pump(): void {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        for (;;) {
          const cursor = Number(this.d.store.kv.get("trigger-cursor") ?? 0);
          const batch = this.d.store.events.after(cursor, { limit: 200 });
          if (batch.length === 0) break;
          for (const e of batch) {
            this.dispatch(e);
            this.d.store.kv.set("trigger-cursor", e.seq);
          }
        }
      } while (this.takePumpAgain());
    } finally {
      this.pumping = false;
    }
  }

  /** Set by re-entrant calls while a pump is running. */
  private takePumpAgain(): boolean {
    const again = this.pumpAgain;
    this.pumpAgain = false;
    return again;
  }

  private dispatch(e: EventRecord): void {
    for (const t of this.d.registry.triggers.values()) {
      if (!("event" in t.on) || t.on.event !== e.topic || !visibleIn(e.space, t.space)) continue;
      const trig = t as RegisteredEventTrigger;
      try {
        const where = trig.on.where;
        const hit = typeof where === "function" ? where(e) : matches(e.payload, where);
        if (!hit) continue;
        const req = trig.start(e);
        if (req) this.d.engine.start(t.workflow, req, `trigger:${t.name}`, startIn(t));
      } catch (err) {
        this.d.bus.publish("trigger.failed", { trigger: t.name, seq: e.seq, error: errorText(err) }, `trigger:${t.name}`, { space: t.space });
      }
    }
  }
}

/** A space's trigger starts routines in its space; a global one lets the request choose. */
function startIn(t: RegisteredTrigger): { space?: string } {
  return t.space === null ? {} : { space: t.space };
}
