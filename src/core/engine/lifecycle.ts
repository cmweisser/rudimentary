// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { RoutineRecord } from "../model.ts";
import { VERSION_KEY, versionOf } from "../replay.ts";
import type { Admission } from "./admission.ts";
import { FINISHED, changed, errorText, newId, prefix, type EngineDeps } from "./kit.ts";
import type { SessionManager } from "./sessions.ts";
import type { WaitRegistry } from "./waits.ts";
import { writersStopped } from "./writers.ts";

type CancelRoutine = (id: string, by: string, reason: string) => Promise<void>;

export class RoutineLifecycle {
  private readonly d: EngineDeps;
  private readonly waits: WaitRegistry;
  private readonly sessions: SessionManager;
  private readonly admission: Admission;
  private readonly cancelRoutine: CancelRoutine;

  constructor(d: EngineDeps, waits: WaitRegistry, sessions: SessionManager, admission: Admission, cancelRoutine: CancelRoutine) {
    this.d = d;
    this.waits = waits;
    this.sessions = sessions;
    this.admission = admission;
    this.cancelRoutine = cancelRoutine;
  }

  commit(r: RoutineRecord, to: string, reason: string, by: string, exit?: string): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.waits.cancelWaits(r.id, r.visit);
      this.dismissFailures(r.id);
      if (!this.d.store.sessions.list({ routineId: r.id, open: true }).some((s) => s.visit <= r.visit)) this.d.store.leases.release(r.id, now, { scope: "visit" });
      this.d.store.routines.update(r.id, { state: to, visit: r.visit + 1, attempts: 0, error: null, progress: null, updatedAt: now });
      this.d.store.journal.put({ routineId: r.id, visit: r.visit + 1, key: "__seq", result: this.d.store.events.lastSeq(), at: now });
      const def = this.d.registry.workflows.get(r.workflow);
      if (def) this.d.store.journal.put({ routineId: r.id, visit: r.visit + 1, key: VERSION_KEY, result: versionOf(def), at: now });
      // What the next state receives: the data as the visit left it.
      const data = this.d.store.routines.get(r.id)?.data ?? r.data;
      this.d.store.history.append({ routineId: r.id, at: now, kind: "transition", from: r.state, to, message: reason, by, exit: exit ?? null }, data);
    });
    this.d.bus.publish("routine.transition", { routineId: r.id, workflow: r.workflow, from: r.state, to, reason, by, ...(exit ? { exit } : {}) }, "engine", { space: r.space });
    this.cancelVisitChildren(r);
    this.admission.scheduleAdmit();
    changed(this.d, r.id);
  }

  finish(r: RoutineRecord, status: "done"): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.d.store.routines.update(r.id, { status, progress: null, updatedAt: now });
      if (writersStopped(this.d.store, r.id)) this.d.store.leases.release(r.id, now);
    });
    this.d.bus.publish("routine.finished", { routineId: r.id, workflow: r.workflow, status }, "engine", { space: r.space });
    this.waits.wakeRoutineWaiters(r.id);
    this.admission.scheduleAdmit();
    changed(this.d, r.id);
  }

  fail(r: RoutineRecord, message: string): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.d.store.routines.update(r.id, { status: "failed", error: message, updatedAt: now });
      if (writersStopped(this.d.store, r.id)) this.d.store.leases.release(r.id, now);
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
    this.admission.scheduleAdmit();
    void this.d.notifier.notify(`${prefix(r)}${r.title} failed in ${r.state}: ${message.slice(0, 120)}`);
    changed(this.d, r.id);
  }

  cancelNow(r: RoutineRecord, by: string, reason: string): void {
    const now = this.d.clock.now();
    this.d.store.tx(() => {
      this.waits.cancelWaits(r.id, r.visit);
      this.dismissFailures(r.id);
      if (writersStopped(this.d.store, r.id)) this.d.store.leases.release(r.id, now);
      this.d.store.routines.update(r.id, { status: "cancelled", progress: null, updatedAt: now });
      this.d.store.history.append({ routineId: r.id, at: now, kind: "cancel", from: r.state, to: null, message: reason, by });
    });
    this.d.bus.publish("routine.finished", { routineId: r.id, workflow: r.workflow, status: "cancelled" }, "engine", { space: r.space });
    this.waits.wakeRoutineWaiters(r.id);
    this.admission.scheduleAdmit();
    this.resumeCancellation(r);
    changed(this.d, r.id);
  }

  resumeCancellation(r: RoutineRecord): void {
    for (const child of this.d.store.routines.list({ parentId: r.id })) {
      if (this.d.store.kv.get(`owned:${child.id}`) === true && !FINISHED.has(child.status)) {
        void this.cancelRoutine(child.id, "engine", `parent ${r.id} cancelled`).catch((e: unknown) => this.d.logger.warn("child cancellation failed", { error: errorText(e) }));
      }
    }
    void this.sessions.stopSessions(r.id);
  }

  /** Owned children started in the visit `r` just left: nothing will read them any more. */
  private cancelVisitChildren(r: RoutineRecord): void {
    for (const child of this.d.store.routines.list({ parentId: r.id })) {
      if (FINISHED.has(child.status) || this.d.store.kv.get(`owned-visit:${child.id}`) !== r.visit) continue;
      void this.cancelRoutine(child.id, "engine", `parent ${r.id} left ${r.state} (visit ${String(r.visit)})`).catch((e: unknown) => this.d.logger.warn("child cancellation failed", { error: errorText(e) }));
    }
  }

  dismissFailures(routineId: string): void {
    const now = this.d.clock.now();
    for (const a of this.d.store.attention.list({ status: "open", routineId })) {
      if (a.kind === "failure") this.d.store.attention.update(a.id, { status: "dismissed", resolvedAt: now });
    }
  }
}
