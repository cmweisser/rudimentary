import type { Conversation } from "../../ports/runner.ts";
import type { SessionRecord } from "../model.ts";
import { NotFound } from "../registry.ts";
import { errorText, type EngineDeps } from "./kit.ts";
import { runningInConversation, writersStopped } from "./writers.ts";

/** How long a session reservation is held after a runner start failed with an unknown outcome. Longer than any runner start may take. */
export const START_UNKNOWN_GRACE_MS = 5 * 60_000;

/** Set just before a runner is asked to start the session: from then on, a writer may exist. */
export function startInvokedKey(sessionId: string): string {
  return `start-invoked:${sessionId}`;
}

export class SessionManager {
  private readonly d: EngineDeps;

  constructor(d: EngineDeps) {
    this.d = d;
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
