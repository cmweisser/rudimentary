import type { z } from "zod";
import type { AgentStart, StateContext } from "./define.ts";
import type { Duration } from "./duration.ts";

export type TurnSpec<T> = AgentStart & {
  /** The signal that ends the turn. Default "turn". */
  signal?: string;
  /** What the agent must send with it; data that does not match is refused. */
  schema: z.ZodType<T>;
  /**
   * After the signal, how long the session may stay open before it is
   * stopped. Default: 10m for batch, unlimited for interactive (the human
   * closes the pane).
   */
  settle?: Duration;
};

/** `value` is null when the session ended without sending the signal. */
export type TurnResult<T> = { session: string; value: T; exitCode: number | null } | { session: string; value: null; exitCode: number | null };

export async function agentTurn<S extends string, I, D, T>(ctx: StateContext<S, I, D>, spec: TurnSpec<T>): Promise<TurnResult<T>> {
  const { signal = "turn", schema, settle, ...start } = spec;
  const sent = ctx.wait.signal(signal, { schema });
  const session = await ctx.agent.start(start);
  const ended = ctx.wait.session(session);
  const first = await Promise.race([sent.then((s) => ({ signal: s })), ended.then((e) => ({ ended: e }))]);
  if ("ended" in first) {
    const exitCode = first.ended.timedOut ? null : first.ended.value.exitCode;
    return { session, value: null, exitCode };
  }
  if (first.signal.timedOut) return { session, value: null, exitCode: null };
  const limit = settle ?? (start.mode === "batch" ? "10m" : undefined);
  const closed = await ctx.wait.session(session, limit === undefined ? {} : { timeout: limit });
  if (closed.timedOut) await ctx.agent.stop(session);
  return { session, value: first.signal.value, exitCode: closed.timedOut ? null : closed.value.exitCode };
}
