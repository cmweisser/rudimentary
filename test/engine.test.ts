import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineConfig, defineModule, defineTopic, defineWorkflow, eventTrigger, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
function track(rt: Rt): Rt {
  open.push(rt);
  return rt;
}
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const approvalFlow = defineWorkflow({
  name: "approve",
  input: z.object({ what: z.string() }),
  data: z.object({ comments: z.array(z.string()).default([]) }),
  initial: "draft",
  states: {
    draft: { next: ["review"], run: () => "review" },
    review: {
      next: ["done", "draft"],
      async run(ctx) {
        const a = await ctx.wait.approval({ title: `review ${ctx.input.what}`, body: "# plan", options: ["approve", "rework"] });
        await ctx.patch({ comments: [...ctx.data.comments, a.comment] });
        return a.decision === "approve" ? "done" : "draft";
      },
    },
    done: { terminal: true },
  },
});

function config(...workflows: Parameters<typeof defineModule>[0]["workflows"] & object) {
  return defineConfig({ modules: [defineModule({ name: "t", workflows })], defaultRunner: "fake" });
}

describe("engine", () => {
  it("runs states, waits for an approval and finishes", async () => {
    const rt = track(runtime(config(approvalFlow)));
    rt.start();
    const { routine } = rt.engine.start("approve", { input: { what: "x" } }, "test");
    const item = await until(() => rt.store.attention.list({ status: "open" })[0], "approval item");
    expect(item.body).toBe("# plan");
    expect(rt.store.routines.get(routine.id)?.state).toBe("review");

    rt.engine.resolveAttention(item.id, "rework", "more detail", "test");
    const second = await until(() => rt.store.attention.list({ status: "open" })[0], "second approval");
    rt.engine.resolveAttention(second.id, "approve", "ok", "test");

    const done = await until(() => rt.store.routines.get(routine.id)?.status === "done" && rt.store.routines.get(routine.id));
    expect(done.data).toEqual({ comments: ["more detail", "ok"] });
    const moves = rt.store.history.list(routine.id).filter((h) => h.kind === "transition").map((h) => `${h.from}>${h.to}`).reverse();
    expect(moves).toEqual(["draft>review", "review>draft", "draft>review", "review>done"]);
  });

  it("replaceFailed cancels a failed routine with the same key and starts afresh; without it the failed one is returned", async () => {
    const breaks = defineWorkflow({
      name: "breaks",
      input: z.object({}),
      initial: "go",
      states: { go: { next: ["done"], run: () => { throw new Error("boom"); } }, done: { terminal: true } },
    });
    const rt = track(runtime(config(breaks)));
    rt.start();
    const first = rt.engine.start("breaks", { input: {}, key: "k" }, "test").routine;
    await until(() => rt.store.routines.get(first.id)?.status === "failed", "failed");
    expect(rt.engine.start("breaks", { input: {}, key: "k" }, "test")).toMatchObject({ created: false, routine: { id: first.id } });
    const second = rt.engine.start("breaks", { input: {}, key: "k", replaceFailed: true }, "test");
    expect(second.created).toBe(true);
    expect(rt.store.routines.get(first.id)?.status).toBe("cancelled");
  });

  it("space.waitingOnYou counts what is open in Needs you", async () => {
    const counts = defineWorkflow({
      name: "counts",
      input: z.object({}),
      data: z.object({ n: z.number().default(-1) }),
      initial: "go",
      states: { go: { next: ["done"], run: async (ctx) => (await ctx.patch({ n: await ctx.step("count", () => ctx.space.waitingOnYou()) }), "done" as const) }, done: { terminal: true } },
    });
    const rt = track(runtime(config(approvalFlow, counts)));
    rt.start();
    rt.engine.start("approve", { input: { what: "x" } }, "test");
    await until(() => rt.store.attention.list({ status: "open" })[0], "approval item");
    const { routine } = rt.engine.start("counts", { input: {} }, "test");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    expect(rt.store.routines.get(routine.id)?.data).toEqual({ n: 1 });
  });

  it("rejects input that does not match the workflow schema", () => {
    const rt = track(runtime(config(approvalFlow)));
    expect(() => rt.engine.start("approve", { input: { what: 3 } }, "test")).toThrow(/invalid input/);
  });

  it("resumes after a restart without repeating journaled steps", async () => {
    const dataDir = tempDir();
    let sideEffects = 0;
    const wf = defineWorkflow({
      name: "durable",
      input: z.object({}),
      initial: "work",
      states: {
        work: {
          next: ["done"],
          async run(ctx) {
            await ctx.step("side effect", () => {
              sideEffects++;
              return null;
            });
            await ctx.wait.sleep(300);
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const first = runtime(config(wf), { dataDir });
    first.start();
    const { routine } = first.engine.start("durable", { input: {} }, "test");
    await until(() => first.store.waits.pending({ routineId: routine.id }).length === 1, "sleep registered");
    await first.stop(); // "crash" mid-sleep

    const second = track(runtime(config(wf), { dataDir }));
    expect(second.start().recovered).toBe(1);
    await until(() => second.store.routines.get(routine.id)?.status === "done", "done after restart");
    expect(sideEffects).toBe(1);
    expect(join(dataDir, "rudimentary.db")).toBeTruthy();
  });

  it("retries a failing state, then surfaces the failure and can be retried by hand", async () => {
    let attempts = 0;
    let healthy = false;
    const wf = defineWorkflow({
      name: "flaky",
      input: z.object({}),
      initial: "call",
      states: {
        call: {
          next: ["done"],
          retry: { max: 1, backoff: 10 },
          run: () => {
            attempts++;
            if (!healthy) throw new Error("upstream down");
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(config(wf)));
    rt.start();
    const { routine } = rt.engine.start("flaky", { input: {} }, "test");
    const failure = await until(() => rt.store.attention.list({ status: "open" })[0], "failure item");
    expect(failure.kind).toBe("failure");
    expect(attempts).toBe(2);
    expect(rt.store.routines.get(routine.id)?.status).toBe("failed");

    healthy = true;
    await rt.engine.retry(routine.id, "test");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done after retry");
    expect(rt.store.attention.list({ status: "open" })).toHaveLength(0);
  });

  it("refuses moves outside `next` and moves guarded by criteria", async () => {
    let ready = false;
    const wf = defineWorkflow({
      name: "manual",
      input: z.object({}),
      initial: "idle",
      states: {
        idle: { next: ["go"] }, // no run: waits for a human
        go: { next: ["done"], guard: () => (ready ? true : "not ready"), run: () => "done" },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(config(wf)));
    rt.start();
    const { routine } = rt.engine.start("manual", { input: {} }, "test");
    await until(() => rt.store.waits.pending({ routineId: routine.id }).length === 1, "manual wait");
    await expect(rt.engine.transition(routine.id, "done", { by: "test" })).rejects.toThrow(/cannot move/);
    await expect(rt.engine.transition(routine.id, "go", { by: "test" })).rejects.toThrow(/not ready/);
    ready = true;
    await rt.engine.transition(routine.id, "go", { by: "test" });
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    expect(rt.store.waits.pending({ routineId: routine.id })).toHaveLength(0);
  });

  it("cancels a routine and its waits", async () => {
    const rt = track(runtime(config(approvalFlow)));
    rt.start();
    const { routine } = rt.engine.start("approve", { input: { what: "x" } }, "test");
    await until(() => rt.store.attention.list({ status: "open" })[0], "approval item");
    await rt.engine.cancel(routine.id, "test");
    expect(rt.store.routines.get(routine.id)?.status).toBe("cancelled");
    expect(rt.store.attention.list({ status: "open" })).toHaveLength(0);
  });
});

describe("events, triggers and signals", () => {
  const ticket = defineTopic({ name: "ticket", schema: z.object({ id: z.number(), status: z.string() }) });
  const follow = defineWorkflow({
    name: "follow",
    input: z.object({ id: z.number() }),
    data: z.object({ outcome: z.string().default("") }),
    initial: "watch",
    states: {
      watch: {
        next: ["done"],
        async run(ctx) {
          const closed = await ctx.wait.event<{ status: string }>("ticket", { where: { id: ctx.input.id, status: "closed" }, timeout: 2000 });
          const go = await ctx.wait.signal("go", { timeout: 2000 });
          await ctx.patch({ outcome: `${closed.timedOut ? "timeout" : closed.value.payload.status}/${go.timedOut ? "timeout" : JSON.stringify(go.value)}` });
          return "done";
        },
      },
      done: { terminal: true },
    },
  });
  const cfg = defineConfig({
    modules: [defineModule({ name: "t", topics: [ticket], workflows: [follow] })],
    defaultRunner: "fake",
    triggers: [
      eventTrigger<{ id: number; status: string }>({
        name: "open-ticket",
        workflow: "follow",
        on: { event: "ticket", where: { status: "open" } },
        start: (e) => ({ key: String(e.payload.id), input: { id: e.payload.id } }),
      }),
    ],
  });

  it("starts one routine per key, wakes it on a matching event and a signal", async () => {
    const rt = track(runtime(cfg));
    rt.start();
    rt.bus.publish("ticket", { id: 7, status: "open" }, "test");
    rt.bus.publish("ticket", { id: 7, status: "open" }, "test"); // duplicate: same key
    const r = await until(() => rt.store.routines.list()[0], "routine from trigger");
    await until(() => rt.store.waits.pending({ routineId: r.id }).length === 1, "event wait");
    expect(rt.store.routines.list()).toHaveLength(1);

    rt.bus.publish("ticket", { id: 8, status: "closed" }, "test"); // other ticket: ignored
    rt.bus.publish("ticket", { id: 7, status: "closed" }, "test");
    await until(() => rt.store.waits.pending({ routineId: r.id })[0]?.kind === "event" && rt.store.waits.pending({ routineId: r.id })[0]?.topic === "routine.signal", "signal wait");
    rt.bus.publish("routine.signal", { routineId: r.id, name: "go", data: { n: 1 } }, "test", { external: true });

    const done = await until(() => rt.store.routines.get(r.id)?.status === "done" && rt.store.routines.get(r.id), "done");
    expect(done.data).toEqual({ outcome: 'closed/{"n":1}' });
  });

  it("goes through a stream of events with after: seq, missing none", async () => {
    const stream = defineWorkflow({
      name: "stream",
      input: z.object({}),
      data: z.object({ seen: z.array(z.string()).default([]) }),
      initial: "read",
      states: {
        read: {
          next: ["done"],
          async run(ctx) {
            let after: number | undefined;
            const seen: string[] = [];
            for (;;) {
              const r = await ctx.wait.event<{ id: number; status: string }>("ticket", { where: { id: 1 }, ...(after === undefined ? {} : { after }) });
              if (r.timedOut) throw new Error("no timeout set");
              after = r.value.seq;
              seen.push(r.value.payload.status);
              if (r.value.payload.status === "closed") break;
            }
            await ctx.patch({ seen });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(defineConfig({ ...cfg, triggers: [], modules: [...cfg.modules, defineModule({ name: "s", workflows: [stream] })] })));
    rt.start();
    const { routine } = rt.engine.start("stream", { input: {} }, "test");
    await until(() => rt.store.waits.pending({ routineId: routine.id }).length === 1, "event wait");
    // Published together: the loop handles the first, then waits again from its seq and still gets the rest.
    rt.bus.publish("ticket", { id: 1, status: "review" }, "test");
    rt.bus.publish("ticket", { id: 2, status: "other" }, "test");
    rt.bus.publish("ticket", { id: 1, status: "comment" }, "test");
    rt.bus.publish("ticket", { id: 1, status: "closed" }, "test");
    const done = await until(() => rt.store.routines.get(routine.id)?.status === "done" && rt.store.routines.get(routine.id), "done");
    expect(done.data).toEqual({ seen: ["review", "comment", "closed"] });
  });

  it("a signal sent once the routine is in a state counts before the state registers its wait, but only for one wait", async () => {
    // The state is visible (routine.state) before its run registers the wait:
    // a sender that reacts to the state, like a follow-up to an idle chat, sends in that gap.
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const relay = defineWorkflow({
      name: "relay",
      input: z.object({}),
      data: z.object({ got: z.array(z.number()).default([]) }),
      initial: "first",
      states: {
        first: {
          next: ["second"],
          async run(ctx) {
            const go = await ctx.wait.signal("go", { schema: z.object({ n: z.number() }) });
            if (go.timedOut) throw new Error("no timeout set");
            await ctx.patch({ got: [go.value.n] });
            return "second";
          },
        },
        second: {
          next: ["done"],
          async run(ctx) {
            await ctx.step("hold", () => gate);
            const got = [...ctx.data.got];
            for (let i = 0; i < 2; i++) {
              const go = await ctx.wait.signal("go", { schema: z.object({ n: z.number() }) });
              if (go.timedOut) throw new Error("no timeout set");
              got.push(go.value.n);
              await ctx.patch({ got });
            }
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(config(relay)));
    rt.start();
    const { routine } = rt.engine.start("relay", { input: {} }, "test");
    const get = () => rt.store.routines.get(routine.id);
    rt.engine.signal(routine.id, "go", { n: 1 }, "test");
    await until(() => get()?.state === "second", "second");
    rt.engine.signal(routine.id, "go", { n: 2 }, "test"); // its wait is not registered yet
    open();
    // The first wait takes 2; the second does not fire on 2 again.
    await until(() => (get()?.data as { got: number[] }).got.length === 2, "the early signal");
    await until(() => rt.store.waits.pending({ routineId: routine.id }).length === 1, "the second wait");
    expect((get()?.data as { got: number[] }).got).toEqual([1, 2]);
    rt.engine.signal(routine.id, "go", { n: 3 }, "test");
    await until(() => get()?.status === "done", "done");
    expect((get()?.data as { got: number[] }).got).toEqual([1, 2, 3]);
  });

  it("times out waits", async () => {
    const rt = track(runtime(cfg));
    rt.start();
    const { routine } = rt.engine.start("follow", { input: { id: 1 } }, "test");
    const done = await until(() => rt.store.routines.get(routine.id)?.status === "done" && rt.store.routines.get(routine.id), "done", 8000);
    expect(done.data).toEqual({ outcome: "timeout/timeout" });
  });

  it("validates payloads and refuses internal topics from outside", () => {
    const rt = track(runtime(cfg));
    expect(() => rt.bus.publish("ticket", { id: "x" }, "test")).toThrow(/invalid payload/);
    expect(() => rt.bus.publish("ticket", { id: 1, status: "open" }, "api", { external: true })).toThrow(/cannot be published/);
    expect(() => rt.bus.publish("nope", {}, "test")).toThrow(/unknown topic/);
  });

  it("catches up on events published while the process was down", async () => {
    const dataDir = tempDir();
    const a = runtime(cfg, { dataDir });
    a.start();
    await a.stop();
    const b = track(runtime(cfg, { dataDir }));
    // Published "while down": appended before the scheduler pumps the trigger cursor.
    b.store.events.append({ topic: "ticket", payload: { id: 9, status: "open" }, source: "test", space: null, at: Date.now() });
    b.start();
    await until(() => b.store.routines.list()[0], "routine from backlog");
  });
});

describe("agent sessions", () => {
  it("starts a session through the runner port and waits for it to end", async () => {
    const runner = new FakeRunner();
    const wf = defineWorkflow({
      name: "agent",
      input: z.object({}),
      data: z.object({ exit: z.number().nullable().default(null) }),
      initial: "work",
      states: {
        work: {
          next: ["done"],
          async run(ctx) {
            const res = await ctx.agent.run({ profile: "claude", mode: "batch", description: "do it", prompt: ctx.signalCommand("x") });
            await ctx.patch({ exit: res.exitCode });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(config(wf), { adapters: { runners: [runner] } }));
    rt.start();
    const { routine } = rt.engine.start("agent", { input: {} }, "test");
    const session = await until(() => rt.store.sessions.list({ routineId: routine.id })[0], "session");
    expect(runner.started[0]?.prompt).toBe(`rudimentary signal ${routine.id} x`);

    runner.ask("s1", "which database?");
    await until(() => rt.queries.attention().sessions.length === 1, "session asks for attention");

    runner.end("s1", 3);
    const done = await until(() => rt.store.routines.get(routine.id)?.status === "done" && rt.store.routines.get(routine.id), "done");
    expect(done.data).toEqual({ exit: 3 });
    expect(rt.store.sessions.get(session.id)?.status).toBe("ended");
    expect(runner.started).toHaveLength(1);
  });
});

describe("pausing a routine: step mode and breakpoints", () => {
  const steps = defineWorkflow({
    name: "steps",
    input: z.object({}),
    initial: "wait",
    states: {
      wait: {
        next: ["a"],
        async run(ctx) {
          await ctx.wait.signal("go");
          return { to: "a", reason: "told to" };
        },
      },
      a: { next: ["b", "c"], run: () => "b" },
      b: { next: ["c"], run: () => "c" },
      c: { next: ["done"], run: () => "done" },
      done: { terminal: true },
    },
  });
  const moves = (rt: Rt, id: string) =>
    rt.store.history
      .list(id)
      .filter((h) => h.kind === "transition")
      .map((h) => `${h.from}>${h.to}`)
      .reverse();
  /** Send "go" once the routine waits for it (a signal sent earlier is not seen). */
  const go = async (rt: Rt, id: string) => {
    await until(() => rt.store.waits.pending({ routineId: id }).some((w) => w.kind === "event"), "waiting for go");
    rt.engine.signal(id, "go", {}, "test");
  };
  const heldAt = (rt: Rt, id: string) => {
    const r = rt.store.routines.get(id);
    const w = r && rt.store.waits.byKey(id, r.visit, "__hold");
    return w?.status === "pending" ? w : undefined;
  };

  it("in step mode holds before every move the workflow makes, with the move it chose; continue makes it", async () => {
    const rt = track(runtime(config(steps)));
    rt.start();
    const { routine } = rt.engine.start("steps", { input: {} }, "test");
    rt.engine.setControl(routine.id, { step: true }, "test");
    await go(rt, routine.id);
    const first = await until(() => heldAt(rt, routine.id), "held before wait>a");
    expect(first.spec).toEqual({ from: "wait", to: "a", reason: "told to" });
    expect(rt.store.routines.get(routine.id)?.state).toBe("wait");

    rt.engine.continue(routine.id, "test");
    await until(() => heldAt(rt, routine.id)?.spec && rt.store.routines.get(routine.id)?.state === "a", "held in a");
    expect(heldAt(rt, routine.id)?.spec).toMatchObject({ from: "a", to: "b" });

    // Override: move by hand somewhere else; the hold is abandoned with the visit.
    await rt.engine.transition(routine.id, "c", { by: "test" });
    await until(() => rt.store.routines.get(routine.id)?.state === "c" && heldAt(rt, routine.id), "held in c");

    // Step mode off lets the held move go, and nothing holds after it.
    expect(rt.engine.setControl(routine.id, { step: false }, "test")).toEqual({ step: false, breakpoints: [] });
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    expect(moves(rt, routine.id)).toEqual(["wait>a", "a>c", "c>done"]);
    expect(() => rt.engine.continue(routine.id, "test")).toThrow(/not held/);
  });

  it("holds only before moves into a breakpoint; unknown states are refused", async () => {
    const rt = track(runtime(config(steps)));
    rt.start();
    const { routine } = rt.engine.start("steps", { input: {} }, "test");
    expect(() => rt.engine.setControl(routine.id, { breakpoints: ["nope"] }, "test")).toThrow(/unknown state/);
    rt.engine.setControl(routine.id, { breakpoints: ["c"] }, "test");
    await go(rt, routine.id);
    const held = await until(() => heldAt(rt, routine.id), "held before c");
    expect(held.spec).toMatchObject({ from: "b", to: "c" });
    expect(rt.store.routines.get(routine.id)?.control).toEqual({ step: false, breakpoints: ["c"] });
    rt.engine.continue(routine.id, "test");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    expect(moves(rt, routine.id)).toEqual(["wait>a", "a>b", "b>c", "c>done"]);
  });

  it("a hold survives a restart: the visit replays to the same pause", async () => {
    const dataDir = tempDir();
    const rt = runtime(config(steps), { dataDir });
    rt.start();
    const { routine } = rt.engine.start("steps", { input: {} }, "test");
    rt.engine.setControl(routine.id, { breakpoints: ["b"] }, "test");
    await go(rt, routine.id);
    await until(() => heldAt(rt, routine.id), "held before b");
    await rt.stop();
    const again = track(runtime(config(steps), { dataDir }));
    again.start();
    await until(() => heldAt(again, routine.id), "held again");
    expect(again.store.routines.get(routine.id)?.state).toBe("a");
    again.engine.continue(routine.id, "test");
    await until(() => again.store.routines.get(routine.id)?.status === "done", "done");
    expect(moves(again, routine.id)).toEqual(["wait>a", "a>b", "b>c", "c>done"]);
  });
});
