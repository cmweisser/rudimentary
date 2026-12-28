// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AnyWorkflow } from "../../define.ts";
import { toJson, type Json } from "../../json.ts";
import type { RoutineRecord } from "../../model.ts";
import { compareOp, NonDeterministicReplay, opRecordKey, readOp, readVersion, VERSION_KEY, versionOf, type Operation } from "../../replay.ts";
import { Cancelled, type EngineDeps } from "../kit.ts";

/** The operation sequence and durable results for one drive of a visit. */
export class VisitJournal {
  private readonly d: EngineDeps;
  private readonly record: RoutineRecord;
  private readonly def: AnyWorkflow;
  private readonly signal: AbortSignal;
  private readonly recordOps: boolean;
  private phaseName = "init";
  private counter = 0;
  private tailUnbound = false;
  private divergence: NonDeterministicReplay | undefined;

  constructor(d: EngineDeps, record: RoutineRecord, def: AnyWorkflow, signal: AbortSignal, recordOps: boolean) {
    this.d = d;
    this.record = record;
    this.def = def;
    this.signal = signal;
    this.recordOps = recordOps;
  }

  get replayError(): NonDeterministicReplay | undefined {
    return this.divergence;
  }

  enterPhase(name: string): void {
    this.phaseName = name;
    this.counter = 0;
    this.tailUnbound = false;
  }

  /** Run a whole hook once per visit. */
  async phase(name: string, fn: () => unknown): Promise<Json> {
    this.throwIfReplayDiverged();
    const key = `__${name}`;
    const done = this.d.store.journal.get(this.record.id, this.record.visit, key);
    if (done) return done.result;
    this.enterPhase(name);
    const out = await fn();
    this.throwIfAborted();
    this.checkPhaseEnd();
    const result = toJson(out);
    this.putJournal(key, result);
    return result;
  }

  private putJournal(key: string, result: Json): void {
    this.d.store.journal.put({ routineId: this.record.id, visit: this.record.visit, key, result, at: this.d.clock.now() });
  }

  private recordedOp(n: number): Operation | undefined {
    return readOp(this.d.store.journal.get(this.record.id, this.record.visit, opRecordKey(this.phaseName, n))?.result);
  }

  nextKey(op: Operation["op"], name: string): string {
    return this.nextOp(op, name).key;
  }

  nextOp(op: Operation["op"], name: string): { key: string; recorded: boolean } {
    this.throwIfReplayDiverged();
    if (this.recordOps) this.skipRetired(op, name);
    const n = this.counter++;
    const key = `${this.phaseName}/${n}:${op}:${name}`;
    if (!this.recordOps) return { key, recorded: false };
    const expected = this.recordedOp(n);
    if (!expected) this.putJournal(opRecordKey(this.phaseName, n), { op, name });
    else if (!compareOp(expected, op, name)) this.diverged(n, expected, { op, name });
    return { key, recorded: expected !== undefined };
  }

  /** Recorded operations the state has retired (`StateDef.retired`), where they differ from what the code does now: passed over. */
  private skipRetired(op?: Operation["op"], name?: string): void {
    const retired = this.def.states[this.record.state]?.retired;
    if (!retired?.length) return;
    for (;;) {
      const expected = this.recordedOp(this.counter);
      if (!expected || (op !== undefined && compareOp(expected, op, name ?? ""))) return;
      if (!retired.includes(`${expected.op}:${expected.name}`)) return;
      this.counter++;
    }
  }

  checkPhaseEnd(): void {
    this.throwIfReplayDiverged();
    if (!this.recordOps || this.tailUnbound) return;
    this.skipRetired();
    const expected = this.recordedOp(this.counter);
    if (expected) this.diverged(this.counter, expected);
  }

  /** A replay that re-executes an unfinished step can legitimately take another branch. */
  unbindTail(): void {
    if (this.tailUnbound) return;
    this.tailUnbound = true;
    const start = this.counter;
    if (!this.recordedOp(start)) return;
    // Persist the discarded suffix: a second restart after the step succeeds must not see it either.
    this.d.store.tx(() => {
      for (let n = start; this.recordedOp(n); n++) this.putJournal(opRecordKey(this.phaseName, n), null);
    });
  }

  private diverged(n: number, expected: Operation, actual?: Operation): never {
    const running = versionOf(this.def);
    const recorded = readVersion(this.d.store.journal.get(this.record.id, this.record.visit, VERSION_KEY)?.result) ?? running;
    this.divergence ??= new NonDeterministicReplay(`${this.phaseName}/${n}`, expected, actual, recorded, running);
    throw this.divergence;
  }

  throwIfReplayDiverged(): void {
    if (this.divergence) throw this.divergence;
  }

  throwIfAborted(): void {
    if (this.signal.aborted) throw new Cancelled();
    this.throwIfReplayDiverged();
  }

  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- steps may return nothing
  async step<T extends Json | void>(name: string, fn: () => Promise<T> | T): Promise<T> {
    this.throwIfAborted();
    const { key, recorded } = this.nextOp("step", name);
    const done = this.d.store.journal.get(this.record.id, this.record.visit, key);
    if (done) return done.result as T;
    if (recorded) this.unbindTail();
    const result = toJson(await fn());
    this.throwIfAborted();
    this.putJournal(key, result);
    return result as T;
  }

  /** `step` for a result that is JSON in fact but not by its type (records with known fields). */
  typedStep<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    return this.step(name, async () => toJson(await fn())) as Promise<unknown> as Promise<T>;
  }
}
