// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { emitNames, refName, type AnyWorkflow, type Artifacts, type Sessions, type StateContext, type TopicDef, type Transition, type Waits } from "../../define.ts";
import { isRecord, toJson, type Json } from "../../json.ts";
import type { RoutineRecord } from "../../model.ts";
import { CONTRACT_WARN } from "../../contract.ts";
import { VERSION_KEY, versionOf, type NonDeterministicReplay } from "../../replay.ts";
import { changed, parseWith, prefix, type EngineDeps } from "../kit.ts";
import type { SessionManager } from "../sessions.ts";
import type { WaitRegistry } from "../waits.ts";
import { VisitJournal } from "./journal.ts";
import type { VisitEnv } from "./env.ts";
import { makeWaits } from "./waits.ts";
import { makeAgent } from "./agent.ts";
import { makeArtifacts } from "./artifacts.ts";
import { makeSessions } from "./sessions.ts";
import { makeRoutines, type RoutineCommands } from "./routines.ts";

export interface CtxDeps {
  d: EngineDeps;
  waits: WaitRegistry;
  sessions: SessionManager;
  commands: RoutineCommands;
  admission: { admit(): void };
}

/** The `ctx` a state's hooks receive. One per drive of a visit. */
export class Ctx implements StateContext<string, unknown, unknown> {
  readonly routine: StateContext<string, unknown, unknown>["routine"];
  readonly space: StateContext<string, unknown, unknown>["space"];
  readonly input: unknown;
  data: unknown;
  readonly wait: Waits;
  readonly agent: StateContext<string, unknown, unknown>["agent"];
  readonly routines: StateContext<string, unknown, unknown>["routines"];
  readonly artifacts: Artifacts;
  readonly sessions: Sessions;
  readonly record: RoutineRecord;
  readonly signal: AbortSignal;
  private readonly waits: WaitRegistry;
  private readonly d: EngineDeps;
  private readonly def: AnyWorkflow;
  private readonly journal: VisitJournal;

  constructor(deps: CtxDeps, record: RoutineRecord, def: AnyWorkflow, signal: AbortSignal, { recordOps = true } = {}) {
    this.waits = deps.waits;
    const { d } = deps;
    this.d = d;
    this.record = record;
    this.def = def;
    this.signal = signal;
    this.journal = new VisitJournal(d, record, def, signal, recordOps);
    if (!d.store.journal.get(record.id, record.visit, VERSION_KEY)) {
      d.store.journal.put({ routineId: record.id, visit: record.visit, key: VERSION_KEY, result: versionOf(def), at: d.clock.now() });
    }
    this.routine = { id: record.id, parentId: record.parentId, workflow: record.workflow, key: record.key, state: record.state, visit: record.visit, space: record.space };
    this.space = {
      name: record.space,
      settings: record.space === null ? undefined : d.registry.spaces.get(record.space)?.settings,
      waitingOnYou: () => d.store.attention.list({ status: "open" }).filter((a) => (a.routineId === null ? null : (d.store.routines.get(a.routineId)?.space ?? null)) === record.space).length,
    };
    this.input = record.input;
    // Replays must see data as it was when the visit began, not as it is now.
    const snap = d.store.journal.get(record.id, record.visit, "__data");
    if (snap) {
      this.data = snap.result;
    } else {
      this.data = record.data;
      d.store.journal.put({ routineId: record.id, visit: record.visit, key: "__data", result: record.data, at: d.clock.now() });
    }
    const currentData = () => this.data;
    const env: VisitEnv = { d, record, def, signal, input: this.input, journal: this.journal, get data() { return currentData(); } };
    this.wait = makeWaits(env, deps.waits);
    this.agent = makeAgent(env, deps.waits, deps.sessions, deps.admission, this.wait);
    this.artifacts = makeArtifacts(env);
    this.sessions = makeSessions(env, deps.sessions);
    this.routines = makeRoutines(env, deps.commands);
  }

  get replayError(): NonDeterministicReplay | undefined {
    return this.journal.replayError;
  }

  enterPhase(name: string): void {
    this.journal.enterPhase(name);
  }

  phase(name: string, fn: () => unknown): Promise<Json> {
    return this.journal.phase(name, fn);
  }

  checkPhaseEnd(): void {
    this.journal.checkPhaseEnd();
  }

  throwIfReplayDiverged(): void {
    this.journal.throwIfReplayDiverged();
  }

  throwIfAborted(): void {
    this.journal.throwIfAborted();
  }

  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- steps may return nothing
  step<T extends Json | void>(name: string, fn: () => Promise<T> | T): Promise<T> {
    return this.journal.step(name, fn);
  }

  now(): Promise<number> {
    return this.step("now", () => this.d.clock.now());
  }

  async document(name: string, version?: number): Promise<{ version: number; body: string } | null> {
    return this.step(`document:${name}:${version === undefined ? "latest" : String(version)}`, () => {
      const doc = this.d.store.documents.get(this.record.id, name, version);
      return doc ? { version: doc.version, body: doc.body } : null;
    });
  }

  /**
   * Say where the state is, for the dashboard. Not journaled: a replay says
   * it again, which leaves it as it was. Ignored once the visit is over.
   */
  progress(value: Json): Promise<void> {
    this.journal.throwIfAborted();
    const now = this.d.store.routines.get(this.record.id);
    if (now?.visit !== this.record.visit || now.status !== "active") return Promise.resolve();
    this.d.store.routines.update(this.record.id, { progress: value, updatedAt: this.d.clock.now() });
    changed(this.d, this.record.id);
    return Promise.resolve();
  }

  async patch(update: object): Promise<void> {
    const next = await this.step("patch", () => {
      const current = this.d.store.routines.get(this.record.id)?.data;
      const merged = { ...(isRecord(current) ? current : {}), ...update };
      const value = this.def.data ? parseWith(this.def.data, merged, "data") : merged;
      const json = toJson(value);
      this.d.store.routines.update(this.record.id, { data: json, updatedAt: this.d.clock.now() });
      changed(this.d, this.record.id);
      return json;
    });
    this.data = next;
  }

  async publish(ref: string | TopicDef, payload: unknown): Promise<void> {
    const topic = refName(ref);
    if (this.def.emits && !emitNames(this.def).includes(topic)) throw new Error(`workflow ${this.def.name} publishes ${topic}, which is not in its emits`);
    await this.step(`publish:${topic}`, () => {
      this.d.bus.publish(topic, payload, `routine:${this.record.id}`, { space: this.record.space });
      return null;
    });
  }

  async notify(message: string): Promise<void> {
    await this.step("notify", async () => {
      await this.d.notifier.notify(message);
      return null;
    });
  }

  /**
   * A contract violation in "warn" mode: recorded once per visit as an error
   * in the routine's history, logged and notified, and the state goes on.
   * Not journaled as a call, so replays stay compatible: the marker key
   * starts with "__", like the version.
   */
  [CONTRACT_WARN](message: string): boolean {
    if (this.d.contracts !== "warn") return false;
    const key = `__contract:${message}`;
    const { store, clock } = this.d;
    if (store.journal.get(this.record.id, this.record.visit, key)) return true;
    store.journal.put({ routineId: this.record.id, visit: this.record.visit, key, result: true, at: clock.now() });
    store.history.append({ routineId: this.record.id, at: clock.now(), kind: "error", from: null, to: null, message: `${message} (warn mode: the state went on)`, by: this.record.state });
    this.d.logger.warn("contract violation", { routineId: this.record.id, state: this.record.state, message });
    void this.d.notifier.notify(`${prefix(this.record)}${this.record.title}: contract violation in ${this.record.state}: ${message.slice(0, 120)}`);
    changed(this.d, this.record.id);
    return true;
  }

  async log(message: string): Promise<void> {
    await this.step("log", () => {
      this.d.store.history.append({
        routineId: this.record.id,
        at: this.d.clock.now(),
        kind: "log",
        from: null,
        to: null,
        message,
        by: this.record.state,
      });
      changed(this.d, this.record.id);
      return null;
    });
  }

  exec(command: string, args: string[], options?: { cwd?: string; input?: string; timeoutMs?: number }) {
    return this.d.exec.run(command, args, options);
  }

  readFile(path: string): Promise<string> {
    return this.d.fs.readText(path);
  }

  writeFile(path: string, text: string): Promise<void> {
    return this.d.fs.writeText(path, text);
  }

  signalCommand(signal: string | { name: string }): string {
    return this.d.signalCommand(this.record.id, refName(signal));
  }

  inspectCommand(): string {
    return this.d.inspectCommand ?? "rudimentary inspect";
  }

  cliCommand(): string {
    return this.d.cliCommand ?? "rudimentary";
  }

  get workDir(): string {
    return this.d.workDir(this.record.id);
  }

  go(to: string, reason?: string): Transition<string> {
    return reason === undefined ? { to } : { to, reason };
  }

  waitForever(): Promise<never> {
    return this.waits.park(this, this.journal.nextKey("wait", "manual"), "manual", null, {}) as Promise<never>;
  }
}
