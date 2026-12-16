import { afterEach, expect, it } from "vitest";
import type { Json } from "../src/core/json.ts";
import { defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => { for (const rt of open.splice(0)) await rt.stop(); });

const wf = defineWorkflow({ name: "waits", input: z.object({}), initial: "wait", states: {
  wait: { next: ["done"], async run(ctx) {
    await ctx.wait.signal("go", { schema: z.number() });
    await ctx.wait.input({ title: "Name", schema: z.object({ name: z.string() }) });
    return "done";
  } }, done: { terminal: true },
} });

it("refuses an invalid signal and resolves the valid one only once", async () => {
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })] }));
  open.push(rt);
  const id = rt.engine.start(wf.name, { input: {} }, "test").routine.id;
  const w = await until(() => rt.store.waits.pending({ routineId: id, topic: "routine.signal" })[0], "signal wait");
  expect(() => rt.engine.signal(id, "go", "not a number", "test")).toThrow("signal go refused");
  expect(rt.store.waits.get(w.id)?.status).toBe("pending");
  rt.engine.signal(id, "go", 42, "test");
  await until(() => rt.store.waits.get(w.id)?.status === "resolved", "signal delivered");
  expect(rt.store.waits.get(w.id)).toMatchObject({ status: "resolved", result: { value: { payload: { data: 42 } } } });
  expect(rt.engine.resolveWait(w.id, null)).toBe(false);
  expect(rt.store.journal.get(id, 1, w.key)?.result).toMatchObject({ value: { payload: { data: 42 } } });
});

it("does not answer a persisted input until replay registers its validator", () => {
  const rt = runtime(defineConfig({ modules: [] }));
  open.push(rt);
  rt.store.attention.insert({ id: "input", routineId: null, waitId: "persisted-wait", kind: "input", title: "Name", body: "", options: [], spec: null, status: "open", response: null, createdAt: 0, resolvedAt: null });
  expect(() => rt.engine.answer("input", { values: { name: "Ada" } }, "test")).toThrow("not running right now");
  expect(rt.store.attention.get("input")?.status).toBe("open");
});

it("an owned child's completion does not unblock its parent until its writer exits", async () => {
  class SlowStop extends FakeRunner {
    override stop(_ref: Json): Promise<void> { return Promise.resolve(); }
  }
  const child = defineWorkflow({ name: "writer", input: z.object({}), initial: "work", states: {
    work: { async onEnter(ctx) { await ctx.agent.start({ profile: "test", mode: "batch", description: "write" }); } },
  } });
  const parent = defineWorkflow({ name: "parent", input: z.object({}), initial: "work", states: {
    work: { next: ["done"], async run(ctx) {
      const id = await ctx.routines.start(child.name, { input: {}, owned: true });
      await ctx.wait.routine(id);
      return "done";
    } }, done: { terminal: true },
  } });
  const runner = new SlowStop();
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [child, parent] })] }), { adapters: { runners: [runner] } });
  open.push(rt);
  const p = rt.engine.start(parent.name, { input: {} }, "test").routine.id;
  const w = await until(() => rt.store.waits.pending({ routineId: p, kind: "routine" })[0], "parent wait");
  const c = rt.store.routines.list({ parentId: p })[0]!.id;
  const writer = await until(() => rt.store.sessions.list({ routineId: c, open: true })[0], "child writer");
  await rt.engine.cancel(c, "test");
  rt.engine.admit();
  expect(rt.store.routines.get(c)?.status).toBe("cancelled");
  expect(rt.store.waits.get(w.id)?.status).toBe("pending");
  rt.store.sessions.update(writer.id, { status: "ended" });
  rt.engine.admit();
  await until(() => rt.store.routines.get(p)?.status === "done", "parent collected child");
});
