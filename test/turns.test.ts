import { afterEach, describe, expect, it } from "vitest";
import { agentTurn, agentTurns, defineConfig, defineModule, defineSignal, defineWorkflow, z } from "../src/sdk/index.ts";
import { agentRuns } from "../ui/src/story.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const turn = z.object({ outcome: z.enum(["done", "question"]), note: z.string().default("") });

const wf = defineWorkflow({
  name: "turned",
  input: z.object({ mode: z.enum(["batch", "interactive"]), retries: z.number().default(2), timeout: z.string().optional() }),
  data: z.object({ outcome: z.string().default(""), exitCode: z.number().nullable().default(null), timedOut: z.boolean().default(false) }),
  initial: "work",
  states: {
    work: {
      next: ["done"],
      async run(ctx) {
        const r = await agentTurn(ctx, {
          profile: "p",
          mode: ctx.input.mode,
          description: "work",
          prompt: "go",
          schema: turn,
          crashRetry: { max: ctx.input.retries, backoff: "30ms" },
          ...(ctx.input.mode === "batch" ? { settle: "200ms" } : {}),
          ...(ctx.input.timeout ? { timeout: ctx.input.timeout } : {}),
        });
        await ctx.patch({ outcome: r.value?.outcome ?? "none", exitCode: r.exitCode, timedOut: r.value === null && r.timedOut === true });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

/** A state that fails when its agent sends nothing; no retry policy. */
const flaky = defineWorkflow({
  name: "flaky",
  input: z.object({}),
  data: z.object({ outcome: z.string().default("") }),
  initial: "work",
  states: {
    work: {
      next: ["done"],
      async run(ctx) {
        const r = await agentTurn(ctx, { profile: "p", mode: "batch", description: "work", prompt: "go", schema: turn, crashRetry: false, settle: "200ms" });
        if (!r.value) throw new Error("the agent sent nothing");
        await ctx.patch({ outcome: r.value.outcome });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

function start(mode: "batch" | "interactive", retries = 2, timeout?: string) {
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf, flaky] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
  open.push(rt);
  rt.start();
  const { routine } = rt.engine.start("turned", { input: { mode, retries, ...(timeout ? { timeout } : {}) } }, "test");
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
    const visit = rt.queries.visits(id)?.[0];
    if (!visit) throw new Error("no visit");
    const byRunnerId = Object.fromEntries(visit.sessions.map((session) => [(session.ref as { id: string }).id, session.id]));
    const wait = visit.waits.find((w) => w.topic === "routine.signal");
    expect(visit.agentResults).toEqual(expect.arrayContaining([
      { session: byRunnerId["s1"], waitId: wait?.id, received: false },
      { session: byRunnerId["s2"], waitId: wait?.id, received: false },
      { session: byRunnerId["s3"], waitId: wait?.id, received: true },
    ]));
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

describe("agentTurn's timeout, and running a state again from scratch", () => {
  it("stops an attempt that runs longer than its timeout, and says so", async () => {
    const { runner, get } = start("batch", 2, "150ms");
    await until(() => get()?.status === "done", "done");
    expect(get()?.data).toMatchObject({ outcome: "none", exitCode: null, timedOut: true });
    expect(runner.started).toHaveLength(1); // a timeout is not a crash: no second attempt
    expect(runner.stopped).toContain("s1");
  });

  it("retry replays the failed agent session; rerun starts a new one in a new visit", async () => {
    const { rt, runner } = start("batch", 0);
    const { routine } = rt.engine.start("flaky", { input: {} }, "test");
    const get = () => rt.store.routines.get(routine.id);
    await until(() => runner.started.length === 2, "flaky's agent");
    runner.end("s2", 1); // crashed: e.g. a usage limit
    await until(() => get()?.status === "failed", "failed");
    // Retry keeps the visit's journal: the same ended session, so the same failure and no new agent.
    await rt.engine.retry(routine.id, "test");
    await until(() => get()?.status === "failed" && rt.store.history.list(routine.id).some((h) => h.kind === "retry"), "failed again");
    expect(runner.started).toHaveLength(2);
    // Rerun: a new visit of the same state, a new agent.
    await rt.engine.rerun(routine.id, "test");
    await until(() => runner.started.length === 3, "a fresh agent");
    expect(get()).toMatchObject({ status: "active", state: "work", visit: 2 });
    expect(rt.store.history.list(routine.id)[0]).toMatchObject({ kind: "transition", from: "work", to: "work", message: "run again from scratch" });
    expect(rt.store.attention.list({ routineId: routine.id, status: "open" })).toHaveLength(0);
    rt.engine.signal(routine.id, "turn", { outcome: "done" }, "test");
    await until(() => get()?.status === "done", "done");
    await expect(rt.engine.rerun(routine.id, "test")).rejects.toThrow(/done/);
  });
});

describe("agentTurns", () => {
  const answer = z.object({ findings: z.array(z.string()) });
  const reviewers = ["opus", "sonnet", "haiku"].map((role) => ({
    role, signal: defineSignal({ name: `idea-${role}`, schema: answer }),
  }));
  const fan = defineWorkflow({
    name: "fan",
    input: z.object({}),
    data: z.object({ ideas: z.array(z.string()).default([]) }),
    initial: "ask",
    states: {
      ask: {
        next: ["done"],
        agents: reviewers.map(({ role, signal }) => ({ role, profile: "p", output: signal })),
        async run(ctx) {
          const rs = await agentTurns(
            ctx,
            reviewers.map(({ role, signal }) => ({ profile: "p", mode: "batch" as const, description: "ask", slot: role, signal, settle: "1s" })),
          );
          await ctx.patch({ ideas: rs.map((r, i) => `${reviewers[i]?.role ?? ""}:${r.value?.findings.join(",") ?? "none"}`) });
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
    const visit = (runtime: Rt) => runtime.queries.visits(routine.id)?.[0];
    const reports = (runtime: Rt) => {
      const v = visit(runtime);
      if (!v) throw new Error("no visit");
      return Object.fromEntries(agentRuns(v, null).map((a) => [a.role, a.report]));
    };
    const manifest = rt.queries.workflows()[0]?.states[0]?.agents ?? [];
    expect(manifest).toHaveLength(3);
    for (const agent of manifest) {
      const wait = visit(rt)?.waits.find((w) => w.key.endsWith(`:signal:idea-${agent.role}`));
      expect(agent.output).toEqual({ signal: `idea-${agent.role}`, outputSchema: (wait?.spec as { schema: unknown }).schema });
    }
    expect(() => rt.engine.signal(routine.id, "idea-haiku", { wrong: [] }, "test")).toThrow();
    // They finish in reverse order, and the server restarts in between.
    rt.engine.signal(routine.id, "idea-haiku", { findings: [] }, "test");
    runner.end("s3", 0);
    runner.end("s2", 0); // successful exit, no report
    await until(() => visit(rt)?.agentResults.length === 2, "out-of-order decisions");
    const before = visit(rt)?.agentResults;
    expect(reports(rt)).toEqual({
      opus: { status: "unknown" }, sonnet: { status: "missing" },
      haiku: { status: "received", signal: "idea-haiku", value: { findings: [] } },
    });
    // A late signal on the still-registered wait must not rewrite the turn on replay.
    rt.engine.signal(routine.id, "idea-sonnet", { findings: ["too late"] }, "test");
    await rt.stop();
    const again = boot();
    expect(visit(again)?.agentResults).toEqual(before);
    again.engine.signal(routine.id, "idea-opus", { findings: ["large"] }, "test");
    runner.end("s1", 0);
    await until(() => again.store.routines.get(routine.id)?.status === "done", "done");
    expect(runner.started).toHaveLength(3);
    expect(again.store.routines.get(routine.id)?.data).toEqual({ ideas: ["opus:large", "sonnet:none", "haiku:"] });
    expect(reports(again)).toEqual({
      opus: { status: "received", signal: "idea-opus", value: { findings: ["large"] } },
      sonnet: { status: "missing" }, haiku: { status: "received", signal: "idea-haiku", value: { findings: [] } },
    });
  });

  it("refuses two turns on one signal", async () => {
    const ctx = { wait: { signal: () => Promise.resolve() } } as never;
    await expect(agentTurns(ctx, [{ profile: "p", mode: "batch", description: "a", schema: answer }, { profile: "p", mode: "batch", description: "b", schema: answer }])).rejects.toThrow(/its own/);
  });
});
