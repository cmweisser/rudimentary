import { afterEach, expect, it, vi } from "vitest";
import { START_UNKNOWN_GRACE_MS } from "../src/core/engine.ts";
import type { Json } from "../src/core/json.ts";
import { ModelUnavailableError } from "../src/ports/runner.ts";
import { defineConfig, defineModule, defineWorkflow, pool, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => { for (const rt of open.splice(0)) await rt.stop(); });

const workflow = defineWorkflow({ name: "take-over", input: z.object({}), initial: "work", states: {
  work: { next: ["waiting"], async run(ctx) {
    await ctx.agent.start({ profile: "test", mode: "batch", description: "inspect" });
    return "waiting";
  } }, waiting: {},
} });

async function boot(withPool = true) {
  let now = 1000;
  const messages: string[] = [];
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [workflow] })], pools: withPool ? [pool("agents", { limit: 1 })] : [] }), {
    adapters: { runners: [runner], clock: { now: () => now }, notifier: { notify: (message) => { messages.push(message); return Promise.resolve(); } } },
  });
  open.push(rt);
  const { routine: { id } } = rt.engine.start(workflow.name, { input: {} }, "test");
  await until(() => rt.store.routines.get(id)?.visit === 2, "next visit");
  const prev = rt.store.sessions.list({ routineId: id })[0]!;
  rt.store.sessions.update(prev.id, { status: "ended" });
  return { rt, prev, id, runner, messages, advance: (ms: number) => { now += ms; } };
}

it.each(["model unavailable", "unknown outcome"])("keeps take-over bookkeeping for %s", async (outcome) => {
  const { rt, prev, id, runner, messages, advance } = await boot();
  const admit = vi.spyOn(rt.engine.pools, "admit");
  const error = outcome === "model unavailable" ? new ModelUnavailableError(outcome) : new Error(outcome);
  let reservation: string | null | undefined;
  vi.spyOn(runner, "start").mockImplementationOnce(() => {
    reservation = rt.store.leases.held({ routineId: id })[0]?.sessionId;
    return Promise.reject(error);
  });
  await expect(rt.engine.takeOver(prev.id, "test")).rejects.toBe(error);
  expect(reservation).toMatch(/^[a-f0-9]{12}$/);
  const key = `start-invoked:${reservation ?? "missing"}`;
  expect(admit).not.toHaveBeenCalled();
  expect(rt.store.sessions.list({ routineId: id }).map((s) => s.id)).toEqual([prev.id]);
  if (outcome === "model unavailable") {
    expect(rt.store.leases.held({ routineId: id })).toEqual([]);
    expect(rt.store.kv.get(key)).toBeNull();
    expect(messages).toEqual([]);
  } else {
    expect(rt.store.leases.held({ routineId: id })).toMatchObject([{ sessionId: reservation }]);
    expect(rt.store.kv.get(key)).toBe(1000);
    expect(messages).toEqual([expect.stringContaining("Take-over start outcome unknown")]);
    advance(START_UNKNOWN_GRACE_MS - 1);
    rt.engine.admit();
    expect(rt.store.leases.held({ routineId: id })).toHaveLength(1);
    advance(1);
    rt.engine.admit();
    expect(rt.store.leases.held({ routineId: id })).toEqual([]);
    expect(rt.store.kv.get(key)).toBeNull();
    expect(messages[1]).toContain("capacity was released");
  }
});

it("allows another take-over after a model refusal", async () => {
  const { rt, prev, id, runner } = await boot();
  const error = new ModelUnavailableError("model unavailable");
  const start = vi.spyOn(runner, "start").mockRejectedValueOnce(error);

  await expect(rt.engine.takeOver(prev.id, "human")).rejects.toBe(error);
  expect(rt.store.leases.held({ routineId: id })).toEqual([]);

  const retry = await rt.engine.takeOver(prev.id, "human");
  expect(start).toHaveBeenCalledTimes(2);
  expect(rt.store.sessions.get(retry.id)).toMatchObject({ resumes: prev.id, takeover: true });
});

it("does not report an unknown start when recording the take-over fails", async () => {
  const { rt, prev, id, runner, messages } = await boot();
  const error = new Error("could not record take-over history");
  const history = vi.spyOn(rt.store.history, "append").mockImplementationOnce(() => { throw error; });

  const takeOver = rt.engine.takeOver(prev.id, "human");
  const reservation = rt.store.leases.held({ routineId: id })[0];
  const key = `start-invoked:${reservation?.sessionId ?? "missing"}`;
  const invokedAt = rt.store.kv.get(key);
  await expect(takeOver).rejects.toBe(error);

  expect(reservation?.sessionId).toMatch(/^[a-f0-9]{12}$/);
  expect(invokedAt).toBe(1000);
  expect(runner.started).toHaveLength(2); // the original session and the successful runner start
  expect(history).toHaveBeenCalledTimes(1);
  expect(messages).toEqual([]); // the real onUnknownOutcome callback would send a notice
  expect(rt.store.kv.get(key)).toBe(invokedAt);
  expect(rt.store.leases.held({ routineId: id })).toEqual([reservation]);
  expect(rt.store.sessions.list({ routineId: id }).map((s) => s.id)).toEqual([prev.id]); // the insert rolled back
});

it("excludes a second take-over while starting and records a successful continuation without a pool", async () => {
  const { rt, prev, id, runner } = await boot(false);
  const started = Promise.withResolvers<Json>();
  const start = vi.spyOn(runner, "start").mockReturnValueOnce(started.promise);
  const set = vi.spyOn(rt.store.kv, "set");
  const takeOver = rt.engine.takeOver(prev.id, "human");
  try {
    await expect(rt.engine.takeOver(prev.id, "human")).rejects.toThrow("already starting");
    expect(rt.store.leases.held({ routineId: id })).toEqual([]);
    expect(start.mock.calls).toEqual([[{ profile: "", mode: "interactive", description: "take over: inspect", resume: prev.ref }]]);
  } finally {
    started.resolve({ id: "human-session" });
  }
  const s = await takeOver;
  expect(s).toMatchObject({ resumes: prev.id, takeover: true, mode: "interactive", visit: 2 });
  expect(rt.store.sessions.get(s.id)).toEqual(s);
  expect(set.mock.calls.some(([key]) => key.startsWith("start-invoked:"))).toBe(false);
  expect(rt.store.history.list(id)).toContainEqual(expect.objectContaining({ message: "took over inspect", by: "human" }));
});
