// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { z } from "zod";
import type { RoutineResult } from "../define.ts";
import { field, isRecord, toJson, type Json } from "../json.ts";
import { matches } from "../match.ts";
import type { AttentionItem, EventRecord, RoutineRecord, WaitRecord } from "../model.ts";
import { visibleIn } from "../registry.ts";
import { Cancelled, FINISHED, changed, newId, prefix, specWhere, type EngineDeps } from "./kit.ts";
import { writersStopped } from "./writers.ts";

export type ParkTarget = { record: RoutineRecord; signal: AbortSignal };
export type ParkOptions = {
  topic?: string;
  dueAt?: number | null;
  /** Events after this sequence number count (default: the latest one now). */
  sinceSeq?: number;
  attention?: Pick<AttentionItem, "kind" | "title" | "body" | "options" | "spec">;
  /** Checks a signal's data or a form's values; kept in memory, registered again on every replay. */
  validator?: z.ZodType;
};

type Resolver = { routineId: string; resolve: (v: Json) => void; reject: (e: unknown) => void };

export class WaitRegistry {
  private readonly resolvers = new Map<string, Resolver>();
  private readonly validators = new Map<string, z.ZodType>();
  private readonly d: EngineDeps;
  private readonly onSlotParked: () => void;

  constructor(d: EngineDeps, onSlotParked: () => void) {
    this.d = d;
    this.onSlotParked = onSlotParked;
    d.bus.subscribe((event) => { this.onEvent(event); });
  }

  validatorFor(waitId: string): z.ZodType | undefined {
    return this.validators.get(waitId);
  }

  rejectAll(): void {
    for (const [id, r] of this.resolvers) {
      this.resolvers.delete(id);
      r.reject(new Cancelled());
    }
  }

  /** Register (or re-attach to) a wait and park the coroutine on it. */
  async park(target: ParkTarget, key: string, kind: string, spec: Json, opts: ParkOptions): Promise<Json> {
    const { store, clock } = this.d;
    const r = target.record;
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
      changed(this.d, r.id);
      w = fresh;
    }
    if (w.status === "resolved") return w.result;
    if (w.status === "cancelled" || target.signal.aborted) throw new Cancelled();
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
    if (kind === "slot") this.onSlotParked();
    return parked;
  }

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
    changed(this.d, resolved.routineId);
    return true;
  }

  updateWaitProgress(w: WaitRecord, progress: Json): void {
    if (JSON.stringify(progress) === JSON.stringify(w.progress)) return;
    this.d.store.waits.update(w.id, { progress });
    changed(this.d, w.routineId);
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
  accepts(w: WaitRecord, e: EventRecord): boolean {
    if (!matches(e.payload, specWhere(w.spec))) return false;
    if (e.space !== null && !visibleIn(e.space, this.d.store.routines.get(w.routineId)?.space ?? null)) return false;
    if (!(isRecord(w.spec) && w.spec["validated"] === true)) return true;
    const v = this.validators.get(w.id);
    if (!v) return false; // not re-registered yet after a restart; the catch-up on park decides
    return v.safeParse(isRecord(e.payload) ? (e.payload["data"] ?? null) : null).success;
  }

  catchUp(w: WaitRecord): void {
    if (w.kind === "routine") {
      const id = field(w.spec, "routineId");
      const child = this.d.store.routines.get(id);
      if (!child || ((FINISHED.has(child.status) || (child.status === "failed" && isRecord(w.spec) && w.spec["failures"] === true)) && writersStopped(this.d.store, id))) this.resolveWait(w.id, toJson({ timedOut: false, value: routineResult(id, child) }));
      return;
    }
    if (w.kind !== "event" || !w.topic) return;
    const hit = this.d.store.events.after(w.createdSeq, { topic: w.topic }).find((e) => this.accepts(w, e));
    if (hit) this.resolveWait(w.id, toJson({ timedOut: false, value: hit }));
  }

  wakeRoutineWaiters(routineId: string): void {
    for (const w of this.d.store.waits.pending({ kind: "routine" })) {
      if (field(w.spec, "routineId") === routineId) this.catchUp(w);
    }
  }

  rejectResolvers(routineId: string): void {
    for (const [wid, r] of this.resolvers) {
      if (r.routineId === routineId) {
        this.resolvers.delete(wid);
        this.validators.delete(wid);
        r.reject(new Cancelled());
      }
    }
  }

  cancelWaits(routineId: string, visit: number): void {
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

  isParked(routineId: string): boolean {
    return [...this.resolvers.values()].some((r) => r.routineId === routineId);
  }
}

function routineResult(routineId: string, r: RoutineRecord | undefined): RoutineResult {
  return { routineId, status: r?.status === "done" ? "done" : r?.status === "failed" ? "failed" : "cancelled", data: r?.data ?? null };
}
