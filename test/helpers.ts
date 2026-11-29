import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentNotifier } from "../src/adapters/system/index.ts";
import { createRuntime, type RuntimeOptions } from "../src/app/runtime.ts";
import type { Config } from "../src/core/define.ts";
import type { Json } from "../src/core/json.ts";
import type { AgentRunner, AgentSpec, SessionStatus } from "../src/ports/runner.ts";
import type { Logger } from "../src/ports/system.ts";

export const quietLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "rudimentary-test-"));
}

export function runtime(config: Config, o: Partial<RuntimeOptions> = {}) {
  return createRuntime({
    config,
    dataDir: o.dataDir ?? ":memory:",
    tickMs: 20,
    sessionPollMs: 20,
    ...o,
    adapters: { notifier: silentNotifier, logger: quietLogger, runners: [new FakeRunner()], ...o.adapters },
  });
}

export async function until<T>(fn: () => T | undefined | false, what = "condition", ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** A runner whose sessions end when the test says so. */
export class FakeRunner implements AgentRunner {
  readonly name = "fake";
  readonly started: AgentSpec[] = [];
  readonly sessions = new Map<string, SessionStatus>();
  readonly stopped: string[] = [];

  start(spec: AgentSpec): Promise<Json> {
    const id = `s${this.started.length + 1}`;
    this.started.push(spec);
    this.sessions.set(id, { status: "active", exitCode: null, attention: null, attachHint: `fake attach ${id}` });
    return Promise.resolve({ id });
  }

  status(refs: Json[]): Promise<SessionStatus[]> {
    return Promise.resolve(
      refs.map((r) => this.sessions.get((r as { id: string }).id) ?? { status: "unknown", exitCode: null, attention: null, attachHint: null }),
    );
  }

  stop(ref: Json): Promise<void> {
    const id = (ref as { id: string }).id;
    this.stopped.push(id);
    this.end(id, 143);
    return Promise.resolve();
  }

  end(id: string, exitCode = 0): void {
    this.sessions.set(id, { status: "ended", exitCode, attention: null, attachHint: null });
  }

  ask(id: string, message: string): void {
    const s = this.sessions.get(id);
    if (s) this.sessions.set(id, { ...s, attention: { message, at: Date.now() } });
  }
}
