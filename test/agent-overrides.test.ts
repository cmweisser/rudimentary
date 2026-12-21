import { afterEach, describe, expect, it } from "vitest";
import { defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { applyOverride, mergeChoices, overrideFor } from "../src/core/overrides.ts";
import type { AgentChoices } from "../src/ports/runner.ts";
import { familyOf } from "../src/adapters/local/runner.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

const CHOICES: AgentChoices = {
  harnesses: [
    { name: "claude", models: ["default", "opus", "sonnet"] },
    { name: "pi", models: ["default", "gpt-6.2-sol", "gpt-6-luna"] },
  ],
  profiles: [
    { name: "claude-sandbox", harness: "claude", family: "sandbox" },
    { name: "pi-sandbox", harness: "pi", family: "sandbox" },
    { name: "claude-research", harness: "claude", family: "research" },
    { name: "pi-research", harness: "pi", family: "research" },
    { name: "pi-ledger", harness: "pi", family: "ledger" },
  ],
};

/** A fake runner that offers the choices above. */
class ChoosingRunner extends FakeRunner {
  choices(): AgentChoices {
    return CHOICES;
  }
}

describe("applying an override", () => {
  it("switches harness within the profile's family, and runs the override's model", () => {
    expect(applyOverride({ harness: "pi", model: "gpt-6-luna" }, { profile: "claude-research", model: "sonnet" }, CHOICES, null)).toEqual({ profile: "pi-research", model: "gpt-6-luna" });
    expect(applyOverride({ harness: "claude", model: "opus" }, { profile: "claude-sandbox", model: "sonnet" }, CHOICES, null)).toEqual({ profile: "claude-sandbox", model: "opus" });
    // "default": the harness's own model.
    expect(applyOverride({ harness: "claude", model: "default" }, { profile: "pi-sandbox", model: "gpt-6.2-sol" }, CHOICES, null)).toEqual({ profile: "claude-sandbox", model: undefined });
  });

  it("does not apply where it cannot: no profile of the family, an unknown profile, another harness's conversation", () => {
    expect(applyOverride({ harness: "claude", model: "opus" }, { profile: "pi-ledger", model: undefined }, CHOICES, null)).toEqual({ skipped: "no claude profile of the family ledger (for pi-ledger)" });
    expect(applyOverride({ harness: "claude", model: "opus" }, { profile: "claude", model: undefined }, CHOICES, null)).toEqual({ skipped: "its profile claude is not one the runner offers choices for" });
    expect(applyOverride({ harness: "claude", model: "opus" }, { profile: "claude-sandbox", model: undefined }, CHOICES, "pi-sandbox")).toEqual({ skipped: "it continues a pi conversation, which cannot move to claude" });
    // The same harness: a continued conversation takes the model.
    expect(applyOverride({ harness: "pi", model: "gpt-6-luna" }, { profile: "claude-sandbox", model: undefined }, CHOICES, "pi-sandbox")).toEqual({ profile: "pi-sandbox", model: "gpt-6-luna" });
  });

  it("finds the most specific override", () => {
    const o = { "*": { harness: "claude", model: "opus" }, "plan.maker": { harness: "pi", model: "gpt-6-luna" }, "lane/research.maker": { harness: "pi", model: "default" } };
    expect(overrideFor(o, "wf", "plan", "maker")?.key).toBe("plan.maker");
    expect(overrideFor(o, "wf", "plan", "checker")?.key).toBe("*");
    expect(overrideFor(o, "lane", "research", "maker")?.key).toBe("lane/research.maker");
    expect(overrideFor(o, "wf", "plan", undefined)?.key).toBe("*");
    expect(overrideFor({}, "wf", "plan", "maker")).toBeNull();
  });

  it("names a profile's family after it without the harness, and merges runners' choices", () => {
    expect(familyOf("pi-research", "pi")).toBe("research");
    expect(familyOf("research", "pi")).toBe("research");
    const merged = mergeChoices([CHOICES, { harnesses: [{ name: "claude", models: ["haiku"] }], profiles: [] }]);
    expect(merged.harnesses.find((h) => h.name === "claude")?.models).toEqual(["default", "opus", "sonnet", "haiku"]);
  });
});

const lane = defineWorkflow({
  name: "lane",
  input: z.object({}),
  initial: "research",
  states: {
    research: {
      agents: [{ role: "researcher", profile: "pi-research", model: "gpt-6.2-sol" }],
      next: ["done"],
      async run(ctx) {
        await ctx.agent.run({ profile: "pi-research", model: "gpt-6.2-sol", mode: "batch", description: "research", prompt: "find" });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

const wf = defineWorkflow({
  name: "work",
  input: z.object({}),
  data: z.object({ coder: z.string().default("") }),
  initial: "code",
  states: {
    code: {
      agents: [
        { role: "coder", profile: "pi-sandbox", model: "gpt-6.2-sol" },
        { role: "checker", profile: "claude-sandbox", model: "opus" },
      ],
      next: ["turn"],
      async run(ctx) {
        const coder = await ctx.agent.start({ profile: "pi-sandbox", model: "gpt-6.2-sol", mode: "batch", description: "code", prompt: "build", slot: "coder" });
        await ctx.wait.session(coder);
        await ctx.patch({ coder });
        await ctx.agent.run({ profile: "claude-sandbox", model: "opus", mode: "batch", description: "check", prompt: "judge", slot: "checker" });
        return "turn";
      },
    },
    turn: {
      agents: [{ role: "coder", profile: "pi-sandbox", model: "gpt-6.2-sol", continues: "the coder" }],
      next: ["lanes"],
      async run(ctx) {
        await ctx.agent.run({ profile: "pi-sandbox", mode: "batch", description: "turn", prompt: "again", resume: ctx.data.coder });
        return "lanes";
      },
    },
    lanes: {
      children: ["lane"],
      next: ["done"],
      async run(ctx) {
        const id = await ctx.routines.start(lane, { input: {}, owned: true });
        await ctx.wait.routine(id);
        return "done";
      },
    },
    done: { terminal: true },
  },
});

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

describe("a routine's agent overrides", () => {
  function boot() {
    const runner = new ChoosingRunner();
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf, lane] })], defaultRunner: "fake" }), { adapters: { runners: [runner] }, sessionPollMs: 20 });
    open.push(rt);
    rt.start();
    return { rt, runner };
  }
  const end = async (runner: FakeRunner, n: number) => {
    await until(() => runner.started.length >= n, `session ${String(n)}`);
    runner.end(`s${String(n)}`);
  };

  it("are checked at start: an agent the workflow does not have, a harness or model not offered", () => {
    const { rt } = boot();
    expect(() => rt.engine.start("work", { input: {} }, "test", { agents: { "code.nobody": { harness: "pi", model: "default" } } })).toThrow(/no agent code.nobody/);
    expect(() => rt.engine.start("work", { input: {} }, "test", { agents: { "*": { harness: "gemini", model: "x" } } })).toThrow(/no harness gemini/);
    expect(() => rt.engine.start("work", { input: {} }, "test", { agents: { "*": { harness: "pi", model: "gpt-9" } } })).toThrow(/offers no model gpt-9/);
    // A lane's agent is named with its workflow.
    expect(rt.engine.agentChoices("work").slots.map((s) => s.key)).toEqual(["code.coder", "code.checker", "turn.coder", "lane/research.researcher"]);
  });

  it("apply to agents started after them; a continued conversation keeps its harness; children inherit them", async () => {
    const { rt, runner } = boot();
    const { routine } = rt.engine.start("work", { input: {} }, "test", { agents: { "code.coder": { harness: "pi", model: "gpt-6-luna" } } });
    await end(runner, 1);
    // Changed while the coder ran: the checker, still to start, takes it.
    rt.engine.setAgentOverrides(routine.id, { "*": { harness: "claude", model: "opus" }, "code.checker": { harness: "pi", model: "gpt-6-luna" }, "lane/research.researcher": { harness: "claude", model: "default" } }, "test");
    await end(runner, 2);
    await end(runner, 3);
    await end(runner, 4);
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    expect(runner.started.map((s) => [s.description, s.profile, s.model ?? null])).toEqual([
      ["code", "pi-sandbox", "gpt-6-luna"],
      ["check", "pi-sandbox", "gpt-6-luna"],
      // The coder's pi conversation cannot move to claude: as it was.
      ["turn", "pi-sandbox", null],
      ["research", "claude-research", null],
    ]);
    const tags = rt.store.sessions.list({ routineId: routine.id }).sort((a, b) => a.startedAt - b.startedAt).map((s) => s.tags["override"] ?? null);
    expect(tags).toEqual(["pi/gpt-6-luna", "pi/gpt-6-luna", null]);
    const log = rt.store.history.list(routine.id, 100).map((h) => h.message);
    expect(log).toContain("turn: override claude/opus (every agent) not applied: it continues a pi conversation, which cannot move to claude");
    expect(log.some((m) => m.startsWith("agents from now on: * → claude/opus"))).toBe(true);
    expect(() => rt.engine.setAgentOverrides(routine.id, {}, "test")).toThrow(/routine is done/);
  });
});
