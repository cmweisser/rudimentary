import { afterEach, describe, expect, it } from "vitest";
import { agentTurn, agentTurns, defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const turn = z.object({ outcome: z.enum(["done", "question"]), note: z.string().default("") });

const wf = defineWorkflow({
  name: "turned",
  input: z.object({ mode: z.enum(["batch", "interactive"]), retries: z.number().default(2) }),
  data: z.object({ outcome: z.string().default(""), exitCode: z.number().nullable().default(null) }),
  initial: "work",
  states: {
    work: {
      next: ["done"],
      async run(ctx) {
        const r = await agentTurn(ctx, { profile: "p", mode: ctx.input.mode, description: "work", prompt: "go", schema: turn, crashRetry: { max: ctx.input.retries, backoff: "30ms" }, ...(ctx.input.mode === "batch" ? { settle: "200ms" } : {}) });
        await ctx.patch({ outcome: r.value?.outcome ?? "none", exitCode: r.exitCode });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

function start(mode: "batch" | "interactive", retries = 2) {
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
  open.push(rt);
  rt.start();
  const { routine } = rt.engine.start("turned", { input: { mode, retries } }, "test");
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
    runner.end("s1", 0);
    await until(() => get()?.status === "done", "done");
    expect(get()?.data).toMatchObject({ outcome: "none", exitCode: 0 });
    expect(runner.started).toHaveLength(1); // exit 0: the agent ended its turn; nothing crashed
  });

  it("runs a crashed turn again, with backoff, the same way; the signal from a later attempt counts", async () => {
    const { rt, runner, id, get } = start("batch");
    await until(() => runner.started.length === 1, "started");
    runner.end("s1", 1); // e.g. a usage limit: exits at once, no signal
    await until(() => runner.started.length === 2, "second attempt");
    expect(runner.started[1]?.prompt).toBe("go");
    runner.end("s2", 1);
    await until(() => runner.started.length === 3, "third attempt");
    rt.engine.signal(id, "turn", { outcome: "done" }, "test");
    await until(() => get()?.status === "done", "done");
    expect(get()?.data).toMatchObject({ outcome: "done" });
    expect(rt.store.history.list(id).filter((h) => /exited 1 without its signal; trying again/.test(h.message))).toHaveLength(2);
  });

  it("gives up after max crashes", async () => {
    const { runner, get } = start("batch", 1);
    await until(() => runner.started.length === 1, "started");
    runner.end("s1", 1);
    await until(() => runner.started.length === 2, "retry");
    runner.end("s2", 7);
    await until(() => get()?.status === "done", "done");
    expect(get()?.data).toMatchObject({ outcome: "none", exitCode: 7 });
    expect(runner.started).toHaveLength(2);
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

describe("agentTurns", () => {
  const answer = z.object({ idea: z.string() });
  const fan = defineWorkflow({
    name: "fan",
    input: z.object({}),
    data: z.object({ ideas: z.array(z.string()).default([]) }),
    initial: "ask",
    states: {
      ask: {
        next: ["done"],
        async run(ctx) {
          const models = ["opus", "sonnet", "haiku"];
          const rs = await agentTurns(
            ctx,
            models.map((m) => ({ profile: "p", model: m, mode: "batch" as const, description: `ask ${m}`, prompt: m, signal: `idea-${m}`, schema: answer, settle: "1s" })),
          );
          await ctx.patch({ ideas: rs.map((r, i) => `${models[i] ?? ""}:${r.value?.idea ?? "none"}`) });
          return "done";
        },
      },
      done: { terminal: true },
    },
  });

  it("runs the agents side by side and returns each result to its own turn, across a restart", async () => {
    const dataDir = tempDir();
    const runner = new FakeRunner();
    const boot = () => {
      const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [fan] })], defaultRunner: "fake" }), { dataDir, adapters: { runners: [runner] } });
      open.push(rt);
      rt.start();
      return rt;
    };
    const rt = boot();
    const { routine } = rt.engine.start("fan", { input: {} }, "test");
    await until(() => runner.started.length === 3, "all three started before any finished");
    // They finish in reverse order, and the server restarts in between.
    rt.engine.signal(routine.id, "idea-haiku", { idea: "small" }, "test");
    runner.end("s3");
    await new Promise((r) => setTimeout(r, 100));
    await rt.stop();
    const again = boot();
    again.engine.signal(routine.id, "idea-sonnet", { idea: "medium" }, "test");
    runner.end("s2");
    runner.end("s1"); // ended without its signal
    await until(() => again.store.routines.get(routine.id)?.status === "done", "done");
    expect(runner.started).toHaveLength(3);
    expect(again.store.routines.get(routine.id)?.data).toEqual({ ideas: ["opus:none", "sonnet:medium", "haiku:small"] });
  });

  it("refuses two turns on one signal", async () => {
    const ctx = { wait: { signal: () => Promise.resolve() } } as never;
    await expect(agentTurns(ctx, [{ profile: "p", mode: "batch", description: "a", schema: answer }, { profile: "p", mode: "batch", description: "b", schema: answer }])).rejects.toThrow(/its own/);
  });
});
