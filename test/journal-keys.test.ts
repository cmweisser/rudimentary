import { expect, it } from "vitest";
import { defineConfig, defineModule, defineTopic, defineWorkflow, pool, z } from "../src/sdk/index.ts";
import { runtime, until } from "./helpers.ts";

it("keeps durable journal and wait keys stable across a visit", async () => {
  const wf = defineWorkflow({ name: "keys", input: z.object({}), data: z.object({ value: z.number().default(0) }), initial: "work", states: {
    work: { uses: ["state"], next: ["done"], async run(ctx) {
      const value = await ctx.step("read", () => 1);
      await ctx.patch({ value });
      await ctx.wait.signal("go");
      await ctx.wait.approval({ title: "Approve" });
      const id = await ctx.agent.start({ profile: "test", mode: "batch", description: "inspect", uses: ["agents"] });
      await ctx.step(`remember:${id}`, () => id);
      return "done";
    } }, done: { terminal: true },
  }, on: [{ event: "abandon", cancel: true }] });
  const rt = runtime(defineConfig({ pools: [pool("state", { limit: 1 }), pool("agents", { limit: 1 })],
    modules: [defineModule({ name: "t", workflows: [wf], topics: [defineTopic({ name: "abandon", schema: z.object({}) })] })],
  }));
  try {
    const id = rt.engine.start(wf.name, { input: {} }, "test").routine.id;
    rt.engine.setControl(id, { step: true }, "test");
    await until(() => rt.store.waits.pending({ routineId: id, topic: "routine.signal" })[0], "signal wait");
    rt.engine.signal(id, "go", undefined, "test");
    const a = await until(() => rt.store.attention.list({ routineId: id, status: "open" })[0], "approval");
    rt.engine.resolveAttention(a.id, "approve", "", "test");
    await until(() => rt.store.waits.pending({ routineId: id, kind: "hold" })[0], "hold before moving");
    rt.engine.continue(id, "test");
    await until(() => rt.store.routines.get(id)?.status === "done", "terminal visit");
    const key = ({ visit, key }: { visit: number; key: string }) => `${String(visit)} ${key.replace(/\b[a-f0-9]{12}\b/g, "<id>")}`;
    expect({ journal: rt.store.journal.all(id).map(key).sort(), waits: rt.store.waits.ofRoutine(id).map(key).sort() }).toMatchInlineSnapshot(`
      {
        "journal": [
          "1 __data",
          "1 __enter",
          "1 __exit",
          "1 __hold",
          "1 __op/run/0",
          "1 __op/run/1",
          "1 __op/run/2",
          "1 __op/run/3",
          "1 __op/run/4",
          "1 __op/run/5",
          "1 __run",
          "1 __seq",
          "1 __slot/0",
          "1 __version",
          "1 run/0:step:read",
          "1 run/1:step:patch",
          "1 run/2:wait:signal:go",
          "1 run/3:wait:Approve",
          "1 run/4:step:agent:inspect",
          "1 run/4:step:agent:inspect/id",
          "1 run/4:step:agent:inspect/slot",
          "1 run/5:step:remember:<id>",
          "2 __data",
          "2 __enter",
          "2 __seq",
          "2 __version",
        ],
        "waits": [
          "1 __hold",
          "1 __on/0",
          "1 __slot/0",
          "1 run/2:wait:signal:go",
          "1 run/3:wait:Approve",
          "1 run/4:step:agent:inspect/slot",
        ],
      }
    `);
  } finally {
    await rt.stop();
  }
});
