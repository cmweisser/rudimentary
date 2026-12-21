import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineConfig, defineModule, defineTopic, defineWorkflow, type StateContext, type WorkflowDef, z } from "../src/sdk/index.ts";
import { isRecord, type Json } from "../src/core/json.ts";
import { fingerprintOf } from "../src/core/replay.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
type Workflow = NonNullable<Parameters<typeof defineModule>[0]["workflows"]>[number];
const open = new Set<Rt>();
const dirs: string[] = [];
const resume = defineTopic({ name: "resume", schema: z.object({}) });
const sig = defineTopic({ name: "sig", schema: z.object({}) });

function directory(): string {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
}

function makeRuntime(wf: Workflow, options: Parameters<typeof runtime>[1] = {}): Rt {
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "test", workflows: [wf], topics: [resume, sig] })] }), options);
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
    control: { step: false, breakpoints: [] }, agentOverrides: {}, createdAt: 1, updatedAt: 1,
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
    const rt = makeRuntime(original);
    const id = start(rt, original);
    await waitAt(rt, id, "run/1:wait:resume");
    expect(rt.store.journal.get(id, 1, "__enter")).toBeDefined();
    expect(rt.queries.visits(id)?.[0]?.journal.map((j) => j.key)).toEqual(["run/0:step:a"]);
    expect(rt.queries.routine(id)?.journal.map((j) => j.key)).toEqual(["run/0:step:a"]);
  });
});

type RunCtx = StateContext<"run" | "x", unknown, unknown>;

function runWorkflow(run: (ctx: RunCtx) => Promise<"x" | ReturnType<RunCtx["go"]>>, version = "1", retry?: { max: number; backoff: number }) {
  return defineWorkflow({
    name: "changed", version, input: z.object({}), initial: "run",
    states: { run: { next: ["x"], run, ...(retry ? { retry } : {}) }, x: { terminal: true } },
  });
}

async function restart(before: Workflow, after: Workflow, waitKey: string) {
  const dataDir = directory();
  const first = makeRuntime(before, { dataDir });
  const id = start(first, before);
  await waitAt(first, id, waitKey);
  await close(first);
  const rt = makeRuntime(after, { dataDir });
  expect(rt.start().recovered).toBe(1);
  return { rt, id };
}

async function parkedOrFinished(rt: Rt, id: string, key: string) {
  return until(() => {
    const r = rt.store.routines.get(id);
    return r && (r.status !== "active" || rt.store.waits.byKey(id, 1, key)?.status === "pending") && r;
  }, `replayed to ${key} or finished`);
}

const original = runWorkflow(async (ctx) => {
  await ctx.step("a", () => "a result");
  await ctx.wait.event("resume");
  return "x";
});

const versionKey = "__version";
const hexFingerprint = /^[0-9a-f]{16}$/;

function expectVersion<S extends string, I, D>(result: Json | undefined, wf: WorkflowDef<S, I, D>): void {
  expect(result).toEqual({ declared: wf.version, fingerprint: fingerprintOf(wf) });
}

/** Snapshot from the entry event, before the next Ctx can supply a missing row. */
function versionsAt(rt: Rt, topic: string, visit: number): (Json | undefined)[] {
  const seen: (Json | undefined)[] = [];
  const publish = rt.bus.publish.bind(rt.bus);
  vi.spyOn(rt.bus, "publish").mockImplementation((eventTopic, payload, ...args) => {
    if (eventTopic === topic && isRecord(payload) && typeof payload["routineId"] === "string") {
      seen.push(rt.store.journal.get(payload["routineId"], visit, versionKey)?.result);
    }
    return publish(eventTopic, payload, ...args);
  });
  return seen;
}

describe("version", () => {
  it("a visit records the declared version and a fingerprint", () => {
    const rt = makeRuntime(original);
    const seen = versionsAt(rt, "routine.started", 1);
    rt.engine.start(original.name, { input: {} }, "test");
    expect(seen).toHaveLength(1);
    expectVersion(seen[0], original);
  });

  it("the next visit records it too", async () => {
    const wf = runWorkflow(() => Promise.resolve("x"), "2");
    const rt = makeRuntime(wf);
    const seen = versionsAt(rt, "routine.transition", 2);
    const id = start(rt, wf);
    expect(await finished(rt, id)).toMatchObject({ status: "done", visit: 2 });
    expect(seen).toHaveLength(1);
    expectVersion(seen[0], wf);
  });

  it("the fingerprint changes when a state body changes and not otherwise", () => {
    const originalHash = fingerprintOf(original);
    expect(originalHash).toMatch(hexFingerprint);
    expect(fingerprintOf({ ...original, states: { x: original.states.x, run: { ...original.states.run } } })).toBe(originalHash);
    expect(fingerprintOf({ ...original, title: "A different title" })).toBe(originalHash);
    const newVersion = { ...original, version: "2" };
    expect(fingerprintOf(newVersion)).not.toBe(originalHash);
    expect(fingerprintOf(runWorkflow(() => Promise.resolve("x")))).not.toBe(originalHash);
    const variants: Record<string, typeof original> = {
      name: { ...original, name: "renamed" },
      initial: { ...original, initial: "x" },
      next: { ...original, states: { ...original.states, run: { ...original.states.run, next: [] } } },
      terminal: { ...original, states: { ...original.states, x: { ...original.states.x, terminal: false } } },
      guard: { ...original, states: { ...original.states, x: { ...original.states.x, guard: () => true } } },
      onEnter: { ...original, states: { ...original.states, x: { ...original.states.x, onEnter: () => undefined } } },
      onExit: { ...original, states: { ...original.states, run: { ...original.states.run, onExit: () => undefined } } },
    };
    for (const [field, changed] of Object.entries(variants)) {
      expect.soft(fingerprintOf(changed), field).not.toBe(originalHash);
    }
  });

  it("a visit begun without a record adopts the current version", async () => {
    const wf = { ...legacyWorkflow(() => undefined), version: "current" };
    const rt = makeRuntime(wf);
    const id = seedLegacy(rt, wf);
    rt.start();
    expect(await finished(rt, id)).toMatchObject({ status: "done", visit: 2 });
    expectVersion(rt.store.journal.get(id, 1, versionKey)?.result, wf);
  });

  it("a version change alone does not stop replay", async () => {
    const newVersion = { ...original, version: "2" };
    const { rt, id } = await restart(original, newVersion, "run/1:wait:resume");
    rt.bus.publish("resume", {}, "test");
    expect(await finished(rt, id)).toMatchObject({ status: "done", error: null });
  });
});

describe("nondeterminism", () => {
  it("a step inserted before an existing one fails the routine", async () => {
    let effects = 0;
    const changed = runWorkflow(async (ctx) => {
      await ctx.step("new", () => ++effects);
      await ctx.step("a", () => ++effects);
      await ctx.wait.event("resume");
      return "x";
    }, "2");
    const { rt, id } = await restart(original, changed, "run/1:wait:resume");
    const r = await parkedOrFinished(rt, id, "run/2:wait:resume");
    expect.soft(effects).toBe(0);
    expect.soft(rt.store.waits.pending({ routineId: id }).map((row) => row.key)).toEqual(["run/1:wait:resume"]);
    expect.soft(r.status).toBe("failed");
    expect(r.error).toMatch(/non-deterministic replay at step run\/0: expected step:a, got step:new/);
  });

  it("a renamed step fails the routine", async () => {
    let effects = 0;
    const changed = runWorkflow(async (ctx) => {
      await ctx.step("a2", () => ++effects);
      await ctx.wait.event("resume");
      return "x";
    });
    const { rt, id } = await restart(original, changed, "run/1:wait:resume");
    const r = await until(() => {
      const current = rt.store.routines.get(id);
      return current && (current.status !== "active" || effects > 0) && current;
    }, "rename detected or effect ran");
    expect.soft(effects).toBe(0);
    expect.soft(r.status).toBe("failed");
    expect(r.error).toMatch(/expected step:a, got step:a2/);
  });

  it("a removed step fails the routine", async () => {
    let secondChecks = 0;
    const before = runWorkflow(async (ctx) => {
      await ctx.step("checks", () => "first");
      await ctx.step("build", () => null);
      await ctx.step("checks", () => ++secondChecks);
      await ctx.wait.event("resume");
      return "x";
    });
    const after = runWorkflow(async (ctx) => {
      await ctx.step("checks", () => "first");
      await ctx.step("checks", () => ++secondChecks);
      await ctx.wait.event("resume");
      return "x";
    });
    const { rt, id } = await restart(before, after, "run/3:wait:resume");
    const r = await parkedOrFinished(rt, id, "run/2:wait:resume");
    expect.soft(secondChecks).toBe(1);
    expect.soft(r.status).toBe("failed");
    expect(r.error).toMatch(/expected step:build, got step:checks/);
  });

  it("a removed last step fails when the phase ends", async () => {
    const changed = runWorkflow(async (ctx) => {
      await ctx.step("a", () => "a result");
      return "x";
    });
    const { rt, id } = await restart(original, changed, "run/1:wait:resume");
    const r = await finished(rt, id);
    expect.soft(r.status).toBe("failed");
    expect.soft(rt.store.journal.get(id, 1, "__run")).toBeUndefined();
    expect(r.error).toMatch(/non-deterministic replay at step run\/1: expected wait:resume, got end of phase/);
  });

  it("an op inserted before a wait does not open a second wait", async () => {
    const before = runWorkflow(async (ctx) => {
      await ctx.wait.event("resume");
      return "x";
    });
    const { rt, id } = await restart(before, original, "run/0:wait:resume");
    const r = await parkedOrFinished(rt, id, "run/1:wait:resume");
    expect.soft(rt.store.waits.pending({ routineId: id }).map((row) => row.key)).toEqual(["run/0:wait:resume"]);
    expect.soft(r.status).toBe("failed");
    expect(r.error).toMatch(/expected wait:resume, got step:a/);
  });

  it("a step cannot replace a wait of the same name", async () => {
    let effects = 0;
    const before = runWorkflow(async (ctx) => {
      await ctx.wait.event("resume");
      return "x";
    });
    const after = runWorkflow(async (ctx) => {
      await ctx.step("resume", () => ++effects);
      return "x";
    });
    const { rt, id } = await restart(before, after, "run/0:wait:resume");
    const r = await finished(rt, id);
    expect.soft(effects).toBe(0);
    expect.soft(r.status).toBe("failed");
    expect(r.error).toContain("non-deterministic replay at step run/0: expected wait:resume, got step:resume");
  });

  it("the failure is not retried", async () => {
    const changed = runWorkflow(async (ctx) => {
      await ctx.step("new", () => null);
      throw new Error("continued after mismatch");
    }, "2", { max: 3, backoff: 1 });
    const { rt, id } = await restart(original, changed, "run/1:wait:resume");
    const r = await finished(rt, id);
    expect.soft(r.attempts).toBe(1);
    expect.soft(rt.store.history.list(id).filter((h) => h.kind === "error")).toHaveLength(1);
    expect.soft(r.status).toBe("failed");
    expect(r.error).toMatch(/expected step:a, got step:new/);
  });

  it("a wrapped replay error still fails with the original mismatch and is not retried", async () => {
    const changed = runWorkflow(async (ctx) => {
      try {
        await ctx.step("new", () => null);
      } catch (e) {
        throw new Error("wrapped", { cause: e });
      }
      return "x";
    }, "2", { max: 3, backoff: 1 });
    const { rt, id } = await restart(original, changed, "run/1:wait:resume");
    const r = await finished(rt, id);
    expect.soft(r).toMatchObject({ status: "failed", attempts: 1 });
    const errors = rt.store.history.list(id).filter((h) => h.kind === "error");
    expect.soft(errors).toHaveLength(1);
    expect.soft(errors[0]?.message).toBe(r.error);
    expect(r.error).toContain("non-deterministic replay at step run/0: expected step:a, got step:new");
  });

  it("a state that catches the error still fails and cannot be retried into the wrong branch", async () => {
    let caught = 0;
    let effects = 0;
    const changed = runWorkflow(async (ctx) => {
      try { await ctx.step("new", () => ++effects); } catch { caught++; }
      try { await ctx.step("a", () => ++effects); } catch { caught++; }
      return ctx.go("x");
    });
    const { rt, id } = await restart(original, changed, "run/1:wait:resume");
    const r = await finished(rt, id);
    expect.soft(caught).toBe(2);
    expect.soft(effects).toBe(0);
    expect.soft(r).toMatchObject({ status: "failed", state: "run" });
    expect.soft(r.error).toContain("expected step:a, got step:new");
    expect.soft(rt.store.journal.get(id, 1, "__run")).toBeUndefined();
    if (r.status !== "failed") return;
    await rt.engine.retry(id, "test");
    expect(await finished(rt, id)).toMatchObject({ status: "failed", state: "run", error: r.error });
    expect(rt.store.history.list(id).some((h) => h.kind === "transition" && h.to === "x")).toBe(false);
    expect(rt.store.journal.get(id, 1, "__run")).toBeUndefined();
  });

  it.each(["enter", "exit"] as const)("a caught error in on%s does not journal the hook", async (phase) => {
    let effects = 0;
    function workflow(hook: (ctx: RunCtx) => Promise<void>) {
      return defineWorkflow({
        name: "hooks", input: z.object({}), initial: "run",
        states: {
          run: { next: ["x"], run: () => "x", [phase === "enter" ? "onEnter" : "onExit"]: hook },
          x: { terminal: true },
        },
      });
    }
    const before = workflow(async (ctx) => {
      await ctx.step("a", () => null);
      await ctx.wait.event("resume");
    });
    const after = workflow(async (ctx) => {
      try { await ctx.step("new", () => ++effects); } catch { /* intentionally swallowed */ }
    });
    const { rt, id } = await restart(before, after, `${phase}/1:wait:resume`);
    const r = await finished(rt, id);
    expect.soft(effects).toBe(0);
    expect.soft(rt.store.journal.get(id, 1, `__${phase}`)).toBeUndefined();
    expect.soft(r.status).toBe("failed");
    expect(r.error).toContain(`at step ${phase}/0: expected step:a, got step:new`);
  });

  it("a terminal state's onEnter that diverges fails, not finishes", async () => {
    function workflow(onEnter: (ctx: StateContext<"x", unknown, unknown>) => Promise<void>) {
      return defineWorkflow({ name: "terminal", input: z.object({}), initial: "x", states: { x: { terminal: true, onEnter } } });
    }
    const before = workflow(async (ctx) => {
      await ctx.step("a", () => null);
      await ctx.wait.event("resume");
    });
    const after = workflow(async (ctx) => {
      try { await ctx.step("new", () => null); } catch { /* intentionally swallowed */ }
    });
    const { rt, id } = await restart(before, after, "enter/1:wait:resume");
    const r = await finished(rt, id);
    expect.soft(r.status).toBe("failed");
    expect.soft(rt.store.journal.get(id, 1, "__enter")).toBeUndefined();
    expect(r.error).toContain("at step enter/0: expected step:a, got step:new");
  });

  const recoveryFlow = runWorkflow(async (ctx) => {
    await ctx.step("new", () => "new result");
    return "x";
  }, "2");

  it("the error names the recorded and the running version", async () => {
    const { rt, id } = await restart(original, recoveryFlow, "run/1:wait:resume");
    const r = await finished(rt, id);
    expect.soft(r.status).toBe("failed");
    expect.soft(r.error).toMatch(/recorded version "1"/);
    expect(r.error).toMatch(/running version "2"/);
  });

  it("the error says how to recover", async () => {
    const { rt, id } = await restart(original, recoveryFlow, "run/1:wait:resume");
    const r = await finished(rt, id);
    expect.soft(r.status).toBe("failed");
    expect.soft(r.error).toContain("Run again from scratch");
    if (r.status !== "failed") return;
    await rt.engine.rerun(id, "test");
    expect(await finished(rt, id)).toMatchObject({ status: "done", visit: 3, error: null });
    expect(rt.store.journal.get(id, 2, "run/0:step:new")?.result).toBe("new result");
  });

  it("records steps and agent starts before their effects, and records waits by position", async () => {
    const seen: unknown[] = [];
    class RecordingRunner extends FakeRunner {
      override start(spec: Parameters<FakeRunner["start"]>[0]) {
        seen.push(rt.store.journal.get(id, 1, "__op/run/1")?.result);
        return super.start(spec);
      }
    }
    const wf = runWorkflow(async (ctx) => {
      await ctx.step("a:/b", () => { seen.push(rt.store.journal.get(ctx.routine.id, 1, "__op/run/0")?.result); });
      await ctx.agent.start({ profile: "claude", mode: "batch", description: "inspect" });
      await ctx.wait.event("resume");
      return "x";
    });
    const rt = makeRuntime(wf, { adapters: { runners: [new RecordingRunner()] } });
    const id = start(rt, wf);
    await waitAt(rt, id, "run/2:wait:resume");
    expect.soft(seen).toEqual([{ op: "step", name: "a:/b" }, { op: "step", name: "agent:inspect" }]);
    expect(rt.store.journal.get(id, 1, "__op/run/2")?.result).toEqual({ op: "wait", name: "resume" });
  });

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

  it("an unfinished agent start can take a different path after it succeeds on replay", async () => {
    const dataDir = directory();
    const spec = { profile: "claude", mode: "batch", description: "inspect" } as const;
    const wf = runWorkflow(async (ctx) => {
      try {
        await ctx.agent.start(spec);
      } catch {
        await ctx.step("no agent", () => null);
        await ctx.wait.event("resume");
        return "x";
      }
      await ctx.step("agent ready", () => "ready");
      return "x";
    });
    const runner = new FakeRunner();
    const startAgent = vi.spyOn(runner, "start").mockRejectedValueOnce(new Error("runner unavailable"));
    const options = { dataDir, adapters: { runners: [runner] } };
    const first = makeRuntime(wf, options);
    const id = start(first, wf);
    await waitAt(first, id, "run/2:wait:resume");
    expect(first.store.journal.get(id, 1, "__op/run/0")?.result).toEqual({ op: "step", name: "agent:inspect" });
    expect(first.store.journal.get(id, 1, "run/0:step:agent:inspect")).toBeUndefined();
    expect(first.store.journal.get(id, 1, "run/1:step:no agent")).toBeDefined();
    await close(first);

    const second = makeRuntime(wf, options);
    expect(second.start().recovered).toBe(1);
    expect(await finished(second, id)).toMatchObject({ status: "done", error: null });
    expect(startAgent).toHaveBeenCalledTimes(2);
    expect(runner.started).toHaveLength(1);
    expect(second.store.journal.get(id, 1, "run/1:step:agent ready")?.result).toBe("ready");
  });

  it("an unbound tail does not bind again on a second restart", async () => {
    let healthy = false;
    let merges = 0;
    const wf = runWorkflow(async (ctx) => {
      try {
        await ctx.step("merge", () => {
          merges++;
          if (!healthy) throw new Error("merge conflict");
        });
      } catch {
        await ctx.step("explain", () => null);
        await ctx.wait.event("sig");
        return "x";
      }
      await ctx.wait.event("resume");
      return "x";
    });
    const dataDir = directory();
    const first = makeRuntime(wf, { dataDir });
    const id = start(first, wf);
    await waitAt(first, id, "run/2:wait:sig");
    await close(first);
    healthy = true;
    const second = makeRuntime(wf, { dataDir });
    second.start();
    await waitAt(second, id, "run/1:wait:resume");
    await close(second);
    const third = makeRuntime(wf, { dataDir });
    third.start();
    third.bus.publish("resume", {}, "test");
    expect(await finished(third, id)).toMatchObject({ status: "done", error: null });
    expect(merges).toBe(2);
  });
});

describe("guards", () => {
  it("a guard's step runs once across a restart at a hold", async () => {
    const dataDir = directory();
    let checks = 0;
    const wf = defineWorkflow({
      name: "hold", input: z.object({}), initial: "run",
      states: {
        run: { next: ["done"], async run(ctx) { await ctx.wait.event("resume"); return "done"; } },
        done: { terminal: true, async guard(ctx) { await ctx.step("check", () => ++checks); return true as const; } },
      },
    });
    const first = makeRuntime(wf, { dataDir });
    const id = start(first, wf);
    first.engine.setControl(id, { step: true }, "test");
    await waitAt(first, id, "run/0:wait:resume");
    first.bus.publish("resume", {}, "test");
    await waitAt(first, id, "__hold");
    expect(checks).toBe(1);
    await close(first);
    const second = makeRuntime(wf, { dataDir });
    second.start();
    second.engine.continue(id, "test");
    expect(await finished(second, id)).toMatchObject({ status: "done", error: null });
    expect(checks).toBe(1);
  });

  it("removing the last step of a held guard fails on replay", async () => {
    const dataDir = directory();
    let checks = 0;
    function workflow(guard: (ctx: RunCtx) => Promise<true>) {
      return defineWorkflow({
        name: "hold-tail", input: z.object({}), initial: "run",
        states: {
          run: { next: ["x"], async run(ctx) { await ctx.wait.event("resume"); return "x"; } },
          x: { terminal: true, guard },
        },
      });
    }
    const before = workflow(async (ctx) => {
      await ctx.step("a", () => ++checks);
      await ctx.step("b", () => ++checks);
      return true;
    });
    const after = workflow(async (ctx) => {
      await ctx.step("a", () => ++checks);
      return true;
    });
    const first = makeRuntime(before, { dataDir });
    const id = start(first, before);
    first.engine.setControl(id, { step: true }, "test");
    await waitAt(first, id, "run/0:wait:resume");
    first.bus.publish("resume", {}, "test");
    await waitAt(first, id, "__hold");
    expect(checks).toBe(2);
    await close(first);

    const second = makeRuntime(after, { dataDir });
    expect(second.start().recovered).toBe(1);
    second.engine.continue(id, "test");
    const r = await finished(second, id);
    expect.soft(checks).toBe(2);
    expect.soft(r).toMatchObject({ status: "failed", state: "run" });
    expect(r.error).toContain("non-deterministic replay at step guard:x/1: expected step:b, got end of phase");
  });

  it("a refused manual move to X, then the routine moving to Y through a guard with a step, does not fail", async () => {
    const effects: string[] = [];
    const wf = defineWorkflow({
      name: "guard-refusal", input: z.object({}), initial: "run",
      states: {
        run: { next: ["x", "y"], async run(ctx) { await ctx.wait.event("resume"); return "y"; } },
        x: { terminal: true, async guard(ctx) { await ctx.step("check-x", () => effects.push("x")); return "not X"; } },
        y: { terminal: true, async guard(ctx) { await ctx.step("check-y", () => effects.push("y")); return true as const; } },
      },
    });
    const rt = makeRuntime(wf);
    const id = start(rt, wf);
    await waitAt(rt, id, "run/0:wait:resume");
    await expect(rt.engine.transition(id, "x", { by: "test" })).rejects.toThrow("guard of x refused: not X");
    expect(rt.store.journal.get(id, 1, "init/0:step:check-x")?.result).toBe(1);
    expect(rt.store.journal.list(id, 1).some((entry) => entry.key.startsWith("__op/") && isRecord(entry.result) && entry.result["name"] === "check-x")).toBe(false);
    rt.bus.publish("resume", {}, "test");
    expect(await finished(rt, id)).toMatchObject({ status: "done", state: "y", error: null });
    expect(effects).toEqual(["x", "y"]);
  });
});

describe("races", () => {
  it("a race whose loser resolved later fails on replay", async () => {
    const dataDir = directory();
    let now = Date.now();
    const options = { dataDir, adapters: { clock: { now: () => now } } };
    const effects: string[] = [];
    const wf = runWorkflow(async (ctx) => {
      const winner = await Promise.race([
        ctx.wait.event("sig").then(() => "signal"),
        ctx.wait.sleep("1s").then(() => "sleep"),
      ]);
      await ctx.step(winner, () => effects.push(winner));
      await ctx.wait.event("resume");
      return "x";
    });
    const first = makeRuntime(wf, options);
    const id = start(first, wf);
    await waitAt(first, id, "run/1:wait:sleep");
    now += 1_000;
    await waitAt(first, id, "run/3:wait:resume");
    expect(effects).toEqual(["sleep"]);
    first.bus.publish("sig", {}, "test");
    await waitAt(first, id, "run/0:wait:sig", "resolved");
    await close(first);

    const second = makeRuntime(wf, options);
    second.start();
    // Let the old engine finish too, rather than expecting a timeout when it takes the wrong branch.
    second.bus.publish("resume", {}, "test");
    const r = await finished(second, id);
    expect.soft(effects).toEqual(["sleep"]);
    expect.soft(r.status).toBe("failed");
    expect(r.error).toContain("non-deterministic replay at step run/2: expected step:sleep, got step:signal");
  });
});
