import { describe, expect, it } from "vitest";
import { clean, eventExample, exploreFromStart, exploreState, formatReport } from "../src/app/explore.ts";
import { exitCoverage, FakeExec, FakeRunner, scenario, testRuntime } from "../src/app/testing.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import { agentTurn, blocks, defineConfig, defineModule, defineTopic, defineWorkflow, z } from "../src/sdk/index.ts";

const input = z.object({ subject: z.string() });
const data = z.object({ subject: z.string().default("") });
const moved = defineTopic({ name: "example.moved", schema: input });
const topics = defineModule({ name: "example-events", topics: [moved] });
const b = blocks<"prepare" | "review" | "post" | "restart", z.infer<typeof input>, z.infer<typeof data>>();
const flow = defineWorkflow({
  name: "review-example", input, data, initial: "prepare",
  states: {
    prepare: b.state({
      contract: { reads: ["input.subject"], writes: ["subject"], exits: { ready: { to: "review", label: "Prepared" } } },
      async run(ctx) {
        await ctx.patch({ subject: ctx.input.subject });
        return ctx.exit("ready");
      },
    }),
    review: b.state({
      contract: {
        reads: ["data.subject"], requires: z.object({ subject: z.string().min(1) }),
        exits: { accepted: { to: "post", label: "Accepted" }, moved: { to: "restart", label: "Subject moved" } },
      },
      async run(ctx) {
        const what = await Promise.race([
          ctx.wait.input({ title: "Review", schema: z.object({ note: z.string() }) }).then(() => "accepted" as const),
          ctx.wait.event(moved, { where: { subject: ctx.data.subject } }).then(() => "moved" as const),
        ]);
        return ctx.exit(what);
      },
    }),
    post: { terminal: true },
    restart: { terminal: true },
  },
});
const installed = defineModule({ name: "example", workflows: [flow] });
const erased = flow as unknown as AnyWorkflow;
const config = defineConfig({ modules: [topics, installed], spaces: [{ name: "one" }, { name: "other" }] });

describe("scenarios and exploration share evidence from recorded transitions", () => {
  it("a typed event cancels an open form, and its move is a coverage witness", async () => {
    const rt = testRuntime(config, { adapters: { exec: new FakeExec(undefined, { strict: true }) } });
    try {
      rt.start();
      const s = scenario(rt, "a newer version arrived");
      const r = s.start(flow, { subject: "draft" }, { space: "one" });
      const form = await s.attention(r.id, "input");
      await s.eventWait(r.id, moved);
      s.publish(moved, { subject: "draft" }, { space: "one" });
      await s.transition(r.id, { from: "review", exit: "moved", to: "restart" });
      expect(() => s.answer(form, { values: { note: "stale" } })).toThrow(/dismissed/);
      const coverage = exitCoverage(flow, s.witnesses(r.id));
      expect(coverage.covered).toContainEqual({ from: "review", exit: "moved", to: "restart", sources: ["a newer version arrived"] });
      expect(coverage.missing).toEqual([{ from: "review", exit: "accepted", to: "post" }]);
      expect(exitCoverage(flow, s.witnesses(r.id).map((w) => ({ ...w, exit: null }))).covered).toEqual([]);
    } finally {
      await rt.stop();
    }
  });

  it("explores the race from a real start with data written by the preceding state", async () => {
    const report = await exploreFromStart(flow, { subject: "draft" }, { config, space: "one", events: [
      eventExample(moved, { subject: "draft" }, { label: "new version" }),
      eventExample(moved, { subject: "someone else's draft" }),
      eventExample(moved, { subject: "draft" }, { space: "other", label: "wrong space" }),
    ] });
    expect(report.failures).toEqual([]);
    expect(report.incomplete).toBe(false);
    expect(report.truncated).toBe(0);
    expect(report.coverage.missing).toEqual([]);
    expect(report.paths.map((p) => p.outcome)).toEqual([
      { kind: "finished", state: "post", status: "done" },
      { kind: "finished", state: "restart", status: "done" },
    ]);
  });

  it("does not claim a bounded search is clean or suppress a missing exit", async () => {
    const report = await exploreState(erased, "review", { config, events: [eventExample(moved, { subject: "draft" })],
      entries: { review: [{ data: { subject: "draft" } }] }, maxPaths: 1 });
    expect(report.failures).toEqual([]);
    expect(report.incomplete).toBe(true);
    expect(report.unreached).toEqual(["moved"]);
    expect(clean([report])).toBe(false);
    expect(clean([{ ...report, unreached: [] }])).toBe(false);
    expect(clean([{ ...report, unreached: [], incomplete: false, truncated: 1 }])).toBe(false);
    expect(formatReport([report])).toContain('exit "moved" has no witness within the search budget');
  });

  it("stops a loop that moves without waiting, without calling it a completed path", async () => {
    const loop = blocks<"again", object, object>();
    const looping = defineWorkflow({
      name: "auto-loop", input: z.object({}), initial: "again",
      states: { again: loop.state({ contract: { exits: { repeat: { to: "again", label: "Repeat" } } }, run: (ctx) => ctx.exit("repeat") }) },
    });
    const report = await exploreFromStart(looping, {}, { maxTransitions: 3 });
    expect(report.failures).toEqual([]);
    expect(report.truncated).toBe(1);
    expect(report.paths[0]?.transitions).toHaveLength(3);
    const isolated = await exploreState(looping as unknown as AnyWorkflow, "again");
    expect(clean([isolated])).toBe(true);
    expect(isolated.taken).toEqual({ repeat: 1 });
    expect(isolated.paths[0]?.transitions).toHaveLength(1);
  });

  it("fails a strict exploration path on an unanswered command, even when the flow catches the exception", async () => {
    const commands = blocks<"exec" | "done", object, object>();
    const w = defineWorkflow({ name: "strict-exec", input: z.object({}), initial: "exec", states: {
      exec: commands.state({
        contract: { exits: { done: { to: "done", label: "Done" } } },
        async run(ctx) {
          await ctx.exec("example-command", ["status"]).catch(() => undefined);
          return ctx.exit("done");
        },
      }),
      done: { terminal: true },
    } });
    const report = await exploreFromStart(w, {}, { strictExec: true });
    expect(report.failures[0]?.outcome).toEqual({ kind: "error", message: 'no fake answer for example-command ["status"]' });
  });
});

describe("scenario agents and signals", () => {
  const Turn = z.object({ n: z.number() });
  const agents = defineWorkflow({
    name: "agent-scenario", input: z.object({}), data: z.object({ n: z.number().default(0) }), initial: "work",
    states: {
      // One declared agent: its turn carries the slot without saying so; its signal is named per round.
      work: {
        next: ["review"], agents: [{ role: "coder", profile: "p" }],
        async run(ctx) {
          const r = await agentTurn(ctx, { profile: "p", mode: "batch", description: "coder turn 1", prompt: "go", signal: "coder-1", schema: Turn, crashRetry: false, settle: "1s" });
          await ctx.patch({ n: r.value?.n ?? -1 });
          return ctx.go("review");
        },
      },
      // No declared agent: found by its description.
      review: {
        next: ["done"],
        async run(ctx) {
          await agentTurn(ctx, { profile: "p", mode: "batch", description: "second opinion", prompt: "read", signal: "opinion", schema: z.object({}), crashRetry: false, settle: "1s" });
          return ctx.go("done");
        },
      },
      done: { terminal: true },
    },
  });
  const agentConfig = defineConfig({ modules: [defineModule({ name: "agents", workflows: [agents] })] });

  it("finds a session by slot, description or predicate, never one already ended; a signal goes by name", async () => {
    const runner = new FakeRunner();
    const rt = testRuntime(agentConfig, { adapters: { runners: [runner] } });
    try {
      rt.start();
      const run = scenario(rt, "agents", { timeoutMs: 1000 });
      const r = run.start(agents, {});
      const coder = await run.agent(r.id, "coder");
      expect(coder.tags["slot"]).toBe("coder");
      expect((await run.agent(r.id, "turn 1")).id).toBe(coder.id);
      expect(() => run.signal(r.id, "coder-1", { n: "one" })).toThrow();
      run.signal(r.id, "coder-1", { n: 2 });
      runner.end("s1");
      // Ended by the test: no longer an agent of the routine, even before the engine polled it.
      expect(rt.store.sessions.get(coder.id)?.status).not.toBe("ended");
      await expect(scenario(rt, "ended", { timeoutMs: 0 }).agent(r.id, "coder")).rejects.toThrow(/timed out/);
      const opinion = await run.agent(r.id, (s) => s.description === "second opinion");
      expect(opinion.tags["slot"]).toBeUndefined();
      expect((await run.agent(r.id, "opinion")).id).toBe(opinion.id);
      run.signal(r.id, "opinion", {});
      runner.end("s2");
      await run.transition(r.id, { from: "review", to: "done" });
      expect(rt.store.routines.get(r.id)?.data).toMatchObject({ n: 2 });
    } finally {
      await rt.stop();
    }
  });
});
