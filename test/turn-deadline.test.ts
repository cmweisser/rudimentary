import { afterEach, expect, it } from "vitest";
import { agentTurn, defineConfig, defineModule, defineWorkflow, pool, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => { for (const rt of open.splice(0)) await rt.stop().catch(() => undefined); });

const work = defineWorkflow({
  name: "work", input: z.object({}),
  data: z.object({ value: z.string().nullable().default(null), timedOut: z.boolean().default(false), stopped: z.boolean().default(false) }), initial: "run",
  states: {
    run: { next: ["done"], async run(ctx) {
      const r = await agentTurn(ctx, { profile: "p", mode: "batch", description: "work", uses: ["agents"], schema: z.object({ summary: z.string() }),
        timeout: "400ms", settle: "10m", cleanupTimeout: "2s", crashRetry: false, budget: { limitMs: 60_000, usedMs: 0 } });
      await ctx.patch({ value: r.value?.summary ?? null, timedOut: "timedOut" in r, stopped: "stoppedAfterSignal" in r });
      return "done";
    } }, done: { terminal: true },
  },
});

it("a signal sent just before the attempt limit keeps its value; the lingering session is stopped", async () => {
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [work] })], defaultRunner: "fake", pools: [pool("agents", { limit: 1 })] }), {
    adapters: { runners: [runner] }, sessionPollMs: 20,
  });
  open.push(rt); rt.start();
  const id = rt.engine.start("work", { input: {} }, "test").routine.id;
  await until(() => runner.started.length === 1, "started");
  rt.engine.signal(id, "turn", { summary: "the finished list" }, "test");
  // The session never exits on its own: the attempt limit stops it.
  await until(() => rt.store.routines.get(id)?.status === "done", "done");
  expect(rt.store.routines.get(id)?.data).toMatchObject({ value: "the finished list", timedOut: false, stopped: true });
  expect(runner.stopped).toEqual(["s1"]);
  expect(rt.store.leases.held({ pool: "agents" })).toHaveLength(0);
});
