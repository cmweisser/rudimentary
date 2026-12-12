import { afterEach, expect, it } from "vitest";
import { agentTurn, defineConfig, defineModule, defineWorkflow, pool, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => { for (const rt of open.splice(0)) await rt.stop().catch(() => undefined); });

const lane = defineWorkflow({ name: "lane", input: z.object({ n: z.string() }), initial: "work", states: {
  work: { next: ["done"], async run(ctx) {
    await agentTurn(ctx, { profile: "p", mode: "batch", description: `lane ${ctx.input.n}`, uses: ["agents"], schema: z.object({ summary: z.string() }), crashRetry: false });
    return "done";
  } }, done: { terminal: true },
} });
/** Fans out one visit-owned and one routine-owned lane per visit, then waits on the first. */
const parent = defineWorkflow({ name: "parent", input: z.object({}), initial: "fan", states: {
  fan: { next: ["after"], async run(ctx) {
    const v = String(ctx.routine.visit);
    const a = await ctx.routines.start("lane", { key: `${ctx.routine.id}/a/${v}`, input: { n: `a${v}` }, owned: true });
    await ctx.routines.start("lane", { key: `${ctx.routine.id}/b/${v}`, input: { n: `b${v}` }, owned: "routine" });
    await ctx.wait.routine(a, { failures: true });
    return "after";
  } },
  after: { next: [], async run(ctx) { await ctx.wait.signal("never", { schema: z.object({}) }); return "after"; } },
} });

function boot() {
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [lane, parent] })], defaultRunner: "fake", pools: [pool("agents", { limit: 10 })] }), {
    adapters: { runners: [runner] }, sessionPollMs: 20,
  });
  open.push(rt); rt.start();
  const p = rt.engine.start("parent", { input: {} }, "test").routine.id;
  const lanes = (prefix: string) => rt.store.routines.list({ parentId: p }).filter((r) => (r.input as { n: string }).n.startsWith(prefix));
  return { rt, runner, p, lanes };
}

it("running the state again from scratch cancels the old visit's lanes, not routine-owned ones", async () => {
  const { rt, runner, p, lanes } = boot();
  await until(() => runner.started.length === 2, "first fan-out running");
  await rt.engine.rerun(p, "test");
  await until(() => lanes("a").length === 2 && lanes("b").length === 2, "second fan-out");
  await until(() => lanes("a").filter((r) => r.status === "cancelled").length === 1, "old visit lane cancelled");
  expect(lanes("a").filter((r) => r.status === "active")).toHaveLength(1);
  expect(lanes("b").every((r) => r.status === "active")).toBe(true);
  await until(() => runner.stopped.length === 1, "its session stopped");
});

it("a retry stays in the visit and keeps its lanes", async () => {
  const { rt, runner, p, lanes } = boot();
  await until(() => runner.started.length === 2, "fan-out running");
  await rt.engine.retry(p, "test");
  await new Promise((r) => setTimeout(r, 200));
  expect(lanes("")).toHaveLength(2);
  expect(lanes("").every((r) => r.status === "active")).toBe(true);
  expect(runner.stopped).toHaveLength(0);
});

it("a forced move cancels the visit's still-running lanes, not routine-owned ones", async () => {
  const { rt, runner, p, lanes } = boot();
  await until(() => runner.started.length === 2, "fan-out running");
  await rt.engine.transition(p, "after", { force: true, by: "test" });
  await until(() => lanes("a")[0]?.status === "cancelled", "visit lane cancelled on a forced move");
  expect(lanes("b")[0]?.status).toBe("active");
});
