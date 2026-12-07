import { silentNotifier } from "../adapters/system/index.ts";
import type { Config } from "../core/define.ts";
import type { Json } from "../core/json.ts";
import { ModelUnavailableError, type AgentRunner, type AgentSpec, type SessionStatus, type SessionUsage } from "../ports/runner.ts";
import type { Exec, ExecResult, Logger } from "../ports/system.ts";
import { createRuntime, type RuntimeOptions } from "./runtime.ts";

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
  private readonly respond: (command: string, args: string[], input?: string) => Partial<ExecResult> | undefined;

  constructor(respond: (command: string, args: string[], input?: string) => Partial<ExecResult> | undefined = () => undefined) {
    this.respond = respond;
  }

  run(command: string, args: string[], options?: { input?: string }): Promise<ExecResult> {
    this.calls.push({ command, args, ...(options?.input === undefined ? {} : { input: options.input }) });
    const r = this.respond(command, args, options?.input) ?? {};
    return Promise.resolve({ code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" });
  }
}
