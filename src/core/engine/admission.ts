// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { isRecord } from "../json.ts";
import type { Pools } from "../pools.ts";
import { FINISHED, errorText, type EngineDeps } from "./kit.ts";
import type { SessionManager } from "./sessions.ts";
import type { WaitRegistry } from "./waits.ts";
import { writersStopped } from "./writers.ts";

export class Admission {
  private stopped = false;
  private admitQueued = false;
  private readonly d: EngineDeps;
  private readonly pools: Pools;
  private readonly waits: WaitRegistry;
  private readonly sessions: SessionManager;

  constructor(d: EngineDeps, pools: Pools, waits: WaitRegistry, sessions: SessionManager) {
    this.d = d;
    this.pools = pools;
    this.waits = waits;
    this.sessions = sessions;
  }

  stop(): void {
    this.stopped = true;
  }

  /** Hand out free pool slots to routines queued for them. The scheduler calls it every tick, too. */
  admit(): void {
    this.sessions.reconcileLeases();
    this.pools.admit(
      (w) => {
        this.waits.resolveWait(w.id, { granted: true });
      },
      (w, progress) => {
        this.waits.updateWaitProgress(w, progress);
        const warning = isRecord(w.spec) ? w.spec["warningAfterMs"] : undefined;
        const key = `queue-warning:${w.id}`;
        if (typeof warning === "number" && this.d.clock.now() - w.createdAt >= warning && !this.d.store.kv.get(key)) {
          this.d.store.kv.set(key, true);
          const r = this.d.store.routines.get(w.routineId);
          void this.d.notifier.notify(`${r?.title ?? w.routineId}: still queued for an agent slot; execution budget has not started`).catch((e: unknown) => this.d.logger.warn("queue notification failed", { error: errorText(e) }));
        }
      },
    );
    for (const w of this.d.store.waits.pending({ kind: "routine" })) this.waits.catchUp(w);
    const cleanupCandidates = new Set(this.d.store.sessions.list({ open: true }).map((s) => s.routineId));
    for (const id of cleanupCandidates) {
      const parent = this.d.store.routines.get(id)?.parentId;
      if (parent) cleanupCandidates.add(parent);
    }
    for (const id of cleanupCandidates) {
      const r = this.d.store.routines.get(id);
      if (!r || !FINISHED.has(r.status) || writersStopped(this.d.store, r.id) || this.d.clock.now() - r.updatedAt < 30_000 || this.d.store.kv.get(`cleanup-warning:${r.id}`)) continue;
      this.d.store.kv.set(`cleanup-warning:${r.id}`, true);
      this.d.store.routines.update(r.id, { progress: { phase: "cleanup blocked" } });
      void this.d.notifier.notify(`${r.title}: cleanup blocked; writers have not confirmed exit and capacity remains reserved`).catch(() => undefined);
    }
  }

  scheduleAdmit(): void {
    if (this.admitQueued) return;
    this.admitQueued = true;
    queueMicrotask(() => {
      this.admitQueued = false;
      if (!this.stopped) this.admit();
    });
  }
}
