import type { WaitResult, Waits } from "./context.ts";
import type { SignalDef } from "./handles.ts";

/** Internal hook: only the engine needs to know the exact durable wait key. */
export const TURN_SIGNAL = Symbol("turn signal");
export const TURN_RESULT_PREFIX = "__turnResult:";

/** `retrying` leaves the result undecided; `backoff` means a signal arrived during that retry delay. */
export type TurnDecision = "signal" | "ended" | "retrying" | "backoff";

export function isTurnDecision(value: unknown): value is TurnDecision {
  return value === "signal" || value === "ended" || value === "retrying" || value === "backoff";
}

export interface TurnSignal<T> {
  result: Promise<WaitResult<T>>;
  recorded?: (session: string) => TurnDecision | undefined;
  record?: (session: string, decision: TurnDecision) => void;
}

export type TurnWaits = Waits & { [TURN_SIGNAL]?: <T>(signal: SignalDef<T>) => TurnSignal<T> };

export function turnSignal<T>(waits: TurnWaits, signal: SignalDef<T>): TurnSignal<T> {
  return waits[TURN_SIGNAL]?.(signal) ?? { result: waits.signal(signal.name, { schema: signal.schema }) };
}
