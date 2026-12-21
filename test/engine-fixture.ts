import { SqliteStore } from "../src/adapters/sqlite/store.ts";
import { nodeExec, nodeFs, silentNotifier } from "../src/adapters/system/index.ts";
import { Bus } from "../src/core/bus.ts";
import { Changes } from "../src/core/changes.ts";
import type { Config } from "../src/core/define.ts";
import type { EngineDeps } from "../src/core/engine/kit.ts";
import { NO_CONTROL, type RoutineRecord } from "../src/core/model.ts";
import { Registry } from "../src/core/registry.ts";
import type { AgentRunner } from "../src/ports/runner.ts";
import { quietLogger } from "./helpers.ts";

export function engineFixture(config: Config = { modules: [] }, runners: AgentRunner[] = []): EngineDeps {
  const store = new SqliteStore(":memory:");
  const registry = new Registry(config, { runners });
  const clock = { now: () => 1000 };
  const changes = new Changes();
  return { store, registry, changes, clock, bus: new Bus(store, registry, clock, changes), exec: nodeExec, fs: nodeFs,
    logger: quietLogger, notifier: silentNotifier, signalCommand: () => "test signal", workDir: () => "/unused" };
}

export function routineRecord(overrides: Partial<RoutineRecord> = {}): RoutineRecord {
  return { id: "routine", workflow: "test", key: null, title: "test", status: "active", state: "work", visit: 1,
    input: {}, data: {}, progress: null, control: { ...NO_CONTROL }, agentOverrides: {}, attempts: 0, error: null, priority: 0,
    parentId: null, space: null, createdAt: 0, updatedAt: 0, ...overrides };
}
