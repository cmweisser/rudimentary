import { afterEach, expect, it, vi } from "vitest";
import type { Json } from "../src/core/json.ts";
import { ModelUnavailableError } from "../src/ports/runner.ts";
import { defineConfig, defineModule, defineTopic, defineWorkflow, pool, z, type AgentStart } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => { for (const rt of open.splice(0)) await rt.stop(); });
const base = { profile: "test", mode: "batch", description: "inspect" } as const;

function boot(spec: () => AgentStart) {
  const runner = new FakeRunner();
  const other = new FakeRunner("other");
  const messages: string[] = [];
  const errors: unknown[] = [];
  const prior = defineWorkflow({ name: "prior", input: z.object({}), initial: "work", states: {
    work: { async onEnter(ctx) { await ctx.agent.start(base); } },
  } });
  const workflow = defineWorkflow({ name: "agent-start", input: z.object({}), initial: "work", states: {
    work: { next: ["done"], async run(ctx) {
      try { await ctx.agent.start({ ...spec(), uses: ["agents"], queueWarningAfter: "1h", tags: { role: "reviewer" } }); }
      catch (e) { errors.push(e); }
      await ctx.wait.signal("unused");
      return "done";
    } }, done: { terminal: true },
  }, on: [{ event: "abandon", goto: "done" }] });
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [workflow, prior], topics: [defineTopic({ name: "abandon", schema: z.object({}) })] })], pools: [pool("agents", { limit: 1 })] }), {
    adapters: { runners: [runner, other], clock: { now: () => 1000 }, notifier: { notify: (message) => { messages.push(message); return Promise.resolve(); } } },
  });
  open.push(rt);
  return { rt, runner, errors, messages, start: () => rt.engine.start(workflow.name, { input: {} }, "test").routine.id,
    source: async () => {
      const id = rt.engine.start(prior.name, { input: {} }, "test").routine.id;
      const s = await until(() => rt.store.sessions.list({ routineId: id })[0], "source session");
      rt.store.sessions.update(s.id, { status: "ended" });
      return s;
    } };
}

it.each(["resume", "fork"] as const)("passes only runner options and the source ref for %s", async (kind) => {
  let sourceId = "";
  const { rt, runner, start, source } = boot(() => ({ ...base, runner: "fake", [kind]: sourceId }));
  const prev = await source();
  sourceId = prev.id;
  const id = start();
  const session = await until(() => rt.store.sessions.list({ routineId: id })[0], "new session");
  expect(runner.started[1]).toEqual({ ...base, workDir: expect.stringContaining(id) as unknown, [kind]: prev.ref });
  expect(session.tags).toEqual({ role: "reviewer" });
});

it.each([
  ["missing runner", /runner.*missing/],
  ["missing resume", /resume unknown session/],
  ["missing fork", /fork unknown session/],
  ["runner mismatch", /ran on fake, not other/],
  ["model unavailable", /model unavailable/],
  ["unknown outcome", /unknown outcome/],
] as const)("nudges admission after a failed start: %s", async (outcome, message) => {
  const spec = { ...base } as AgentStart;
  const { rt, runner, start, source, errors, messages } = boot(() => spec);
  if (outcome === "missing runner") spec.runner = "missing";
  if (outcome === "missing resume") spec.resume = "absent";
  if (outcome === "missing fork") spec.fork = "absent";
  if (outcome === "runner mismatch") { spec.runner = "other"; spec.resume = (await source()).id; }
  const startRunner = vi.spyOn(runner, "start");
  if (outcome === "model unavailable") startRunner.mockRejectedValueOnce(new ModelUnavailableError(outcome));
  if (outcome === "unknown outcome") startRunner.mockRejectedValueOnce(new Error(outcome));
  const admit = vi.spyOn(rt.engine.pools, "admit");
  const id = start();
  await until(() => errors.length === 1, "start rejected");
  expect(errors[0]).toBeInstanceOf(Error);
  expect((errors[0] as Error).message).toMatch(message);
  expect(admit).toHaveBeenCalledTimes(2); // grant the reservation, then nudge on failure (workflow catches it)
  const sessionId = rt.store.journal.list(id, 1).find((j) => j.key.endsWith("/id"))?.result;
  expect(sessionId).toMatch(/^[a-f0-9]{12}$/);
  const unknown = outcome === "unknown outcome";
  expect(startRunner).toHaveBeenCalledTimes(unknown || outcome === "model unavailable" ? 1 : 0);
  expect(rt.store.kv.get(`start-invoked:${typeof sessionId === "string" ? sessionId : "missing"}`)).toBe(unknown ? 1000 : null);
  expect(rt.store.leases.held({ routineId: id })).toHaveLength(unknown ? 1 : 0);
  expect(rt.store.sessions.list({ routineId: id })).toEqual([]);
  expect(messages).toEqual([]);
});

it("stops a session spawned after the visit is abandoned and nudges admission", async () => {
  const { rt, runner, start, errors } = boot(() => base);
  const pending = Promise.withResolvers<Json>();
  const startRunner = vi.spyOn(runner, "start").mockReturnValueOnce(pending.promise);
  const stop = vi.spyOn(runner, "stop");
  const admit = vi.spyOn(rt.engine.pools, "admit");
  const id = start();
  try {
    await until(() => startRunner.mock.calls.length === 1, "start pending");
    rt.bus.publish("abandon", {}, "test");
    await until(() => rt.store.routines.get(id)?.status === "done", "old visit abandoned");
    expect(stop).not.toHaveBeenCalled();
    admit.mockClear();
  } finally {
    pending.resolve({ id: "late-session" });
  }
  await until(() => errors.length === 1, "aborted start rejected");
  expect(stop.mock.calls).toEqual([[{ id: "late-session" }]]);
  expect(admit).toHaveBeenCalledTimes(1);
  const s = rt.store.sessions.list({ routineId: id })[0];
  expect(s).toMatchObject({ visit: 1, ref: { id: "late-session" } });
  expect(rt.store.leases.held({ routineId: id })).toMatchObject([{ sessionId: s?.id }]);
  expect(rt.store.kv.get(`start-invoked:${s?.id ?? "missing"}`)).toBe(1000);
  expect(rt.store.journal.list(id, 1).some((j) => j.key.endsWith(":step:agent:inspect"))).toBe(false);
});

it("selects a session pool from data patched in the current visit", async () => {
  const runner = new FakeRunner();
  const wf = defineWorkflow({ name: "patched-session-pool", input: z.object({}), data: z.object({ pool: z.string().default("") }), initial: "work", states: {
    work: {
      next: ["done"],
      sessionUses: ({ data }) => data.pool ? [data.pool] : [],
      async run(ctx) {
        await ctx.patch({ pool: "agents" });
        await ctx.agent.start(base);
        return "done";
      },
    }, done: { terminal: true },
  } });
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], pools: [pool("agents", { limit: 1 })] }), { adapters: { runners: [runner] } });
  open.push(rt);
  const id = rt.engine.start(wf.name, { input: {} }, "test").routine.id;
  const session = await until(() => rt.store.sessions.list({ routineId: id })[0], "session recorded");
  expect(rt.store.leases.held({ routineId: id })).toMatchObject([{ pool: "agents", scope: "session", sessionId: session.id }]);
});

it("replays the recorded session id without starting a second session", async () => {
  const runner = new FakeRunner();
  const ids: string[] = [];
  const wf = defineWorkflow({ name: "replay-start", input: z.object({}), initial: "work", states: {
    work: { next: ["done"], async run(ctx) {
      ids.push(await ctx.agent.start(base));
      if (ids.length === 1) throw new Error("retry after the start");
      return "done";
    } }, done: { terminal: true },
  } });
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })] }), { adapters: { runners: [runner] } });
  open.push(rt);
  const id = rt.engine.start(wf.name, { input: {} }, "test").routine.id;
  await until(() => rt.store.routines.get(id)?.status === "failed", "first run failed");
  await rt.engine.retry(id, "test");
  await until(() => rt.store.routines.get(id)?.status === "done", "replayed start");
  const sessionId = rt.store.sessions.list({ routineId: id })[0]!.id;
  expect(ids).toEqual([sessionId, sessionId]);
  expect(runner.started).toHaveLength(1);
});
