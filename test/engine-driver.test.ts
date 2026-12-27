import { expect, it, vi } from "vitest";
import { RoutineDriver } from "../src/core/engine/driver.ts";
import { SessionManager } from "../src/core/engine/sessions.ts";
import { WaitRegistry } from "../src/core/engine/waits.ts";
import { Pools } from "../src/core/pools.ts";
import { defineModule, defineTopic, defineWorkflow, z } from "../src/sdk/index.ts";
import { engineFixture, routineRecord } from "./engine-fixture.ts";
import { until } from "./helpers.ts";

it.each([false, true])("drives a two-state workflow (handler cancels: %s)", async (cancel) => {
  const run = vi.fn();
  const enter = vi.fn();
  const workflow = defineWorkflow({ name: "test", input: z.object({}), initial: "work", states: {
    work: { next: ["done"], async run(ctx) {
      run();
      if (cancel) await ctx.wait.signal("unused");
      return "done";
    } }, done: { terminal: true, onEnter: () => { enter(); } },
  }, on: [{ event: "cancel-work", cancel: true }] });
  const d = engineFixture({ modules: [defineModule({ name: "t", workflows: [workflow], topics: [defineTopic({ name: "cancel-work", schema: z.object({}) })] })] });
  const record = routineRecord();
  d.store.routines.insert(record);
  const waits = new WaitRegistry(d, () => undefined);
  const sessions = new SessionManager(d, new Pools(d.store, d.registry, d.clock));
  const lifecycle = {
    commit: vi.fn((r: typeof record, state: string) => { d.store.routines.update(r.id, { state, visit: r.visit + 1 }); }),
    finish: vi.fn((r: typeof record) => { d.store.routines.update(r.id, { status: "done" }); }),
    fail: vi.fn(),
    cancelNow: vi.fn((r: typeof record) => { d.store.routines.update(r.id, { status: "cancelled" }); }),
  };
  const driver = new RoutineDriver({ d, waits, sessions, commands: { start: () => { throw new Error("unexpected start"); }, cancel: () => Promise.reject(new Error("unexpected cancellation")) }, admission: { admit: () => undefined } }, lifecycle);
  try {
    driver.drive(record.id);
    if (cancel) {
      await until(() => d.store.waits.pending({ routineId: record.id }).length === 2, "handler and visit parked");
      d.bus.publish("cancel-work", {}, "test");
      await until(() => d.store.routines.get(record.id)?.status === "cancelled", "handler cancelled visit");
      expect(lifecycle.cancelNow).toHaveBeenCalledExactlyOnceWith(record, "workflow", "on cancel-work");
      expect(lifecycle.commit).not.toHaveBeenCalled();
      expect(lifecycle.finish).not.toHaveBeenCalled();
      expect(enter).not.toHaveBeenCalled();
    } else {
      await until(() => d.store.routines.get(record.id)?.status === "done", "terminal visit finished");
      expect(lifecycle.commit).toHaveBeenCalledExactlyOnceWith(record, "done", "", "workflow", undefined);
      expect(lifecycle.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "done", visit: 2 }), "done");
      expect(lifecycle.cancelNow).not.toHaveBeenCalled();
      expect(enter).toHaveBeenCalledTimes(1);
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(lifecycle.fail).not.toHaveBeenCalled();
  } finally {
    await driver.shutdown();
    d.store.close();
  }
});

it("leaves no timer behind on shutdown once its coroutines are done, so a test process can exit", async () => {
  const workflow = defineWorkflow({ name: "idle", input: z.object({}), initial: "done", states: { done: { terminal: true } } });
  const d = engineFixture({ modules: [defineModule({ name: "t", workflows: [workflow] })] });
  const waits = new WaitRegistry(d, () => undefined);
  const sessions = new SessionManager(d, new Pools(d.store, d.registry, d.clock));
  const lifecycle = { commit: vi.fn(), finish: vi.fn(), fail: vi.fn(), cancelNow: vi.fn() };
  const driver = new RoutineDriver({ d, waits, sessions, commands: { start: () => { throw new Error("unexpected start"); }, cancel: () => Promise.reject(new Error("unexpected cancellation")) }, admission: { admit: () => undefined } }, lifecycle);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await driver.shutdown();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
