// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AgentRunner, AgentSpec, Conversation } from "../../ports/runner.ts";
import type { Json } from "../json.ts";
import type { Pools, SlotRequest } from "../pools.ts";
import type { SessionRecord } from "../model.ts";
import { Invalid, NotFound } from "../registry.ts";
import { Cancelled, changed, errorText, newId, type EngineDeps } from "./kit.ts";
import { runningInConversation, writersStopped } from "./writers.ts";

/** How long a session reservation is held after a runner start failed with an unknown outcome. Longer than any runner start may take. */
export const START_UNKNOWN_GRACE_MS = 5 * 60_000;

/** Set just before a runner is asked to start the session: from then on, a writer may exist. */
function startInvokedKey(sessionId: string): string {
  return `start-invoked:${sessionId}`;
}

/** Prefix of the description of a session started by `takeOver`. */
const TAKE_OVER = "take over: ";

interface PreparedStart {
  runner: AgentRunner;
  spec: AgentSpec;
  build: (ref: Json, now: number) => SessionRecord;
  persist: (s: SessionRecord, now: number) => void;
}

interface LaunchRequest<R> {
  sessionId: string;
  routineId: string;
  reserved: boolean;
  signal?: AbortSignal;
  prepare(): PreparedStart;
  recorded(s: SessionRecord, now: number): R;
  onFailed?(): void;
  onUnknownOutcome?(): void;
  /** Take-over releases its start lock when the runner returns, before recording the session. */
  onStartSettled?(): void;
}

export class SessionManager {
  private readonly takeoverStarting = new Set<string>();
  private readonly pools: Pools;
  private readonly d: EngineDeps;

  constructor(d: EngineDeps, pools: Pools) {
    this.pools = pools;
    this.d = d;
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
    if (runner.supportsInteractive === false) throw new Invalid(`${prev.runner} sessions do not support interactive take-over`);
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
    return this.launch({
      sessionId: id,
      routineId: prev.routineId,
      reserved: wanted.length > 0,
      onStartSettled: () => { this.takeoverStarting.delete(prev.routineId); },
      onUnknownOutcome: () => {
        void this.d.notifier.notify(`Take-over start outcome unknown for ${prev.routineId}; its capacity is held for ${String(START_UNKNOWN_GRACE_MS / 60_000)}m, then released`).catch(() => undefined);
      },
      prepare: () => ({
        runner,
        spec: { profile: "", mode: "interactive", description, resume: prev.ref },
        build: (ref, now) => ({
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
        }),
        persist: (s, now) => this.d.store.tx(() => {
          this.d.store.sessions.insert(s);
          this.d.store.history.append({ routineId: s.routineId, at: now, kind: "log", from: null, to: null, message: `took over ${prev.description}`, by });
        }),
      }),
      recorded: (s) => {
        changed(this.d, s.routineId);
        return s;
      },
    });
  }

  /** Start an admitted session. Preparation is inside the failure boundary: it can fail before any writer exists. */
  async launch<R>(req: LaunchRequest<R>): Promise<R> {
    const { store, clock } = this.d;
    const { sessionId, routineId } = req;
    let invoked = false;
    let runnerReturned = false;
    try {
      const { runner, spec, build, persist } = req.prepare();
      if (req.reserved) store.kv.set(startInvokedKey(sessionId), clock.now());
      invoked = true;
      const ref = await runner.start(spec);
      runnerReturned = true;
      req.onStartSettled?.();
      const now = clock.now();
      const s = build(ref, now);
      persist(s, now);
      this.d.changes.emit({ kind: "session", id: s.id });
      if (req.signal?.aborted) throw new Cancelled();
      return req.recorded(s, now);
    } catch (e) {
      // A take-over reports only runner-start errors, not errors while recording a successful start.
      if (runnerReturned && req.onStartSettled) throw e;
      try {
        const spawned = store.sessions.get(sessionId);
        if (spawned && req.signal?.aborted) await this.d.registry.runners.get(spawned.runner)?.stop?.(spawned.ref);
        const unavailable = isModelUnavailable(e);
        // If a writer might exist, keep its capacity for reconciliation.
        if (!spawned && (!invoked || unavailable)) {
          store.leases.release(routineId, clock.now(), { sessionId });
          store.kv.set(startInvokedKey(sessionId), null);
        }
        if (req.reserved && !unavailable) req.onUnknownOutcome?.();
        req.onFailed?.();
        throw e;
      } finally {
        if (!runnerReturned) req.onStartSettled?.();
      }
    }
  }

  /** A lease is capacity, not a promise to stop: only confirmed exits free it. */
  reconcileLeases(): void {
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
      if ((!r || r.status !== "active") && writersStopped(this.d.store, l.routineId)) this.d.store.leases.release(l.routineId, now);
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

  async stopSessions(routineId: string): Promise<void> {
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

  async stopVisitSessions(id: string, visit: number): Promise<void> {
    for (const s of this.d.store.sessions.list({ routineId: id, open: true })) {
      if (s.visit !== visit || s.takeover) continue;
      try {
        await this.d.registry.runners.get(s.runner)?.stop?.(s.ref);
      } catch (e) {
        this.d.logger.warn("could not stop session", { session: s.id, error: errorText(e) });
      }
    }
  }

  /**
   * The sessions still running in `sessionId`'s conversation: those leading
   * back to the same first session, including unknown status: losing contact
   * with a writer is not evidence that it stopped.
   */
  runningInConversation(sessionId: string): SessionRecord[] {
    return runningInConversation(this.d.store, sessionId);
  }
}

/** The runner's `ModelUnavailableError`, told by name so core needs no runtime import from the ports. */
export function isModelUnavailable(e: unknown): boolean {
  return e instanceof Error && e.name === "ModelUnavailableError";
}
