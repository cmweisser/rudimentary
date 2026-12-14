import { existsSync, rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { isRecord } from "../src/core/json.ts";
import { defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

// The merge-base proof predates replay.ts. Inspect journal contents in that
// checkout so it fails on the missing operation record, not on module loading.
const replay = existsSync(new URL("../src/core/replay.ts", import.meta.url))
  ? await import("../src/core/replay.ts")
  : undefined;
const sequence = [
  { op: "step", name: "build:/output" },
  { op: "wait", name: "signal:ready" },
  { op: "step", name: "agent:inspect" },
] as const;
const cases = [
  { label: "a matching sequence", conflict: null },
  { label: "a step at a position bound to a different name", conflict: { n: 0, op: "step", name: "prepare" } },
  { label: "a wait at a position bound to a step of the same name", conflict: { n: 1, op: "step", name: "signal:ready" } },
  { label: "an agent start at a position bound to a different name", conflict: { n: 2, op: "step", name: "agent:review" } },
] as const;

it.for(cases)("guards cached results on replay: $label", async ({ conflict }, { onTestFinished }) => {
  const dataDir = tempDir();
  const open = new Set<ReturnType<typeof runtime>>();
  async function close(rt: ReturnType<typeof runtime>) {
    open.delete(rt);
    await rt.stop();
  }
  onTestFinished(async () => {
    try {
      for (const rt of open) await close(rt);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const runner = new FakeRunner();
  const build = vi.fn(() => "cached build result");
  const received: unknown[] = [];
  const workflow = defineWorkflow({
    name: "replay-guard", input: z.object({}), initial: "run",
    states: {
      run: { next: ["done"], async run(ctx) {
        received.push(await ctx.step("build:/output", build));
        received.push(await ctx.wait.signal("ready"));
        received.push(await ctx.agent.start({ profile: "claude", mode: "batch", description: "inspect" }));
        await ctx.wait.signal("finish");
        return ctx.go("done");
      } },
      done: { terminal: true },
    },
  });
  function boot() {
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "guard", workflows: [workflow] })] }), {
      dataDir, adapters: { runners: [runner] },
    });
    open.add(rt);
    return rt;
  }

  const first = boot();
  first.start();
  const { id } = first.engine.start(workflow.name, { input: {} }, "test").routine;
  const signalPending = () => first.store.waits.pending({ routineId: id, topic: "routine.signal" }).length === 1;
  await until(signalPending, "ready signal wait");
  first.engine.signal(id, "ready", "cached signal", "test");
  await until(() => received.length === sequence.length && signalPending(), "finish signal wait");
  const cached = received.splice(0);
  await close(first);

  const second = boot();
  if (conflict) {
    const { n, op, name } = conflict;
    const actual = sequence[n];
    const record = replay
      ? second.store.journal.get(id, 1, replay.opRecordKey("run", n))
      : second.store.journal.list(id, 1).find(({ result }) =>
        isRecord(result) && result["op"] === actual.op && result["name"] === actual.name);
    if (!record) {
      throw new Error(`Missing recorded operation at run/${n}: replay needs a recorded op and name to verify cached results. If storage changed, update the stale fixture.`);
    }
    expect(record.result, `Stale fixture: expected the original op and name at run/${n} before planting a conflict.`).toMatchObject(actual);
    // Model an orphaned result left behind by a previous replay path. The full
    // result key still hits, but the recorded sequence now binds this position
    // to another operation. Leave the actual step, wait and agent rows intact.
    second.store.journal.put({ ...record, result: { op, name } });
  }
  expect(second.start().recovered).toBe(1);
  second.engine.signal(id, "finish", null, "test");
  const routine = await until(() => {
    const r = second.store.routines.get(id);
    return r && r.status !== "active" && r;
  }, "replayed routine to finish or fail");

  expect.soft(build).toHaveBeenCalledTimes(1);
  expect.soft(runner.started).toHaveLength(1);
  if (conflict) {
    const { n, op, name } = conflict;
    expect.soft(received, `Cached result escaped at run/${n}: check the recorded op and name before returning a result.`)
      .toEqual(cached.slice(0, n));
    expect.soft(routine.status).toBe("failed");
    const actual = sequence[n];
    expect(routine.error ?? "").toContain(`non-deterministic replay at step run/${n}: expected ${op}:${name}, got ${actual.op}:${actual.name}`);
  } else {
    expect(received).toEqual(cached);
    expect(routine).toMatchObject({ status: "done", error: null });
  }
});
