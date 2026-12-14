import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { defineConfig, defineModule, defineTopic, defineWorkflow, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
type Workflow = NonNullable<Parameters<typeof defineModule>[0]["workflows"]>[number];
const open = new Set<Rt>();
const dirs: string[] = [];
const resume = defineTopic({ name: "resume", schema: z.object({}) });

function directory(): string {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
}

function makeRuntime(wf: Workflow, options: Parameters<typeof runtime>[1] = {}): Rt {
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "test", workflows: [wf], topics: [resume] })] }), options);
  open.add(rt);
  return rt;
}

async function close(rt: Rt): Promise<void> {
  await rt.stop();
  open.delete(rt);
}

afterEach(async () => {
  for (const rt of open) await close(rt);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function start(rt: Rt, wf: Workflow): string {
  rt.start();
  return rt.engine.start(wf.name, { input: {} }, "test").routine.id;
}

function waitAt(rt: Rt, id: string, key: string, status = "pending") {
  return until(() => {
    const row = rt.store.waits.byKey(id, 1, key);
    return row?.status === status && row;
  }, `${status} ${key}`);
}

function finished(rt: Rt, id: string) {
  return until(() => {
    const r = rt.store.routines.get(id);
    return r && r.status !== "active" && r;
  }, "routine finished");
}

function seedLegacy(rt: Rt, workflow: Workflow): string {
  const id = "old-routine";
  rt.store.routines.insert({
    id, workflow: workflow.name, key: null, title: "Legacy routine", status: "active", state: "run", visit: 1,
    input: {}, data: {}, progress: null, attempts: 0, error: null, priority: 0, space: null, parentId: null,
    control: { step: false, breakpoints: [] }, createdAt: 1, updatedAt: 1,
  });
  rt.store.journal.put({ routineId: id, visit: 1, key: "run/0:step:a", result: "recorded", at: 1 });
  return id;
}

function legacyWorkflow(effect: () => void) {
  return defineWorkflow({
    name: "legacy", input: z.object({}), initial: "run",
    states: {
      run: { next: ["done"], async run(ctx) {
        expect(await ctx.step("a", () => { effect(); return "new"; })).toBe("recorded");
        return "done";
      } },
      done: { terminal: true },
    },
  });
}

describe("replay", () => {
  it("an unchanged workflow replays every phase after a restart", async () => {
    const dataDir = directory();
    const runner = new FakeRunner();
    let now = Date.now();
    const options = { dataDir, adapters: { clock: { now: () => now }, runners: [runner] } };
    const effects = { enter: 0, run: 0, exit: 0 };
    const wf = defineWorkflow({
      name: "all-phases", input: z.object({}), initial: "run",
      states: {
        run: {
          next: ["done"],
          async onEnter(ctx) { await ctx.step("enter", () => ++effects.enter); },
          async run(ctx) {
            await ctx.step("run", () => ++effects.run);
            await ctx.agent.start({ profile: "claude", mode: "batch", description: "inspect" });
            await ctx.wait.sleep("1s");
            return "done";
          },
          async onExit(ctx) {
            await ctx.step("exit", () => ++effects.exit);
            await ctx.wait.event("resume");
          },
        },
        done: { terminal: true },
      },
    });
    const first = makeRuntime(wf, options);
    const id = start(first, wf);
    await waitAt(first, id, "run/2:wait:sleep");
    await close(first);

    const second = makeRuntime(wf, options);
    expect(second.start().recovered).toBe(1);
    now += 1_000;
    await waitAt(second, id, "exit/1:wait:resume");
    await close(second);

    const third = makeRuntime(wf, options);
    expect(third.start().recovered).toBe(1);
    third.bus.publish("resume", {}, "test");
    expect(await finished(third, id)).toMatchObject({ status: "done", error: null });
    expect(effects).toEqual({ enter: 1, run: 1, exit: 1 });
    expect(runner.started).toHaveLength(1);
  });

  it("two steps with the same name keep their own results, in order", async () => {
    const dataDir = directory();
    const effects: string[] = [];
    const results: string[][] = [];
    const wf = defineWorkflow({
      name: "same-name", input: z.object({}), initial: "run",
      states: {
        run: { next: ["done"], async run(ctx) {
          const a = await ctx.step("checks", () => { effects.push("first"); return "first"; });
          const b = await ctx.step("checks", () => { effects.push("second"); return "second"; });
          results.push([a, b]);
          await ctx.wait.event("resume");
          return "done";
        } },
        done: { terminal: true },
      },
    });
    const first = makeRuntime(wf, { dataDir });
    const id = start(first, wf);
    await waitAt(first, id, "run/2:wait:resume");
    await close(first);
    const second = makeRuntime(wf, { dataDir });
    second.start();
    second.bus.publish("resume", {}, "test");
    expect((await finished(second, id)).status).toBe("done");
    expect(effects).toEqual(["first", "second"]);
    expect(results).toEqual([["first", "second"], ["first", "second"]]);
  });

  it("journal keys keep their shape", async () => {
    const wf = defineWorkflow({
      name: "keys", input: z.object({}), initial: "run",
      states: { run: { async run(ctx) {
        await ctx.step("a", () => "a result");
        await ctx.agent.start({ profile: "claude", mode: "batch", description: "inspect:/files" });
        await ctx.wait.event("resume");
        return "run";
      } } },
    });
    const rt = makeRuntime(wf);
    const id = start(rt, wf);
    await waitAt(rt, id, "run/2:wait:resume");
    const rows = rt.store.journal.list(id, 1).filter((j) => !j.key.startsWith("__"));
    expect(rows.map((j) => j.key).sort()).toEqual(["run/0:step:a", "run/1:step:agent:inspect:/files", "run/1:step:agent:inspect:/files/id"]);
    expect(rows.find((j) => j.key === "run/1:step:agent:inspect:/files")?.result).toBe(rt.store.sessions.list({ routineId: id })[0]?.id);
  });

  it("a visit written before this change replays without a check", async () => {
    let effects = 0;
    const wf = legacyWorkflow(() => { effects++; });
    const rt = makeRuntime(wf);
    const id = seedLegacy(rt, wf);
    expect(rt.store.journal.list(id, 1).map((j) => j.key)).toEqual(["run/0:step:a"]);
    expect(rt.start().recovered).toBe(1);
    expect(await finished(rt, id)).toMatchObject({ status: "done", error: null });
    expect(effects).toBe(0);
  });

  it("the routine detail does not list engine bookkeeping", async () => {
    const wf = legacyWorkflow(() => undefined);
    const rt = makeRuntime(wf);
    const id = seedLegacy(rt, wf);
    rt.start();
    expect((await finished(rt, id)).status).toBe("done");
    expect(rt.store.journal.get(id, 1, "__run")).toBeDefined();
    expect(rt.queries.visits(id)?.[0]?.journal.map((j) => j.key)).toEqual(["run/0:step:a"]);
    expect(rt.queries.routine(id)?.journal).toEqual([]);
  });
});

describe("nondeterminism", () => {
  it("a step that threw and was caught, then succeeds on replay, does not fail", async () => {
    const dataDir = directory();
    let healthy = false;
    let merges = 0;
    const wf = defineWorkflow({
      name: "merge", input: z.object({}), initial: "run",
      states: {
        run: { next: ["pr", "done"], async run(ctx) {
          try {
            await ctx.step("merge", () => {
              merges++;
              if (!healthy) throw new Error("merge conflict");
            });
          } catch {
            await ctx.notify("merge conflict");
            await ctx.wait.event("resume");
            return ctx.go("pr");
          }
          await ctx.step("merged", () => null);
          return ctx.go("done");
        } },
        pr: { terminal: true },
        done: { terminal: true },
      },
    });
    const first = makeRuntime(wf, { dataDir });
    const id = start(first, wf);
    await waitAt(first, id, "run/2:wait:resume");
    await close(first);
    healthy = true;
    const second = makeRuntime(wf, { dataDir });
    second.start();
    expect(await finished(second, id)).toMatchObject({ status: "done", state: "done", error: null });
    expect(merges).toBe(2);
  });
});
