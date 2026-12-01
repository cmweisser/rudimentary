import { afterEach, describe, expect, it } from "vitest";
import { agentTurn, defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const turn = z.object({ outcome: z.enum(["done", "question"]), note: z.string().default("") });

const wf = defineWorkflow({
  name: "turned",
  input: z.object({ mode: z.enum(["batch", "interactive"]) }),
  data: z.object({ outcome: z.string().default(""), exitCode: z.number().nullable().default(null) }),
  initial: "work",
  states: {
    work: {
      next: ["done"],
      async run(ctx) {
        const r = await agentTurn(ctx, { profile: "p", mode: ctx.input.mode, description: "work", prompt: "go", schema: turn, ...(ctx.input.mode === "batch" ? { settle: "200ms" } : {}) });
        await ctx.patch({ outcome: r.value?.outcome ?? "none", exitCode: r.exitCode });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

function start(mode: "batch" | "interactive") {
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
  open.push(rt);
  rt.start();
  const { routine } = rt.engine.start("turned", { input: { mode } }, "test");
  const get = () => rt.store.routines.get(routine.id);
  return { rt, runner, id: routine.id, get };
}

describe("agentTurn", () => {
  it("returns the signal's data once the session has closed", async () => {
    const { rt, runner, id, get } = start("interactive");
    await until(() => runner.started.length === 1, "started");
    // a signal that does not match the schema is refused
    expect(() => rt.engine.signal(id, "turn", { outcome: "maybe" }, "test")).toThrow();
    rt.engine.signal(id, "turn", { outcome: "question" }, "test");
    await new Promise((r) => setTimeout(r, 100));
    expect(get()?.state).toBe("work"); // the pane is still open: the human closes it
    runner.end("s1", 0);
    await until(() => get()?.status === "done", "done");
    expect(get()?.data).toMatchObject({ outcome: "question", exitCode: 0 });
  });

  it("gives null when the session ends without the signal", async () => {
    const { runner, get } = start("batch");
    await until(() => runner.started.length === 1, "started");
    runner.end("s1", 2);
    await until(() => get()?.status === "done", "done");
    expect(get()?.data).toMatchObject({ outcome: "none", exitCode: 2 });
  });

  it("stops a batch session that lingers after its signal", async () => {
    const { rt, runner, id, get } = start("batch");
    await until(() => runner.started.length === 1, "started");
    rt.engine.signal(id, "turn", { outcome: "done" }, "test");
    await until(() => get()?.status === "done", "done");
    expect(runner.stopped).toEqual(["s1"]);
    expect(get()?.data).toMatchObject({ outcome: "done", exitCode: null });
  });
});
