// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AisRunner, aisNotifier } from "../adapters/ais/runner.ts";
import { LocalRunner } from "../adapters/local/runner.ts";
import { SqliteStore } from "../adapters/sqlite/store.ts";
import {
  consoleLogger,
  fileWaitProvider,
  nodeExec,
  nodeFs,
  processProbe,
  processWaitProvider,
  silentNotifier,
  systemClock,
} from "../adapters/system/index.ts";
import { Bus } from "../core/bus.ts";
import { Changes } from "../core/changes.ts";
import type { Config, LocalRunnerConfig } from "../core/define.ts";
import { Engine } from "../core/engine.ts";
import { Queries } from "../core/queries.ts";
import { Registry } from "../core/registry.ts";
import { Scheduler } from "../core/scheduler.ts";
import type { AgentRunner } from "../ports/runner.ts";
import type { Store } from "../ports/store.ts";
import type { Clock, Exec, FileSystem, Logger, Notifier } from "../ports/system.ts";

export interface RuntimeOptions {
  config: Config;
  /** Directory for the database and prompt files. ":memory:" keeps everything in memory (tests). */
  dataDir: string;
  /** Overrides for the driven adapters; defaults are the real system ones. */
  adapters?: Partial<{ store: Store; clock: Clock; exec: Exec; fs: FileSystem; notifier: Notifier; logger: Logger; runners: AgentRunner[] }>;
  tickMs?: number;
  sessionPollMs?: number;
  /** Command agents run to signal a routine. */
  signalCommand?: (routineId: string, name: string) => string;
  /** Command agents run, followed by a subcommand, to read this instance (`rudimentary inspect`). */
  inspectCommand?: string;
  /** Command agents run, followed by a subcommand, to use this instance with full rights (`rudimentary`). */
  cliCommand?: string;
  /** Where routines' work directories go. Default: `<dataDir>/work`, or a per-process temp directory in memory. */
  workRoot?: string;
  /** Paths sandboxed agents see read-only so they can reach this instance (the CLI's checkout, the token files). */
  agentReads?: string[];
  /** What a contract violation does: "enforce" (default: the state fails) or "warn" (recorded, the state goes on). `rudimentary start` uses "warn". */
  contracts?: "enforce" | "warn";
}

export type Runtime = ReturnType<typeof createRuntime>;

/** The local runner's profiles when the config names none: each harness as it is, sandboxed. */
const defaultLocal: LocalRunnerConfig = { profiles: { claude: { harness: "claude" }, pi: { harness: "pi" } } };

/** Notifications go through `ais notify` when the config has `ais`; otherwise, and with RUDIMENTARY_NOTIFY=0, nowhere. */
export function defaultNotifier(config: Config, exec: Exec, env: NodeJS.ProcessEnv = process.env): Notifier {
  return config.ais === undefined || env["RUDIMENTARY_NOTIFY"] === "0" ? silentNotifier : aisNotifier(exec);
}

/** The composition root: the only place that picks concrete adapters. */
export function createRuntime(o: RuntimeOptions) {
  const a = o.adapters ?? {};
  const memory = o.dataDir === ":memory:";
  if (!memory) mkdirSync(o.dataDir, { recursive: true });
  const clock = a.clock ?? systemClock;
  const exec = a.exec ?? nodeExec;
  const fs = a.fs ?? nodeFs;
  const logger = a.logger ?? consoleLogger;
  const notifier = a.notifier ?? defaultNotifier(o.config, exec);
  const store = a.store ?? new SqliteStore(memory ? ":memory:" : join(o.dataDir, "rudimentary.db"));
  const runners = a.runners ?? [
    new AisRunner({ exec, fs, clock, promptDir: join(memory ? "/tmp" : o.dataDir, "prompts"), ...o.config.ais }),
    new LocalRunner({ exec, clock, config: o.config.local ?? defaultLocal, dir: join(memory ? tmpdir() : o.dataDir, "agents"), worktrees: join(memory ? tmpdir() : o.dataDir, "worktrees"), ...(o.agentReads ? { agentReads: o.agentReads } : {}) }),
  ];
  const registry = new Registry(o.config, {
    runners,
    providers: [fileWaitProvider(fs), processWaitProvider(processProbe)],
  });
  const changes = new Changes();
  const bus = new Bus(store, registry, clock, changes);
  const signalCommand = o.signalCommand ?? ((id: string, name: string) => `rudimentary signal ${id} ${name}`);
  // Files a routine's agents write for it (critiques, verdicts): under the data directory, in /tmp for an in-memory runtime.
  const workRoot = o.workRoot ?? (memory ? join(tmpdir(), `rudimentary-work-${String(process.pid)}`) : join(o.dataDir, "work"));
  const workDir = (routineId: string) => join(workRoot, routineId);
  const engine = new Engine({ store, registry, bus, changes, clock, exec, fs, notifier, logger, signalCommand, ...(o.inspectCommand ? { inspectCommand: o.inspectCommand } : {}), ...(o.cliCommand ? { cliCommand: o.cliCommand } : {}), workDir, contracts: o.contracts ?? "enforce" });
  const scheduler = new Scheduler({
    store,
    registry,
    bus,
    engine,
    changes,
    clock,
    exec,
    logger,
    ...(o.tickMs === undefined ? {} : { tickMs: o.tickMs }),
    ...(o.sessionPollMs === undefined ? {} : { sessionPollMs: o.sessionPollMs }),
  });
  const queries = new Queries(store, registry);

  /** Routines from before spaces move into `legacySpace` once; later global routines stay global. */
  function adoptLegacy(): number {
    const space = registry.legacySpace;
    if (space === null || store.kv.get("legacy-space") !== undefined) return 0;
    return store.tx(() => {
      const n = store.routines.adopt(space);
      store.kv.set("legacy-space", { space, routines: n, at: clock.now() });
      return n;
    });
  }

  return {
    store,
    registry,
    bus,
    changes,
    engine,
    scheduler,
    queries,
    logger,
    start() {
      const adopted = adoptLegacy();
      const recovered = engine.recover();
      scheduler.start();
      return { recovered, adopted };
    },
    async stop() {
      scheduler.stop();
      await engine.shutdown();
      store.close();
    },
  };
}
