import { afterEach, describe, expect, it } from "vitest";
import { defineConfig, defineModule, defineWorkflow, renderPrompt, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

describe("renderPrompt", () => {
  it("fills placeholders and sections, and refuses what it has no value for", () => {
    const t = "Round {{round}} of {{max}}.{{#final}} Final: approve or reject.{{/final}}{{^final}} You may ask for changes.{{/final}} {{note}}";
    expect(renderPrompt(t, { round: 3, max: 3, final: true, note: null })).toBe("Round 3 of 3. Final: approve or reject. ");
    expect(renderPrompt(t, { round: 1, max: 3, final: false, note: "Go." })).toBe("Round 1 of 3. You may ask for changes. Go.");
    expect(() => renderPrompt("{{nmae}}", { name: "x" })).toThrow(/no value for \{\{nmae\}\}/);
    expect(() => renderPrompt("{{#final}}x", { final: true })).toThrow(/not closed/);
    expect(() => renderPrompt("{{#x}}a{{/x}}", {})).toThrow(/no value/);
  });
});

const wf = defineWorkflow({
  name: "look-back",
  input: z.object({}),
  data: z.object({ makers: z.array(z.string()).default([]), text: z.string().default(""), other: z.string().default("") }),
  initial: "work",
  states: {
    work: {
      next: ["learn"],
      async run(ctx) {
        await ctx.agent.run({ profile: "pi", mode: "batch", description: "code", prompt: "build it", tags: { loop: "a", role: "maker" } });
        await ctx.agent.run({ profile: "claude", mode: "batch", description: "check", prompt: "judge it", tags: { loop: "a", role: "checker" } });
        return "learn";
      },
    },
    learn: {
      next: ["done"],
      async run(ctx) {
        const makers = await ctx.sessions.list({ tags: { role: "maker" } });
        const all = await ctx.sessions.list({ tags: { loop: "a" } });
        const text = await ctx.sessions.transcript(makers[0]?.id ?? "");
        const other = await ctx.sessions.get("not-mine");
        await ctx.patch({ makers: makers.map((s) => `${s.description}:${s.profile}:${s.visit}`), text: `${String(all.length)}|${text ?? ""}`, other: other === null ? "none" : "found" });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

describe("ctx.sessions", () => {
  it("lists this routine's sessions by tag and reads their transcripts", async () => {
    const runner = new FakeRunner();
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
    open.push(rt);
    rt.start();
    const { routine } = rt.engine.start("look-back", { input: {} }, "test");
    await until(() => runner.started.length === 1, "maker");
    runner.say("s1", "done, but the tests are slow");
    runner.end("s1");
    await until(() => runner.started.length === 2, "checker");
    runner.end("s2");
    const r = await until(() => (rt.store.routines.get(routine.id)?.status === "done" ? rt.store.routines.get(routine.id) : undefined), "done");
    expect(r.data).toMatchObject({ makers: ["code:pi:1"], other: "none" });
    expect((r.data as { text: string }).text).toBe("2|> build it\ndone, but the tests are slow\n");
  });
});

describe("ctx.progress", () => {
  it("shows where a state is, and is cleared when the routine moves", async () => {
    const steps = defineWorkflow({
      name: "progressing",
      input: z.object({}),
      initial: "loop",
      states: {
        loop: {
          next: ["done"],
          async run(ctx) {
            await ctx.progress({ label: "cheap", round: 1, of: 3, phase: "coding" });
            await ctx.wait.signal("go");
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [steps] })] }));
    open.push(rt);
    rt.start();
    const { routine } = rt.engine.start("progressing", { input: {} }, "test");
    await until(() => rt.store.routines.get(routine.id)?.progress !== null, "progress");
    expect(rt.store.routines.get(routine.id)?.progress).toEqual({ label: "cheap", round: 1, of: 3, phase: "coding" });
    rt.engine.signal(routine.id, "go", {}, "test");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    expect(rt.store.routines.get(routine.id)?.progress).toBeNull();
  });
});
