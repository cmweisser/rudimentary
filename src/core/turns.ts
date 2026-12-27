import type { z } from "zod";
import type { AgentStart, SignalDef, StateView } from "./define.ts";
import { parseDuration, type Duration } from "./duration.ts";
import { turnSignal } from "./turn-result.ts";

/**
 * A session that exits non-zero without its signal crashed (the harness
 * failed to start, a usage limit, a network error), as opposed to an agent
 * that finished its turn and forgot the signal. Such a turn is run again
 * after `backoff`, doubling each time, at most `max` times.
 */
export type CrashRetry = { max: number; backoff: Duration };
export const DEFAULT_CRASH_RETRY: CrashRetry = { max: 5, backoff: "5m" };

/** Shared by all turns of one loop. Replay reconstructs usage from journaled session runtimes. */
export interface ExecutionBudget { limitMs: number; usedMs: number }

export type TurnSpec<T> = AgentStart & (
  | { signal: SignalDef<T>; schema?: never }
  | { signal?: string; schema: z.ZodType<T> }
) & {
  /**
   * After the signal, how long the session may stay open before it is
   * stopped. Default: 10m for batch, unlimited for interactive (the human
   * closes the pane).
   */
  settle?: Duration;
  /** Run the turn again when its session crashes; `false` turns it off. Default 5 times, from 5m, doubling. */
  crashRetry?: CrashRetry | false;
  /**
   * How long one attempt may run before its session is stopped; the result
   * then has `timedOut: true` (and is not retried). Default: no limit.
   */
  timeout?: Duration;
  /** Cumulative session time; excludes admission waits and crash backoff. */
  budget?: ExecutionBudget;
  /** How long to wait for confirmed exit after stopping. Default 30s. */
  cleanupTimeout?: Duration;
};

/**
 * `value` is null when the session ended without sending the signal, or ran out of `timeout` (`timedOut`).
 * A signalled value is kept even if the session then had to be stopped (`stoppedAfterSignal`).
 */
export type TurnResult<T> =
  | { session: string; value: T; exitCode: number | null; stoppedAfterSignal?: true }
  | { session: string; value: null; exitCode: number | null; timedOut?: true };

export async function agentTurn<S extends string, I, D, T>(ctx: StateView<S, I, D>, spec: TurnSpec<T>): Promise<TurnResult<T>> {
  const { settle, crashRetry = DEFAULT_CRASH_RETRY, timeout, budget, cleanupTimeout = "30s" } = spec;
  const start = startOf(spec);
  const charged = new Set<string>();
  const charge = async (id: string) => {
    if (budget && !charged.has(id)) {
      budget.usedMs += await ctx.agent.elapsed(id);
      charged.add(id);
    }
  };
  const stop = async (id: string) => {
    await ctx.progress({ phase: "stopping", session: id });
    try {
      await ctx.agent.stop(id);
      if ((await ctx.wait.session(id, { timeout: cleanupTimeout })).timedOut) throw new Error("exit not confirmed");
    } catch (e) {
      await ctx.notify(`Cleanup blocked: session ${id} has not confirmed exit; its pool capacity remains reserved`);
      throw new Error(`cleanup blocked for session ${id}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  };
  const report = turnSignal(ctx.wait, signalOf(spec));
  const sent = report.result;
  sent.catch(() => undefined); // awaited below; a crashed attempt leaves it pending for the next one
  let session: string;
  let attemptLimit: number | undefined;
  let startedAt = 0;
  let fromBackoff = false;
  let first: { signal: Awaited<typeof sent> } | { ended: Awaited<ReturnType<typeof ctx.wait.session>> };
  for (let attempt = 0; ; attempt++) {
    const remaining = budget ? budget.limitMs - budget.usedMs : Infinity;
    if (remaining <= 0) return { session: "", value: null, exitCode: null, timedOut: true };
    attemptLimit = Math.min(timeout === undefined ? Infinity : parseDuration(timeout), remaining);
    if (!Number.isFinite(attemptLimit)) attemptLimit = undefined;
    session = await ctx.agent.start(start);
    if (attemptLimit !== undefined) startedAt = (await ctx.sessions.get(session))?.startedAt ?? await ctx.now();
    const ended = ctx.wait.session(session, attemptLimit === undefined ? {} : { timeout: attemptLimit });
    ended.catch(() => undefined); // a replayed signal winner need not await this wait
    const race = () => Promise.race([sent.then(() => "signal" as const), ended.then(() => "ended" as const)]);
    // Later attempts share one signal wait. Record which attempt won before
    // consuming it, otherwise a late signal can rewrite an earlier crash on replay.
    const recorded = report.recorded?.(session);
    const winner = budget ? await ctx.step(`turn race:${session}`, race) : recorded === undefined ? await race() : recorded === "signal" ? "signal" : "ended";
    first = winner === "signal" ? { signal: await sent } : { ended: await ended };
    if (!("ended" in first)) break;
    if (first.ended.timedOut) {
      report.record?.(session, "ended");
      await stop(session);
      await charge(session);
      return { session, value: null, exitCode: null, timedOut: true };
    }
    await charge(session);
    if (budget && budget.usedMs >= budget.limitMs) {
      report.record?.(session, "ended");
      return { session, value: null, exitCode: first.ended.value.exitCode, timedOut: true };
    }
    const exitCode = first.ended.value.exitCode;
    const crashed = exitCode !== null && exitCode !== 0;
    if (!crashed || crashRetry === false || attempt >= crashRetry.max) {
      report.record?.(session, "ended");
      return { session, value: null, exitCode };
    }
    if (recorded === undefined) report.record?.(session, "retrying");
    const wait = parseDuration(crashRetry.backoff) * 2 ** attempt;
    await ctx.log(`${start.description}: the session exited ${String(exitCode)} without its signal; trying again in ${String(Math.round(wait / 1000))}s (${String(attempt + 1)} of ${String(crashRetry.max)})`);
    // The signal may still come (by hand) while it waits.
    const sleeping = ctx.wait.sleep(wait);
    sleeping.catch(() => undefined); // a replayed backoff winner need not await the timer
    const retryRace = () => Promise.race([sent.then(() => true), sleeping.then(() => false)]);
    let signalled: boolean;
    if (budget) signalled = await ctx.step(`retry race:${session}`, retryRace);
    else if (recorded === "backoff") signalled = true;
    else if (recorded === "ended") {
      await sleeping;
      signalled = false;
    } else signalled = await retryRace();
    if (signalled) {
      first = { signal: await sent };
      fromBackoff = true;
      break;
    }
    report.record?.(session, "ended");
  }
  report.record?.(session, first.signal.timedOut ? "ended" : fromBackoff ? "backoff" : "signal");
  if (first.signal.timedOut) return { session, value: null, exitCode: null };
  const settleLimit = settle ?? (start.mode === "batch" ? "10m" : undefined);
  const left = attemptLimit === undefined ? Infinity : Math.max(0, startedAt + attemptLimit - await ctx.now());
  const limit = Math.min(settleLimit === undefined ? Infinity : parseDuration(settleLimit), left);
  const closed = await ctx.wait.session(session, Number.isFinite(limit) ? { timeout: limit } : {});
  // The signal is the result: a session that lingers after sending it is
  // stopped (capacity stays held until it confirms exit), but its value stands.
  if (closed.timedOut) await stop(session);
  await charge(session);
  if (closed.timedOut) return { session, value: first.signal.value, exitCode: null, stoppedAfterSignal: true };
  return { session, value: first.signal.value, exitCode: closed.value.exitCode };
}

/**
 * Several turns at once: the agents run side by side, e.g. the same question
 * to several models, or several prompts to one. Each spec needs its own
 * signal. Results come back in the order of `specs`.
 *
 * Why not `Promise.all(specs.map((s) => agentTurn(ctx, s)))`: journal keys
 * follow the order of calls, and agents finish in whatever order they like,
 * so a replay would match results to the wrong turns. Here every journaled
 * call happens in a fixed order: the signals are registered, the sessions
 * started one after the other (each start returns at once; the agents then
 * run in parallel), and the results collected in order.
 */
export async function agentTurns<S extends string, I, D, T>(ctx: StateView<S, I, D>, specs: readonly TurnSpec<T>[]): Promise<TurnResult<T>[]> {
  const signals = specs.map(signalOf<T>);
  const names = signals.map((s) => s.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup !== undefined) throw new Error(`agentTurns: two turns wait for the signal "${dup}"; give each its own`);
  const reports = signals.map((signal) => {
    const report = turnSignal(ctx.wait, signal);
    report.result.catch(() => undefined); // awaited below, in order; a cancelled visit must not count as unhandled
    return report;
  });
  const sessions: string[] = [];
  for (const s of specs) {
    sessions.push(await ctx.agent.start(startOf(s)));
  }
  const ended = sessions.map((id) => {
    const p = ctx.wait.session(id);
    p.catch(() => undefined);
    return p;
  });
  const races = sessions.map((session, i) => {
    const report = reports[i];
    const end = ended[i];
    if (!report || !end) throw new Error("unreachable: a turn without its waits");
    // Observe each race independently. This metadata is keyed by the exact
    // wait and session, so it can be written in any order without moving
    // the replay cursor or making a late signal win an already lost race.
    const decide = async () => {
      const winner = report.recorded?.(session) ?? await Promise.race([report.result.then(() => "signal" as const), end.then(() => "ended" as const)]);
      report.record?.(session, winner);
      return winner;
    };
    const winner = decide();
    winner.catch(() => undefined);
    return { session, report, end, winner };
  });
  const out: TurnResult<T>[] = [];
  for (const [i, { session, report, end, winner }] of races.entries()) {
    if (await winner !== "signal") {
      const closed = await end;
      out.push({ session, value: null, exitCode: closed.timedOut ? null : closed.value.exitCode });
      continue;
    }
    const s = specs[i];
    if (!s) throw new Error("unreachable: a turn without its spec");
    const accepted = await report.result;
    if (accepted.timedOut) throw new Error("unreachable: a recorded report without a signal");
    const limit = s.settle ?? (s.mode === "batch" ? "10m" : undefined);
    const closed = await ctx.wait.session(session, limit === undefined ? {} : { timeout: limit });
    if (closed.timedOut) await ctx.agent.stop(session);
    out.push({ session, value: accepted.value, exitCode: closed.timedOut ? null : closed.value.exitCode });
  }
  return out;
}

function signalOf<T>(spec: TurnSpec<T>): SignalDef<T> {
  return spec.schema === undefined ? spec.signal : { name: spec.signal ?? "turn", schema: spec.schema };
}

/** The agent start in a turn spec: everything but what the turn itself waits for. */
function startOf<T>({ signal: _signal, schema: _schema, settle: _settle, crashRetry: _crashRetry, timeout: _timeout, budget: _budget, cleanupTimeout: _cleanup, ...start }: TurnSpec<T>): AgentStart {
  return start;
}
