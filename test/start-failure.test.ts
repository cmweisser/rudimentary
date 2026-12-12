import { afterEach, expect, it } from "vitest";
import { agentTurn, defineConfig, defineModule, defineWorkflow, pool, z } from "../src/sdk/index.ts";
import { START_UNKNOWN_GRACE_MS } from "../src/core/engine.ts";
import type { Json } from "../src/core/json.ts";
import type { AgentSpec } from "../src/ports/runner.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

/** Fails its first `failures` starts the way `ais run` does when tmux is down: a plain error, outcome unknown. */
class Flaky extends FakeRunner {
  failures: number;
  constructor(failures: number) {
    super();
    this.failures = failures;
  }
  override start(spec: AgentSpec): Promise<Json> {
    if (this.failures > 0) {
      this.failures--;
      return Promise.reject(new Error("ais run failed (1): tmux: no server"));
    }
    return super.start(spec);
  }
}

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => { for (const rt of open.splice(0)) await rt.stop().catch(() => undefined); });

const lane = defineWorkflow({ name: "lane", input: z.object({ runner: z.string().default("fake") }), initial: "work", states: {
  work: { next: ["done"], async run(ctx) {
    await agentTurn(ctx, { profile: "p", mode: "batch", description: "lane", runner: ctx.input.runner, uses: ["agents"], schema: z.object({ summary: z.string() }), crashRetry: false });
    return "done";
  } }, done: { terminal: true },
} });
const parent = defineWorkflow({ name: "parent", input: z.object({}), data: z.object({ child: z.string().default("") }), initial: "run", states: {
  run: { next: ["done"], async run(ctx) {
    const c = await ctx.routines.start("lane", { input: {}, owned: true });
    const r = await ctx.wait.routine(c, { failures: true });
    await ctx.patch({ child: r.status });
    return "done";
  } }, done: { terminal: true },
} });

function boot(runner: FakeRunner) {
  let offset = 0;
  const messages: string[] = [];
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [lane, parent] })], defaultRunner: "fake", pools: [pool("agents", { limit: 2 })] }), {
    adapters: { runners: [runner], clock: { now: () => Date.now() + offset }, notifier: { notify: (m) => { messages.push(m); return Promise.resolve(); } } },
    sessionPollMs: 20,
  });
  open.push(rt); rt.start();
  const held = () => rt.store.leases.held({ pool: "agents" }).length;
  return { rt, messages, held, advance: (ms: number) => { offset += ms; } };
}

it("a start that fails before the runner is asked frees its slot at once", async () => {
  const { rt, held } = boot(new FakeRunner());
  const id = rt.engine.start("lane", { input: { runner: "nope" } }, "test").routine.id;
  await until(() => rt.store.routines.get(id)?.status === "failed", "failed");
  expect(held()).toBe(0);
});

it("a runner start with an unknown outcome holds its slot for the grace period, then frees it and unblocks the parent", async () => {
  const { rt, held, messages, advance } = boot(new Flaky(1));
  const p = rt.engine.start("parent", { input: {} }, "test").routine.id;
  await until(() => rt.store.routines.list({ parentId: p })[0]?.status === "failed", "child failed");
  rt.engine.admit();
  // Within the grace period a stray agent may still exist: the slot stays reserved.
  expect(held()).toBe(1);
  expect(rt.store.routines.get(p)?.state).toBe("run");
  advance(START_UNKNOWN_GRACE_MS);
  rt.engine.admit();
  expect(held()).toBe(0);
  expect(messages.some((m) => m.includes("Check for a stray agent"))).toBe(true);
  await until(() => rt.store.routines.get(p)?.status === "done", "parent collected the failed child");
  expect((rt.store.routines.get(p)?.data as { child: string }).child).toBe("failed");
});

it("retrying after the reservation was released queues for a slot again instead of running without one", async () => {
  const runner = new Flaky(1);
  const { rt, held, advance } = boot(runner);
  const id = rt.engine.start("lane", { input: {} }, "test").routine.id;
  await until(() => rt.store.routines.get(id)?.status === "failed", "failed");
  advance(START_UNKNOWN_GRACE_MS);
  rt.engine.admit();
  expect(held()).toBe(0);
  await rt.engine.retry(id, "test");
  await until(() => runner.started.length === 1, "started on retry");
  expect(held()).toBe(1);
});

it("cancelling a routine whose start failed releases its slot after the grace period", async () => {
  const { rt, held, advance } = boot(new Flaky(1));
  const id = rt.engine.start("lane", { input: {} }, "test").routine.id;
  await until(() => rt.store.routines.get(id)?.status === "failed", "failed");
  await rt.engine.cancel(id, "test");
  rt.engine.admit();
  expect(held()).toBe(1);
  advance(START_UNKNOWN_GRACE_MS);
  rt.engine.admit();
  expect(held()).toBe(0);
});
