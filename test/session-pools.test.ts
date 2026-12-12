import { afterEach, expect, it } from "vitest";
import { agentTurn, critiqueLoop, defineConfig, defineModule, defineWorkflow, pool, z, type LoopExecution } from "../src/sdk/index.ts";
import type { Json } from "../src/core/json.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => { for (const rt of open.splice(0)) await rt.stop().catch(() => undefined); });
const schema = z.object({ summary: z.string() });
const single = defineWorkflow({
  name: "single", input: z.object({ timeout: z.string().default("10s"), backoff: z.string().default("50ms"), cleanup: z.string().default("2s") }),
  data: z.object({ timedOut: z.boolean().default(false), used: z.number().default(0) }), initial: "work",
  states: {
    work: { next: ["done"], async run(ctx) {
      const budget = { limitMs: 2000, usedMs: 0 };
      const r = await agentTurn(ctx, { profile: "p", mode: "batch", description: "single", uses: ["agents"], queueWarningAfter: "30ms", schema,
        timeout: ctx.input.timeout, cleanupTimeout: ctx.input.cleanup, crashRetry: { max: 1, backoff: ctx.input.backoff }, budget });
      await ctx.patch({ timedOut: "timedOut" in r, used: budget.usedMs });
      return "done";
    } }, done: { terminal: true },
  },
});
const parent = defineWorkflow({ name: "parent", input: z.object({}), initial: "run", states: {
  run: { next: ["done"], async run(ctx) {
    const child = await ctx.routines.start("single", { input: {}, owned: true });
    await ctx.wait.routine(child);
    return "done";
  } }, done: { terminal: true },
} });
const observer = defineWorkflow({ name: "observer", input: z.object({ id: z.string() }), initial: "wait", states: {
  wait: { next: ["done"], async run(ctx) { await ctx.wait.routine(ctx.input.id); return "done"; } }, done: { terminal: true },
} });
function boot(runner = new FakeRunner(), dataDir?: string) {
  const messages: string[] = [];
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [single, parent, observer] })], defaultRunner: "fake",
    pools: [pool("agents", { limit: 3 })], spaces: [{ name: "personal", pools: [pool("agents", { limit: 2 })] }] }), {
    ...(dataDir ? { dataDir } : {}), adapters: { runners: [runner], notifier: { notify: (m) => { messages.push(m); return Promise.resolve(); } } }, sessionPollMs: 20,
  });
  open.push(rt); rt.start();
  const start = () => rt.engine.start("single", { input: {}, priority: -1 }, "test", { space: "personal" }).routine.id;
  return { rt, runner, messages, start };
}

it("five queued lanes use at most two personal slots, warn once, and do not spend their budget waiting", async () => {
  const { rt, runner, start, messages } = boot();
  rt.engine.pools.setOverride("personal:agents", { limit: 0, until: Date.now() + 60_000, by: "test" });
  const ids = Array.from({ length: 5 }, start);
  await new Promise((r) => setTimeout(r, 2100)); // longer than a lane's entire execution budget
  expect(runner.started).toHaveLength(0);
  expect(messages.filter((m) => m.includes("still queued"))).toHaveLength(5);
  rt.engine.pools.setOverride("personal:agents", null);
  rt.engine.admit();
  await until(() => runner.started.length === 2, "two admitted");
  expect(rt.store.leases.held({ pool: "agents" })).toHaveLength(2);
  expect(rt.store.leases.held({ pool: "personal:agents" })).toHaveLength(2);
  // The admitted lanes exhaust their budgets; the next lanes get a fresh execution window.
  await until(() => runner.started.length >= 4, "next pair");
  const started = rt.store.sessions.list().filter((s) => s.status !== "ended");
  expect(started).toHaveLength(2);
  expect(started.every((s) => s.startedAt > rt.store.routines.get(ids[0]!)!.createdAt + 3000)).toBe(true);
  expect(rt.store.routines.get(ids[2]!)?.status).toBe("active");
});

it("global and personal capacity are acquired together, never partially", async () => {
  const { rt, runner, start } = boot();
  start(); start(); start();
  await until(() => runner.started.length === 2, "personal capacity full");
  rt.engine.start("single", { input: {} }, "test");
  rt.engine.start("single", { input: {} }, "test");
  await until(() => runner.started.length === 3, "three global sessions");
  expect(rt.store.leases.held({ pool: "agents" })).toHaveLength(3);
  expect(rt.store.leases.held({ pool: "personal:agents" })).toHaveLength(2);
  expect(rt.store.waits.pending({ kind: "slot" })).toHaveLength(2);
});

it("pool overrides stop new admissions without killing existing sessions", async () => {
  const { rt, runner, start } = boot();
  start(); start(); start();
  await until(() => runner.started.length === 2, "admitted");
  rt.engine.pools.setOverride("personal:agents", { limit: 0, until: Date.now() + 60_000, by: "test" });
  runner.end("s1"); runner.end("s2");
  await until(() => rt.store.leases.held({ pool: "personal:agents" }).length === 0, "released");
  expect(runner.started).toHaveLength(2);
  expect(runner.stopped).toHaveLength(0);
  rt.engine.pools.setOverride("personal:agents", null);
  rt.engine.admit();
  await until(() => runner.started.length === 3, "override lifted");
});

it("crash backoff frees capacity and a higher-priority job can use it", async () => {
  const { rt, runner, start } = boot();
  rt.engine.pools.setOverride("personal:agents", { limit: 1, until: Date.now() + 60_000, by: "test" });
  const first = rt.engine.start("single", { input: { backoff: "2s" } }, "test", { space: "personal" }).routine.id;
  await until(() => runner.started.length === 1, "first");
  const second = start();
  runner.end("s1", 1);
  await until(() => runner.started.length === 2, "second used capacity during backoff");
  expect(rt.store.sessions.list({ routineId: second })).toHaveLength(1);
  expect(rt.store.leases.held({ routineId: first })).toHaveLength(0);
});

class SlowStop extends FakeRunner {
  override stop(ref: Json): Promise<void> {
    this.stopped.push((ref as { id: string }).id);
    return Promise.resolve(); // TERM was sent, but the process is still alive
  }
}

it("an unconfirmed stop blocks cleanup, retains capacity, and prevents retries or nudges", async () => {
  const runner = new SlowStop();
  const { rt, messages } = boot(runner);
  rt.engine.pools.setOverride("personal:agents", { limit: 1, until: Date.now() + 60_000, by: "test" });
  const first = rt.engine.start("single", { input: { timeout: "80ms", cleanup: "100ms" } }, "test", { space: "personal" }).routine.id;
  rt.engine.start("single", { input: {} }, "test", { space: "personal" });
  await until(() => rt.store.routines.get(first)?.status === "failed", "cleanup blocked");
  expect(rt.store.routines.get(first)?.error).toMatch(/cleanup blocked/);
  expect(rt.store.leases.held({ routineId: first })).toHaveLength(2);
  expect(runner.started).toHaveLength(1);
  expect(messages.some((m) => m.includes("Cleanup blocked"))).toBe(true);
  runner.end("s1", 143);
  await until(() => runner.started.length === 2, "replacement only after confirmed exit");
});

it("parent cancellation stops owned children and routine waits do not resolve before their writers exit", async () => {
  const { rt, runner } = boot(new SlowStop());
  const p = rt.engine.start("parent", { input: {} }, "test", { space: "personal" }).routine.id;
  await until(() => runner.started.length === 1, "child running");
  const queued = rt.engine.start("parent", { input: {} }, "test", { space: "personal" }).routine.id;
  await until(() => runner.started.length === 2, "second child running");
  const watcher = rt.engine.start("observer", { input: { id: p } }, "test").routine.id;
  await rt.engine.cancel(p, "test");
  await rt.engine.cancel(queued, "test");
  await until(() => runner.stopped.length === 2, "both children asked to stop");
  expect(rt.store.routines.list({ parentId: p })[0]?.status).toBe("cancelled");
  expect(rt.store.routines.get(watcher)?.status).toBe("active");
  expect(rt.store.leases.held({ pool: "agents" })).toHaveLength(2);
  runner.end("s1", 143); runner.end("s2", 143);
  await until(() => rt.store.routines.get(watcher)?.status === "done", "writers confirmed stopped");
  expect(rt.store.leases.held({ pool: "agents" })).toHaveLength(0);
});

it("restart preserves reservations and the original attempt deadline", async () => {
  const data = tempDir();
  const runner = new FakeRunner();
  const a = boot(runner, data);
  const id = a.rt.engine.start("single", { input: { timeout: "800ms" } }, "test", { space: "personal" }).routine.id;
  await until(() => runner.started.length === 1, "started");
  await new Promise((r) => setTimeout(r, 400));
  await a.rt.stop();
  const b = boot(runner, data);
  await until(() => b.rt.store.routines.get(id)?.status === "done", "original deadline");
  expect(runner.started).toHaveLength(1);
  expect(runner.stopped).toEqual(["s1"]);
  expect(b.rt.store.routines.get(id)?.data).toMatchObject({ timedOut: true });
  expect(b.rt.store.leases.held()).toHaveLength(0);
});

it("critique-loop budget includes both roles and timeout never invokes the nudge", async () => {
  const execution: LoopExecution = { budget: "1300ms", attemptTimeout: "1200ms", cleanupTimeout: "2s" };
  const wf = defineWorkflow({ name: "budget-loop", input: z.object({}), data: z.object({ timedOut: z.boolean().default(false) }), initial: "work", states: {
    work: critiqueLoop({ name: "lane", maxRounds: 3, uses: ["agents"], execution,
      maker: { profile: "p", cwd: "/tmp", prompt: () => "research" }, checker: { profile: "p", prompt: () => "audit" },
      on: { approve: "done", reject: "done", stalled: "done" }, onFinish: (ctx, r) => ctx.patch({ timedOut: r.timedOut ?? false }),
    }), done: { terminal: true },
  } });
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], pools: [pool("agents", { limit: 1 })], defaultRunner: "fake" }), { adapters: { runners: [runner] }, sessionPollMs: 10 });
  open.push(rt); rt.start();
  const id = rt.engine.start("budget-loop", { input: {} }, "test").routine.id;
  await until(() => runner.started.length === 1, "maker");
  rt.engine.signal(id, "lane-maker-1", { summary: "researched" }, "test"); runner.end("s1");
  await until(() => runner.started.length === 2, "auditor");
  await until(() => rt.store.routines.get(id)?.status === "done", "auditor timeout");
  expect(runner.started).toHaveLength(2);
  expect(rt.store.routines.get(id)?.data).toMatchObject({ timedOut: true });
  const rec = rt.store.documents.get(id, "lane/record");
  expect(rec && JSON.parse(rec.body)).toMatchObject({ outcome: "stalled", timedOut: true });
});

it("restart after a successful retry cannot reinterpret the earlier crash as its signal", async () => {
  const data = tempDir();
  const runner = new FakeRunner();
  const a = boot(runner, data);
  const id = a.start();
  await until(() => runner.started.length === 1, "first attempt");
  runner.end("s1", 1);
  await until(() => runner.started.length === 2, "retry");
  a.rt.engine.signal(id, "turn", { summary: "done" }, "test");
  await until(() => a.rt.store.journal.list(id, 1).some((j) => j.key.includes("turn race:") && j.result === "signal"), "retry race recorded");
  await a.rt.stop();
  const b = boot(runner, data);
  runner.end("s2");
  await until(() => b.rt.store.routines.get(id)?.status === "done", "resumed retry");
  expect(runner.started).toHaveLength(2);
  expect(b.rt.store.sessions.list({ routineId: id })).toHaveLength(2);
  expect(b.rt.store.routines.get(id)?.data).toMatchObject({ timedOut: false });
  expect(b.rt.store.history.list(id).filter((h) => h.message.includes("trying again"))).toHaveLength(1);
});

it("take-overs reserve agent capacity too, without jumping queued work", async () => {
  const { rt, runner, start } = boot();
  rt.engine.pools.setOverride("personal:agents", { limit: 1, until: Date.now() + 60_000, by: "test" });
  const first = start();
  await until(() => runner.started.length === 1, "first session");
  rt.engine.signal(first, "turn", { summary: "done" }, "test"); runner.end("s1");
  await until(() => rt.store.routines.get(first)?.status === "done", "first done");
  const prior = rt.store.sessions.list({ routineId: first })[0]!;
  start();
  await until(() => runner.started.length === 2, "slot occupied");
  await expect(rt.engine.takeOver(prior.id, "test")).rejects.toThrow(/capacity/);
  runner.end("s2");
  await until(() => rt.store.leases.held({ pool: "personal:agents" }).length === 0, "free capacity");
  const took = await rt.engine.takeOver(prior.id, "test");
  expect(rt.store.leases.held({ routineId: first })).toHaveLength(2);
  runner.end((took.ref as { id: string }).id);
  await until(() => rt.store.leases.held({ routineId: first }).length === 0, "take-over confirmed exit");
});

it("unknown writer status retains capacity and blocks resuming its conversation", async () => {
  const { rt, runner, start } = boot();
  const id = start();
  await until(() => runner.started.length === 1, "writer");
  const session = rt.store.sessions.list({ routineId: id })[0]!;
  runner.sessions.set("s1", { status: "unknown", exitCode: null, attention: null, attachHint: null });
  await until(() => rt.store.sessions.get(session.id)?.status === "unknown", "lost status");
  expect(rt.engine.runningInConversation(session.id)).toHaveLength(1);
  expect(rt.store.leases.held({ routineId: id })).toHaveLength(2);
});
