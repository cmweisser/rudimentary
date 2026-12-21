import { afterEach, describe, expect, it } from "vitest";
import { agentManifest, blocks, critiqueLoop, defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { describeWorkflow } from "../src/core/queries.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

describe("declared agents", () => {
  it("a loop declares a side given as a plain role, and merges what it declares for one given as a function", () => {
    const st = critiqueLoop({
      name: "plan",
      maxRounds: 2,
      roles: { maker: "planner", checker: "reviewer" },
      maker: { profile: "claude-sandbox", model: "sonnet", prompt: () => "plan it" },
      checker: () => ({ profile: "claude-sandbox", model: "opus", prompt: () => "check it" }),
      agents: [{ role: "checker", profile: "claude-sandbox", model: "opus", templates: ["plan-check"] }],
      on: { approve: "done", reject: "done", stalled: "done" },
    });
    expect(st.agents).toEqual([
      { role: "maker", label: "planner", profile: "claude-sandbox", model: "sonnet" },
      { role: "checker", label: "reviewer", profile: "claude-sandbox", model: "opus", templates: ["plan-check"] },
    ]);
    expect(() =>
      critiqueLoop({ name: "x", maxRounds: 1, maker: { profile: "p", prompt: () => "" }, checker: { profile: "p", prompt: () => "" }, agents: [{ role: "coder", profile: "p" }], on: { approve: "a", reject: "a", stalled: "a" } }),
    ).toThrow(/"maker" and "checker", not coder/);
  });

  it("an agent step declares only its own role; a state declares a role once", () => {
    type S = "ask" | "done";
    const b = blocks<S, Record<string, never>, Record<string, never>>();
    const step = (role: string) =>
      b.agentStep({
        role: "researcher",
        agents: [{ role, profile: "pi" }],
        output: z.object({}),
        contract: { exits: { ok: { to: "done", label: "done" } } },
        agent: () => ({ profile: "pi", mode: "batch", prompt: "go" }),
        then: () => ({ exit: "ok" }),
      });
    expect(step("researcher").agents).toEqual([{ role: "researcher", profile: "pi" }]);
    expect(() => step("auditor")).toThrow(/declares auditor/);
    expect(() =>
      defineWorkflow({
        name: "twice",
        input: z.object({}),
        initial: "a",
        states: { a: { agents: [{ role: "x", profile: "p" }, { role: "x", profile: "q" }], next: ["b"], run: () => "b" }, b: { terminal: true } },
      }),
    ).toThrow(/declares agent x twice/);
  });

  it("serves the declarations with the model as its id, and tags each session with its slot", async () => {
    const wf = defineWorkflow({
      name: "slots",
      input: z.object({}),
      initial: "one",
      states: {
        one: {
          agents: [{ role: "coder", profile: "pi", model: { id: "big", fallback: ["small"] }, templates: ["implement"] }],
          next: ["two"],
          async run(ctx) {
            await ctx.agent.run({ profile: "pi", mode: "batch", description: "code", prompt: "build it" });
            return "two";
          },
        },
        two: {
          agents: [
            { role: "a", profile: "pi" },
            { role: "b", profile: "claude", does: "checks" },
          ],
          next: ["done"],
          async run(ctx) {
            await ctx.agent.run({ profile: "claude", mode: "batch", description: "check", prompt: "judge it", slot: "b" });
            await ctx.agent.run({ profile: "pi", mode: "batch", description: "other", prompt: "?" });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    expect(describeWorkflow(wf as unknown as AnyWorkflow).states.find((s) => s.name === "one")?.agents).toEqual([
      { role: "coder", label: null, profile: "pi", model: "big", fallback: ["small"], templates: ["implement"], does: null, continues: null },
    ]);
    expect(agentManifest({ role: "b", profile: "claude", does: "checks" })).toMatchObject({ model: null, fallback: [], does: "checks" });

    const runner = new FakeRunner();
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], defaultRunner: "fake" }), { adapters: { runners: [runner] }, sessionPollMs: 20 });
    open.push(rt);
    rt.start();
    const { routine } = rt.engine.start("slots", { input: {} }, "test");
    for (let i = 1; i <= 3; i++) {
      await until(() => runner.started.length === i, `session ${String(i)}`);
      runner.end(`s${String(i)}`);
    }
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    const tags = rt.store.sessions.list({ routineId: routine.id }).sort((x, y) => x.startedAt - y.startedAt || x.visit - y.visit).map((s) => [s.description, s.tags["slot"] ?? null]);
    // One declared: every session is that one. Several: only the ones that say.
    expect(tags).toEqual([
      ["code", "coder"],
      ["check", "b"],
      ["other", null],
    ]);
  });
});
