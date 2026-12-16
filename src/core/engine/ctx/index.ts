import type { AnyWorkflow, Artifact, ArtifactRef, Artifacts, SessionInfo, Sessions, StartRequest, StateContext, Transition, Waits } from "../../define.ts";
import { isRecord, toJson, type Json } from "../../json.ts";
import type { DocumentRecord, RoutineRecord, SessionRecord } from "../../model.ts";
import { VERSION_KEY, versionOf, type NonDeterministicReplay } from "../../replay.ts";
import { changed, parseWith, type EngineDeps } from "../kit.ts";
import type { SessionManager } from "../sessions.ts";
import type { WaitRegistry } from "../waits.ts";
import { VisitJournal } from "./journal.ts";
import type { VisitEnv } from "./env.ts";
import { makeWaits } from "./waits.ts";
import { makeAgent } from "./agent.ts";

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
  private readonly journal: VisitJournal;
  private readonly env: VisitEnv;

  constructor(deps: CtxDeps, record: RoutineRecord, def: AnyWorkflow, signal: AbortSignal, { recordOps = true } = {}) {
    this.deps = deps;
    const { d } = deps;
    this.d = d;
    this.record = record;
    this.def = def;
    this.signal = signal;
    this.journal = new VisitJournal(d, record, def, signal, recordOps);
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
    const currentData = () => this.data;
    this.env = { d, record, def, signal, input: this.input, journal: this.journal, get data() { return currentData(); } };
    this.wait = makeWaits(this.env, deps.waits);
    this.agent = makeAgent(this.env, deps.waits, deps.sessions, deps.admission, this.wait);
    const ref = (d: DocumentRecord): ArtifactRef => ({ name: d.name, version: d.version, sha256: d.sha256, state: d.state, visit: d.visit, meta: d.meta, createdAt: d.createdAt });
    const put = (name: string, body: string, meta: Record<string, Json> | undefined) =>
      ref(this.d.store.documents.put(record.id, name, body, this.d.clock.now(), { dedupe: false, state: record.state, visit: record.visit, meta: meta ?? {} }));
    this.artifacts = {
      put: (name, body, meta) =>
        this.journal.typedStep(`artifact:${name}`, () => {
          const a = put(name, body, meta);
          changed(this.d, record.id);
          return a;
        }),
      putFile: (name, path, meta) =>
        this.journal.typedStep(`artifact:${name}`, async () => {
          if (!(await this.d.fs.exists(path))) throw new Error(`artifact ${name}: no file at ${path}`);
          const a = put(name, await this.d.fs.readText(path), { ...meta, file: path });
          changed(this.d, record.id);
          return a;
        }),
      get: (name, version) =>
        this.journal.typedStep(`artifact get:${name}:${version === undefined ? "latest" : String(version)}`, (): Artifact | null => {
          const doc = this.d.store.documents.get(record.id, name, version);
          return doc ? { ...ref(doc), body: doc.body } : null;
        }),
      list: (filter) => this.journal.typedStep(`artifact list:${filter?.prefix ?? ""}`, () => this.d.store.documents.list(record.id, filter ?? {}).map(ref)),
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
        this.journal.typedStep("sessions", () =>
          this.d.store.sessions
            .list({ routineId: record.id })
            .filter((s) => (f.visit === undefined || s.visit === f.visit) && (f.status === undefined || s.status === f.status))
            .filter((s) => Object.entries(f.tags ?? {}).every(([k, v]) => s.tags[k] === v))
            .sort((a, b) => a.startedAt - b.startedAt)
            .map(info),
        ),
      get: (id) => this.journal.typedStep(`session:${id}`, () => {
        const s = own(id);
        return s ? info(s) : null;
      }),
      transcript: (id) =>
        this.journal.typedStep(`transcript:${id}`, async () => {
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
    return this.deps.waits.park(this, this.journal.nextKey("wait", "manual"), "manual", null, {}) as Promise<never>;
  }
}
