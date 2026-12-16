import type { z } from "zod";
import type { AgentSpec } from "../../../ports/runner.ts";
import type { AgentStart, AnyWorkflow, ApprovalResponse, Artifact, ArtifactRef, Artifacts, ReviewResponse, RoutineResult, SessionInfo, Sessions, SessionResult, StartRequest, StateContext, Transition, WaitResult, Waits } from "../../define.ts";
import { parseDuration, type Duration } from "../../duration.ts";
import { field, isRecord, toJson, type Json } from "../../json.ts";
import type { DocumentRecord, EventRecord, RoutineRecord, SessionRecord } from "../../model.ts";
import { promptParts, promptText } from "../../prompt.ts";
import { compareOp, NonDeterministicReplay, opRecordKey, readOp, readVersion, VERSION_KEY, versionOf, type Operation } from "../../replay.ts";
import { Cancelled, changed, jsonSchemaOf, newId, parseWith, poolNames, type EngineDeps } from "../kit.ts";
import { isModelUnavailable, startInvokedKey, type SessionManager } from "../sessions.ts";
import type { ParkOptions, WaitRegistry } from "../waits.ts";

export interface RoutineCommands {
  start(workflow: string, req: StartRequest, by: string, opts?: { parentId?: string; space?: string | null }): { routine: RoutineRecord; created: boolean };
  cancel(id: string, by: string, reason?: string): Promise<void>;
}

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
  private readonly deps: CtxDeps;
  private readonly d: EngineDeps;
  private readonly def: AnyWorkflow;
  private readonly recordOps: boolean;
  private phaseName = "init";
  private counter = 0;
  private tailUnbound = false;
  private divergence: NonDeterministicReplay | undefined;

  get replayError(): NonDeterministicReplay | undefined {
    return this.divergence;
  }

  constructor(deps: CtxDeps, record: RoutineRecord, def: AnyWorkflow, signal: AbortSignal, { recordOps = true } = {}) {
    this.deps = deps;
    const { d } = deps;
    this.d = d;
    this.record = record;
    this.def = def;
    this.signal = signal;
    this.recordOps = recordOps;
    if (!d.store.journal.get(record.id, record.visit, VERSION_KEY)) {
      d.store.journal.put({ routineId: record.id, visit: record.visit, key: VERSION_KEY, result: versionOf(def), at: d.clock.now() });
    }
    this.routine = { id: record.id, workflow: record.workflow, key: record.key, state: record.state, visit: record.visit, space: record.space };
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
    this.wait = this.makeWaits();
    this.agent = {
      start: (spec) => this.startAgent(spec),
      run: async (spec) => {
        const id = await this.startAgent(spec);
        const res = await this.wait.session(id);
        if (res.timedOut) throw new Error("unreachable: session wait without timeout timed out");
        return res.value;
      },
      elapsed: (sessionId) => this.step(`elapsed:${sessionId}`, () => {
        const s = this.d.store.sessions.get(sessionId);
        if (!s || s.routineId !== record.id || s.status !== "ended") throw new Error(`session ${sessionId} has not confirmed exit`);
        return Math.max(0, s.updatedAt - s.startedAt);
      }),
      stop: async (sessionId) => {
        await this.step(`stop:${sessionId}`, async () => {
          const s = this.d.store.sessions.get(sessionId);
          if (!s || s.routineId !== record.id) throw new Error(`unknown session: ${sessionId}`);
          if (s.status === "ended") return null;
          const runner = this.d.registry.runners.get(s.runner);
          if (!runner?.stop) throw new Error(`runner ${s.runner} cannot stop sessions`);
          await runner.stop(s.ref);
          return null;
        });
      },
    };
    const ref = (d: DocumentRecord): ArtifactRef => ({ name: d.name, version: d.version, sha256: d.sha256, state: d.state, visit: d.visit, meta: d.meta, createdAt: d.createdAt });
    const put = (name: string, body: string, meta: Record<string, Json> | undefined) =>
      ref(this.d.store.documents.put(record.id, name, body, this.d.clock.now(), { dedupe: false, state: record.state, visit: record.visit, meta: meta ?? {} }));
    this.artifacts = {
      put: (name, body, meta) =>
        this.typedStep(`artifact:${name}`, () => {
          const a = put(name, body, meta);
          changed(this.d, record.id);
          return a;
        }),
      putFile: (name, path, meta) =>
        this.typedStep(`artifact:${name}`, async () => {
          if (!(await this.d.fs.exists(path))) throw new Error(`artifact ${name}: no file at ${path}`);
          const a = put(name, await this.d.fs.readText(path), { ...meta, file: path });
          changed(this.d, record.id);
          return a;
        }),
      get: (name, version) =>
        this.typedStep(`artifact get:${name}:${version === undefined ? "latest" : String(version)}`, (): Artifact | null => {
          const doc = this.d.store.documents.get(record.id, name, version);
          return doc ? { ...ref(doc), body: doc.body } : null;
        }),
      list: (filter) => this.typedStep(`artifact list:${filter?.prefix ?? ""}`, () => this.d.store.documents.list(record.id, filter ?? {}).map(ref)),
    };
    const info = (s: SessionRecord): SessionInfo => ({
      id: s.id,
      description: s.description,
      mode: s.mode,
      status: s.status,
      exitCode: s.exitCode,
      visit: s.visit,
      profile: s.profile,
      model: s.model,
      modelRequested: s.modelRequested,
      resumes: s.resumes,
      forkOf: s.forkOf,
      takeover: s.takeover,
      cwd: s.cwd,
      tags: s.tags,
      startedAt: s.startedAt,
      usage: s.usage,
    });
    const own = (id: string) => {
      const s = this.d.store.sessions.get(id);
      return s?.routineId === record.id ? s : undefined;
    };
    this.sessions = {
      list: (f = {}) =>
        this.typedStep("sessions", () =>
          this.d.store.sessions
            .list({ routineId: record.id })
            .filter((s) => (f.visit === undefined || s.visit === f.visit) && (f.status === undefined || s.status === f.status))
            .filter((s) => Object.entries(f.tags ?? {}).every(([k, v]) => s.tags[k] === v))
            .sort((a, b) => a.startedAt - b.startedAt)
            .map(info),
        ),
      get: (id) => this.typedStep(`session:${id}`, () => {
        const s = own(id);
        return s ? info(s) : null;
      }),
      transcript: (id) =>
        this.typedStep(`transcript:${id}`, async () => {
          if (!own(id)) throw new Error(`session ${id} is not one of this routine's`);
          return (await this.deps.sessions.transcript(id)).text;
        }),
    };
    this.routines = {
      cancel: (id, reason = "cancelled by parent") => this.step(`cancel child:${id}`, async () => {
        if (this.d.store.routines.get(id)?.parentId !== record.id || this.d.store.kv.get(`owned:${id}`) !== true) throw new Error(`routine ${id} is not an owned child`);
        await this.deps.commands.cancel(id, `routine:${record.id}`, reason);
      }),
      start: (workflow, req) =>
        this.step(`start:${workflow}:${req.key ?? ""}`, () => {
          if (req.space !== undefined && req.space !== record.space) throw new Error(`a routine in ${record.space ?? "global"} cannot start one in ${req.space}`);
          const id = this.deps.commands.start(workflow, req, `routine:${record.id}`, { parentId: record.id, space: record.space }).routine.id;
          if (req.owned) this.d.store.kv.set(`owned:${id}`, true);
          if (req.owned === true) this.d.store.kv.set(`owned-visit:${id}`, record.visit);
          return id;
        }),
    };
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

  private nextKey(op: Operation["op"], name: string): string {
    return this.nextOp(op, name).key;
  }

  private nextOp(op: Operation["op"], name: string): { key: string; recorded: boolean } {
    this.throwIfReplayDiverged();
    const n = this.counter++;
    const key = `${this.phaseName}/${n}:${op}:${name}`;
    if (!this.recordOps) return { key, recorded: false };
    const expected = this.recordedOp(n);
    if (!expected) this.putJournal(opRecordKey(this.phaseName, n), { op, name });
    else if (!compareOp(expected, op, name)) this.diverged(n, expected, { op, name });
    return { key, recorded: expected !== undefined };
  }

  checkPhaseEnd(): void {
    this.throwIfReplayDiverged();
    if (!this.recordOps || this.tailUnbound) return;
    const expected = this.recordedOp(this.counter);
    if (expected) this.diverged(this.counter, expected);
  }

  /** A replay that re-executes an unfinished step can legitimately take another branch. */
  private unbindTail(): void {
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

  /**
   * Say where the state is, for the dashboard. Not journaled: a replay says
   * it again, which leaves it as it was. Ignored once the visit is over.
   */
  progress(value: Json): Promise<void> {
    this.throwIfAborted();
    const now = this.d.store.routines.get(this.record.id);
    if (now?.visit !== this.record.visit || now.status !== "active") return Promise.resolve();
    this.d.store.routines.update(this.record.id, { progress: value, updatedAt: this.d.clock.now() });
    changed(this.d, this.record.id);
    return Promise.resolve();
  }

  /** `step` for a result that is JSON in fact but not by its type (records with known fields). */
  typedStep<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    return this.step(name, async () => toJson(await fn())) as Promise<unknown> as Promise<T>;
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

  async publish(topic: string, payload: Json): Promise<void> {
    if (this.def.emits && !this.def.emits.includes(topic)) throw new Error(`workflow ${this.def.name} publishes ${topic}, which is not in its emits`);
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

  exec(command: string, args: string[], options?: { cwd?: string; input?: string }) {
    return this.d.exec.run(command, args, options);
  }

  readFile(path: string): Promise<string> {
    return this.d.fs.readText(path);
  }

  writeFile(path: string, text: string): Promise<void> {
    return this.d.fs.writeText(path, text);
  }

  signalCommand(name: string): string {
    return this.d.signalCommand(this.record.id, name);
  }

  get workDir(): string {
    return this.d.workDir(this.record.id);
  }

  go(to: string, reason?: string): Transition<string> {
    return reason === undefined ? { to } : { to, reason };
  }

  waitForever(): Promise<never> {
    return this.deps.waits.park(this, this.nextKey("wait", "manual"), "manual", null, {}) as Promise<never>;
  }

  private async startAgent(spec: AgentStart): Promise<string> {
    if (spec.resume !== undefined && spec.fork !== undefined) throw new Error(`${spec.description}: resume or fork, not both`);
    const source = spec.resume ?? spec.fork;
    // A fork reads the conversation, so it waits for its writers too; forks themselves are not writers of it.
    if (source !== undefined) await this.conversationFree(source, spec.description);
    // A fixed key (not nested counter-based steps) keeps replay stable when admission parks.
    const { key, recorded } = this.nextOp("step", `agent:${spec.description}`);
    const done = this.d.store.journal.get(this.record.id, this.record.visit, key);
    if (done) return done.result as string;
    if (recorded) this.unbindTail();
    const idKey = `${key}/id`;
    const reservation = this.d.store.journal.get(this.record.id, this.record.visit, idKey);
    const id = typeof reservation?.result === "string" ? reservation.result : newId();
    if (!reservation) this.d.store.journal.put({ routineId: this.record.id, visit: this.record.visit, key: idKey, result: id, at: this.d.clock.now() });
    const state = this.def.states[this.record.state];
    const view = { input: this.input, data: this.data };
    const sessionNames = poolNames(state?.sessionUses, view);
    const wanted = [...new Set([...spec.uses ?? [], ...sessionNames].flatMap((n) => this.d.registry.slots(this.record.space, n)))];
    // Upgrade old loop-wide agent leases between turns, never under a live writer.
    if (this.d.store.sessions.list({ routineId: this.record.id, open: true }).length === 0) {
      for (const name of sessionNames) for (const pool of this.d.registry.slots(this.record.space, name)) {
        this.d.store.leases.release(this.record.id, this.d.clock.now(), { scope: "visit", pool });
      }
    }
    const held = this.d.store.leases.held({ routineId: this.record.id });
    if (wanted.some((pool) => held.some((l) => l.pool === pool && l.scope !== "session"))) throw new Error("session pools must not also be held by the state or routine");
    try {
      // A replayed grant is only good while its leases are: a reservation
      // released in the meantime (an unknown start outcome, say) queues again.
      for (let n = 0; ; n++) {
        const have = this.d.store.leases.held({ routineId: this.record.id }).filter((l) => l.sessionId === id).map((l) => l.pool);
        const missing = wanted.filter((pool) => !have.includes(pool));
        if (missing.length === 0) break;
        const slotKey = n === 0 ? `${key}/slot` : `${key}/slot/${String(n)}`;
        const existing = this.d.store.waits.byKey(this.record.id, this.record.visit, slotKey);
        if (existing && existing.status !== "pending") continue;
        await this.deps.waits.park(this, slotKey, "slot", toJson({
          pools: missing.map((pool) => ({ pool, scope: "session", sessionId: id })),
          ...(spec.queueWarningAfter === undefined ? {} : { warningAfterMs: parseDuration(spec.queueWarningAfter) }),
        }), {});
        this.throwIfReplayDiverged();
      }
      this.throwIfAborted();
    } catch (e) {
      // Admission was abandoned before the runner was invoked.
      this.d.store.leases.release(this.record.id, this.d.clock.now(), { sessionId: id });
      throw e;
    }
    let invoked = false;
    try {
      // Admission metadata is engine-only, never sent to a runner.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { runner: runnerName, resume, fork, tags, uses: _uses, queueWarningAfter: _warning, ...rest } = spec;
      let runner = this.d.registry.runner(runnerName);
      let prev: SessionRecord | undefined;
      if (source !== undefined) {
        prev = this.d.store.sessions.get(source);
        if (!prev) throw new Error(`cannot ${resume === undefined ? "fork" : "resume"} unknown session ${source}`);
        if (runnerName !== undefined && runnerName !== prev.runner) throw new Error(`session ${source} ran on ${prev.runner}, not ${runnerName}`);
        runner = this.d.registry.runner(prev.runner);
      }
      const { prompt: given, ...place } = rest;
      const text = given === undefined ? undefined : promptText(given);
      const base: AgentSpec = { ...place, ...(text === undefined ? {} : { prompt: text }) };
      if (wanted.length > 0) this.d.store.kv.set(startInvokedKey(id), this.d.clock.now());
      invoked = true;
      const ref = await runner.start(prev === undefined ? base : resume !== undefined ? { ...base, resume: prev.ref } : { ...base, fork: prev.ref });
      const now = this.d.clock.now();
      const asked = spec.model === undefined ? null : typeof spec.model === "string" ? spec.model : spec.model.id;
      const s: SessionRecord = {
        id,
        routineId: this.record.id,
        visit: this.record.visit,
        runner: runner.name,
        ref,
        description: spec.description,
        mode: spec.mode,
        status: "starting",
        exitCode: null,
        attention: null,
        attentionAt: null,
        attachHint: null,
        startedAt: now,
        updatedAt: now,
        resumes: resume ?? null,
        takeover: false,
        forkOf: fork ?? null,
        profile: prev?.profile || spec.profile,
        model: asked === null ? (prev?.model ?? null) : null,
        modelRequested: asked ?? prev?.modelRequested ?? null,
        cwd: prev?.cwd ?? null,
        tags: tags ?? {},
        usage: null,
      };
      this.d.store.sessions.insert(s);
      if (given !== undefined) this.d.store.sessions.setPrompt(s.id, promptParts(given));
      this.d.changes.emit({ kind: "session", id: s.id });
      this.throwIfAborted();
      this.d.store.journal.put({ routineId: this.record.id, visit: this.record.visit, key, result: s.id, at: now });
      return s.id;
    } catch (e) {
      // No writer exists if the runner was never asked, or refused before spawning
      // (model unavailable). Any other runner failure is an unknown outcome:
      // reconcileReservation holds the capacity for a grace period, then frees it.
      const spawned = this.d.store.sessions.get(id);
      if (spawned && this.signal.aborted) await this.d.registry.runners.get(spawned.runner)?.stop?.(spawned.ref);
      if (!spawned && (!invoked || isModelUnavailable(e))) {
        this.d.store.leases.release(this.record.id, this.d.clock.now(), { sessionId: id });
        this.d.store.kv.set(startInvokedKey(id), null);
      }
      this.deps.admission.admit();
      throw e;
    }
  }

  /**
   * One writer per conversation: before resuming `sessionId`, wait for every
   * session still running in its conversation to end (a take-over you still
   * have open, say). What is running is journaled, so a replay waits on the
   * same sessions.
   */
  private async conversationFree(sessionId: string, description: string): Promise<void> {
    for (;;) {
      const busy = await this.step(`conversation free: ${description}`, () => {
        const running = this.deps.sessions.runningInConversation(sessionId);
        if (running.length > 0) {
          this.d.store.history.append({
            routineId: this.record.id,
            at: this.d.clock.now(),
            kind: "log",
            from: null,
            to: null,
            message: `${description} waits for ${running.map((s) => s.description).join(", ")} to end: one writer per conversation`,
            by: this.record.state,
          });
          changed(this.d, this.record.id);
        }
        return running.map((s) => s.id);
      });
      if (busy.length === 0) return;
      for (const id of busy) await this.wait.session(id);
    }
  }

  private makeWaits(): Waits {
    const timeoutAt = (t: Duration | undefined) => (t === undefined ? null : this.d.clock.now() + parseDuration(t));
    const timed = <T>(raw: Json) => raw as unknown as WaitResult<T>;
    const park = (kind: string, name: string, spec: Json, opts: ParkOptions) => {
      this.throwIfAborted();
      return this.deps.waits.park(this, this.nextKey("wait", name), kind, spec, opts);
    };
    return {
      event: async <P>(topic: string, options: { where?: Json; timeout?: Duration; after?: number } = {}) => {
        if (!this.d.registry.topics.has(topic)) throw new Error(`unknown topic: ${topic}`);
        const spec = { topic, where: options.where ?? null };
        const since = options.after === undefined ? {} : { sinceSeq: options.after };
        return timed<EventRecord & { payload: P }>(await park("event", topic, spec, { topic, dueAt: timeoutAt(options.timeout), ...since }));
      },
      signal: async <T>(name: string, options: { timeout?: Duration; schema?: z.ZodType<T> } = {}): Promise<WaitResult<T>> => {
        const schema = options.schema;
        const spec = toJson({
          topic: "routine.signal",
          where: { routineId: this.record.id, name },
          ...(schema ? { validated: true, schema: jsonSchemaOf(schema) } : {}),
        });
        const raw = timed<EventRecord>(
          await park("event", `signal:${name}`, spec, {
            topic: "routine.signal",
            dueAt: timeoutAt(options.timeout),
            ...(schema ? { validator: schema } : {}),
          }),
        );
        if (raw.timedOut) return raw;
        const payload = raw.value.payload;
        const data = isRecord(payload) ? (payload["data"] ?? null) : null;
        return { timedOut: false, value: schema ? schema.parse(data) : (data as T) };
      },
      sleep: async (duration) => {
        await park("timer", "sleep", null, { dueAt: this.d.clock.now() + parseDuration(duration) });
      },
      until: async (at) => {
        await park("timer", "until", null, { dueAt: typeof at === "number" ? at : at.getTime() });
      },
      file: async (path, options = {}) => timed<string>(await park("file", path, { path }, { dueAt: timeoutAt(options.timeout) })),
      process: async (pid, options = {}) => timed<null>(await park("process", String(pid), { pid }, { dueAt: timeoutAt(options.timeout) })),
      session: async (sessionId, options = {}) =>
        timed<SessionResult>(await park("session", sessionId, { sessionId }, { dueAt: timeoutAt(options.timeout) })),
      approval: async (req) => {
        const options = req.options ?? ["approve", "rework"];
        const attention = { title: req.title, body: req.body ?? "", options };
        return (await park("approval", req.title, toJson(attention), {
          attention: { kind: "approval", ...attention, spec: null },
        })) as unknown as ApprovalResponse;
      },
      input: async <T>(req: { title: string; body?: string; schema: z.ZodType<T>; initial?: Json }): Promise<T> => {
        const spec = toJson({ schema: jsonSchemaOf(req.schema), initial: req.initial ?? null });
        const raw = await park("input", req.title, spec, {
          attention: { kind: "input", title: req.title, body: req.body ?? "", options: [], spec },
          validator: req.schema,
        });
        return req.schema.parse(raw);
      },
      review: async (req) => {
        const options = req.options ?? ["approve", "rework"];
        const { version } = await this.step(`document:${req.document}`, () => {
          const doc = this.d.store.documents.put(this.record.id, req.document, req.body, this.d.clock.now(), { state: this.record.state, visit: this.record.visit, meta: { ...req.meta, review: true } });
          return { version: doc.version };
        });
        const previous = this.d.store.attention
          .list({ routineId: this.record.id })
          .find((a) => a.kind === "review" && a.status === "resolved" && field(a.spec, "document") === req.document);
        const spec = toJson({
          document: req.document,
          version,
          format: req.format ?? "markdown",
          description: req.description ?? "",
          previous: previous ? { version: isRecord(previous.spec) ? previous.spec["version"] : null, review: previous.response, replies: req.replies ?? [] } : null,
        });
        const raw = await park("review", req.document, spec, {
          attention: { kind: "review", title: req.title, body: req.body, options, spec },
        });
        return raw as unknown as ReviewResponse;
      },
      routine: (async (routineId: string, options?: { timeout?: Duration; failures?: boolean }) => {
        const res = timed<RoutineResult>(await park("routine", routineId, { routineId, failures: options?.failures ?? false }, { dueAt: timeoutAt(options?.timeout) }));
        if (options?.timeout !== undefined) return res;
        if (res.timedOut) throw new Error("unreachable: routine wait without timeout timed out");
        return res.value;
      }) as Waits["routine"],
      custom: async (kind, spec, options = {}) => {
        if (!this.d.registry.providers.has(kind)) throw new Error(`no wait provider for kind ${kind}`);
        return timed<Json>(await park(kind, kind, spec, { dueAt: timeoutAt(options.timeout) }));
      },
    };
  }
}
