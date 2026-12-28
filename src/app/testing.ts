// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { silentNotifier } from "../adapters/system/index.ts";
import type { Config, StartRequest } from "../core/define.ts";
import type { SignalDef, TopicDef, WorkflowRef } from "../core/handles.ts";
import { toJson, type Json } from "../core/json.ts";
import type { AttentionItem, SessionRecord } from "../core/model.ts";
import { ModelUnavailableError, type AgentRunner, type AgentSpec, type SessionStatus, type SessionUsage } from "../ports/runner.ts";
import type { Exec, ExecResult, Logger } from "../ports/system.ts";
import { transitionWitnesses } from "./coverage.ts";
import { createRuntime, type RuntimeOptions } from "./runtime.ts";

export { exitCoverage, type TransitionWitness } from "./coverage.ts";

/**
 * Helpers for testing workflows (`rudimentary/testing`): an in-memory
 * runtime that ticks fast, a fake agent runner you end and talk to by hand,
 * and a fake `exec` that answers commands from a function.
 */

export const quietLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** A runtime with an in-memory store, a 20 ms tick, no notifications and a FakeRunner as the default runner. */
export function testRuntime(config: Config, o: Partial<RuntimeOptions> = {}) {
  const rt = createRuntime({
    config: { defaultRunner: "fake", ...config },
    dataDir: o.dataDir ?? ":memory:",
    tickMs: 20,
    sessionPollMs: 20,
    ...o,
    adapters: { notifier: silentNotifier, logger: quietLogger, runners: [new FakeRunner()], ...o.adapters },
  });
  return rt;
}

/** Poll `fn` until it returns something other than undefined/false. */
export async function until<T>(fn: () => T | undefined | false, what = "condition", ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** Drive an already configured test runtime through the same commands as the dashboard and pollers. */
export function scenario(rt: ReturnType<typeof testRuntime>, name: string, { timeoutMs = 5000 } = {}) {
  const wait = <T>(find: () => T | undefined | false, what: string) => until(find, `${name}: ${what}`, timeoutMs);
  return {
    start<I>(workflow: WorkflowRef<I>, input: NoInfer<I>, options: Omit<StartRequest, "input"> = {}) {
      return rt.engine.start(workflow.name, { ...options, input }, name).routine;
    },
    publish<P, I>(topic: TopicDef<P, I>, payload: NoInfer<I>, options: { space?: string | null } = {}) {
      return rt.bus.publish(topic.name, payload, name, options);
    },
    eventWait<P, I>(routineId: string, topic: TopicDef<P, I>) {
      return wait(() => rt.store.waits.pending({ routineId, topic: topic.name })[0], `wait for ${topic.name}`);
    },
    attention(routineId: string, kind: AttentionItem["kind"]) {
      return wait(() => rt.store.attention.list({ routineId, status: "open" }).find((a) => a.kind === kind), `open ${kind}`);
    },
    answer(item: Pick<AttentionItem, "id">, body: unknown) {
      rt.engine.answer(item.id, body, name);
    },
    /**
     * The running session of the routine's current visit in a declared agent slot (its `slot` tag); failing that,
     * one whose description contains the string, or that passes the predicate. A session its runner already
     * ended (a FakeRunner the test ended) is not running, even before the engine has polled it.
     */
    agent(routineId: string, match: string | ((s: SessionRecord) => boolean)) {
      const running = (s: SessionRecord) => {
        const runner = rt.registry.runners.get(s.runner);
        return !(runner instanceof FakeRunner && runner.sessions.get((s.ref as { id?: string } | null)?.id ?? "")?.status === "ended");
      };
      return wait(() => {
        const visit = rt.store.routines.get(routineId)?.visit;
        const open = rt.store.sessions.list({ routineId, open: true }).filter((s) => s.visit === visit && running(s));
        if (typeof match === "function") return open.find(match);
        return open.find((s) => s.tags["slot"] === match) ?? open.find((s) => s.description.includes(match));
      }, typeof match === "string" ? `agent ${match}` : "agent");
    },
    /** Send a signal as the agent would: a typed handle, or a name (a loop's per-round `plan-maker-1`), whose data the engine checks. */
    signal<T>(routineId: string, signal: SignalDef<T> | string, data: NoInfer<T>) {
      rt.engine.signal(routineId, typeof signal === "string" ? signal : signal.name, toJson(data), name);
    },
    /** Wait for a recorded edge, even if the target has already moved on. */
    transition(routineId: string, edge: { from: string; exit?: string; to: string; after?: number }) {
      return wait(() => rt.store.history.list(routineId).find((h) => h.id > (edge.after ?? 0) && h.kind === "transition" && h.from === edge.from && h.to === edge.to && (edge.exit === undefined || h.exit === edge.exit)),
        `${edge.from}${edge.exit ? `.${edge.exit}` : ""} → ${edge.to}`);
    },
    witnesses(routineId: string) {
      const routine = rt.store.routines.get(routineId);
      if (!routine) throw new Error(`${name}: unknown routine ${routineId}`);
      return transitionWitnesses(routine.workflow, rt.store.history.list(routineId, 1_000_000).reverse(), name);
    },
  };
}

/** A runner whose sessions run until the test ends them. */
export class FakeRunner implements AgentRunner {
  readonly name: string;
  readonly started: AgentSpec[] = [];
  readonly sessions = new Map<string, SessionStatus>();
  readonly stopped: string[] = [];
  /** Transcripts by session id; `say` appends to one. */
  readonly transcripts = new Map<string, string>();
  /**
   * Models that count as available; every model when unset. A start whose
   * model and fallbacks are all missing throws `ModelUnavailableError`, as
   * the ais runner does.
   */
  available: Set<string> | undefined;
  /** Per session: the model it runs, what was asked for, and its directory. */
  private readonly info = new Map<string, { model: string; modelRequested: string | null; cwd: string }>();

  constructor(name = "fake") {
    this.name = name;
  }

  start(spec: AgentSpec): Promise<Json> {
    const from = (spec.resume ?? spec.fork) as { id: string } | undefined;
    const source = from && this.info.get(from.id);
    let model = source?.model ?? "default";
    let modelRequested = source?.modelRequested ?? null;
    if (spec.model !== undefined) {
      const m = typeof spec.model === "string" ? { id: spec.model, fallback: [] } : spec.model;
      const pick = [m.id, ...(m.fallback ?? [])].find((x) => x === "default" || !this.available || this.available.has(x));
      if (pick === undefined) return Promise.reject(new ModelUnavailableError(`model unavailable: ${[m.id, ...(m.fallback ?? [])].join(", ")}`));
      model = pick;
      modelRequested = m.id;
    }
    const id = `s${String(this.started.length + 1)}`;
    this.started.push(spec);
    // A worktree gets a directory of its own, as with ais: `<cwd>.wt/<id>`.
    const cwd = source?.cwd ?? (spec.worktree === true ? `${spec.cwd ?? "/fake"}.wt/${id}` : (spec.cwd ?? `/fake/${id}`));
    this.info.set(id, { model, modelRequested, cwd });
    this.sessions.set(id, { status: "active", exitCode: null, attention: null, attachHint: `fake attach ${id}` });
    // A resumed or forked session continues its source's conversation: the transcript carries on.
    const before = from === undefined ? "" : (this.transcripts.get(from.id) ?? "");
    this.transcripts.set(id, `${before}${spec.prompt === undefined ? "" : `> ${spec.prompt}\n`}`);
    return Promise.resolve({ id });
  }

  /** The session a started session forked, if any (by id, e.g. "s1"). */
  forked(n: number): string | undefined {
    const r = this.started[n - 1]?.fork as { id: string } | undefined;
    return r?.id;
  }

  transcript(ref: Json): Promise<string | null> {
    return Promise.resolve(this.transcripts.get((ref as { id: string }).id) ?? null);
  }

  /** What the agent says in session `id`, for its transcript. */
  private readonly usages = new Map<string, SessionUsage>();

  /** What the session used, reported with its status from now on (as ais does once a session ended). */
  use(id: string, usage: SessionUsage): void {
    this.usages.set(id, usage);
  }

  say(id: string, text: string): void {
    this.transcripts.set(id, `${this.transcripts.get(id) ?? ""}${text}\n`);
  }

  /** The session a started session resumed, if any (by id, e.g. "s1"). */
  resumed(n: number): string | undefined {
    const r = this.started[n - 1]?.resume as { id: string } | undefined;
    return r?.id;
  }

  status(refs: Json[]): Promise<SessionStatus[]> {
    return Promise.resolve(
      refs.map((r) => {
        const id = (r as { id: string }).id;
        const s = this.sessions.get(id);
        if (!s) return { status: "unknown", exitCode: null, attention: null, attachHint: null };
        const usage = this.usages.get(id);
        return { ...s, ...this.info.get(id), ...(usage ? { usage } : {}) };
      }),
    );
  }

  stop(ref: Json): Promise<void> {
    const id = (ref as { id: string }).id;
    this.stopped.push(id);
    this.end(id, 143);
    return Promise.resolve();
  }

  /** The id of the n-th session started (1-based), e.g. "s2". */
  id(n: number): string {
    return `s${String(n)}`;
  }

  end(id: string, exitCode = 0): void {
    this.sessions.set(id, { status: "ended", exitCode, attention: null, attachHint: null });
  }

  ask(id: string, message: string): void {
    const s = this.sessions.get(id);
    if (s) this.sessions.set(id, { ...s, attention: { message, at: Date.now() } });
  }
}

/** An `exec` that records every call and answers with `respond` (default: success, no output). */
export class FakeExec implements Exec {
  readonly calls: { command: string; args: string[]; input?: string }[] = [];
  readonly unanswered: string[] = [];
  private readonly respond: (command: string, args: string[], input?: string) => Partial<ExecResult> | undefined;
  private readonly strict: boolean;

  constructor(respond: (command: string, args: string[], input?: string) => Partial<ExecResult> | undefined = () => undefined, options: { strict?: boolean } = {}) {
    this.respond = respond;
    this.strict = options.strict ?? false;
  }

  run(command: string, args: string[], options?: { input?: string }): Promise<ExecResult> {
    this.calls.push({ command, args, ...(options?.input === undefined ? {} : { input: options.input }) });
    const answer = this.respond(command, args, options?.input);
    if (answer === undefined && this.strict) {
      const message = `no fake answer for ${command} ${JSON.stringify(args)}`;
      this.unanswered.push(message);
      return Promise.reject(new Error(message));
    }
    const r = answer ?? {};
    return Promise.resolve({ code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" });
  }
}
