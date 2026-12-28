import { afterEach, describe, expect, it } from "vitest";
import { agentQuestion, defineConfig, defineJob, defineModule, defineTopic, defineWorkflow, eventTrigger, job, pool, questionFields, renderReview, suggest, z } from "../src/sdk/index.ts";
import type { Config, PoolDef } from "../src/sdk/index.ts";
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

const ws = z.object({ ws: z.string(), n: z.number().default(0) });

/** queued → work (holds agents + agents/<ws>) → after (waits for a human) → done */
const work = defineWorkflow({
  name: "work",
  input: ws,
  initial: "work",
  states: {
    work: { next: ["after"], uses: (ctx) => ["agents", `agents/${ctx.input.ws}`], run: (ctx) => ctx.wait.signal("go").then(() => "after" as const) },
    after: { next: ["done"] },
    done: { terminal: true },
  },
});

function cfg(pools: PoolDef[], ...extra: Parameters<typeof defineModule>[0]["workflows"] & object): Config {
  return defineConfig({ modules: [defineModule({ name: "t", workflows: [work, ...extra] })], defaultRunner: "fake", pools });
}

const state = (rt: Rt, id: string) => rt.store.routines.get(id);
const holds = (rt: Rt, id: string) => rt.store.leases.held({ routineId: id }).map((l) => l.pool).sort();

describe("pools", () => {
  it("queues routines beyond a pool's limit and admits them as slots free up", async () => {
    const rt = track(runtime(cfg([pool("agents", { limit: 2 }), pool("agents/*", { limit: 5 })])));
    rt.start();
    const ids = ["a", "b", "c"].map((k) => rt.engine.start("work", { input: { ws: "acme" }, key: k }, "test").routine.id);
    const [a, b, c] = ids as [string, string, string];
    await until(() => holds(rt, a).length === 2 && holds(rt, b).length === 2, "two admitted");
    const queued = await until(() => rt.store.waits.pending({ routineId: c, kind: "slot" })[0]?.progress ?? undefined, "third queued with a reason");
    expect(JSON.stringify(queued)).toMatch(/agents: 2 of 2 in use/);

    // a leaves the state that holds the slots: c gets them
    rt.engine.signal(a, "go", undefined, "test");
    await until(() => state(rt, a)?.state === "after", "a moved on");
    expect(holds(rt, a)).toEqual([]);
    await until(() => holds(rt, c).length === 2, "c admitted");
  });

  it("limits each member of a family separately", async () => {
    const rt = track(runtime(cfg([pool("agents", { limit: 10 }), pool("agents/*", { limit: 1 })])));
    rt.start();
    const soi1 = rt.engine.start("work", { input: { ws: "acme" }, key: "1" }, "test").routine.id;
    const soi2 = rt.engine.start("work", { input: { ws: "acme" }, key: "2" }, "test").routine.id;
    const other = rt.engine.start("work", { input: { ws: "storefront" }, key: "3" }, "test").routine.id;
    await until(() => holds(rt, soi1).length === 2 && holds(rt, other).length === 2, "one per workspace");
    await new Promise((r) => setTimeout(r, 100));
    expect(holds(rt, soi2)).toEqual([]);
    expect(rt.engine.pools.usage().find((p) => p.name === "agents/acme")?.queued).toEqual([soi2]);
  });

  it("applies rate limits, priorities and temporary overrides", async () => {
    const rt = track(runtime(cfg([pool("agents", { perHour: 1 }), pool("agents/*", {})])));
    rt.start();
    const first = rt.engine.start("work", { input: { ws: "x" }, key: "1" }, "test").routine.id;
    await until(() => holds(rt, first).length === 2, "first admitted");
    const low = rt.engine.start("work", { input: { ws: "x" }, key: "2" }, "test").routine.id;
    const high = rt.engine.start("work", { input: { ws: "x" }, key: "3", priority: 5 }, "test").routine.id;
    const why = await until(() => rt.store.waits.pending({ routineId: low, kind: "slot" })[0]?.progress ?? undefined, "rate limited");
    expect(JSON.stringify(why)).toMatch(/1 of 1 starts in the last hour/);

    // allow one more start for a while: the higher priority one goes first
    rt.engine.pools.setOverride("agents", { perHour: 2, until: Date.now() + 60_000, by: "test" });
    rt.engine.admit();
    await until(() => holds(rt, high).length === 2, "high priority admitted");
    expect(holds(rt, low)).toEqual([]);
  });

  it("keeps slots across a restart and refuses unknown pools at load time", async () => {
    const dataDir = tempDir();
    const pools = [pool("agents", { limit: 1 }), pool("agents/*", {})];
    const a = runtime(cfg(pools), { dataDir });
    a.start();
    const id = a.engine.start("work", { input: { ws: "x" } }, "test").routine.id;
    await until(() => holds(a, id).length === 2, "admitted");
    await a.stop();
    const b = track(runtime(cfg(pools), { dataDir }));
    b.start();
    const other = b.engine.start("work", { input: { ws: "x" }, key: "other" }, "test").routine.id;
    await until(() => b.store.waits.pending({ routineId: other, kind: "slot" }).length === 1, "other queued");
    expect(holds(b, id)).toEqual(["agents", "agents/x"]);

    const bad = defineWorkflow({ name: "bad", input: z.object({}), initial: "a", states: { a: { next: ["b"], uses: ["gpus"] }, b: { terminal: true } } });
    expect(() => runtime(cfg(pools, bad))).toThrow(/unknown pool: gpus/);
  });
});

describe("forms, reviews and typed signals", () => {
  it("waits for a form and returns the parsed values", async () => {
    const wf = defineWorkflow({
      name: "ask",
      input: z.object({}),
      data: z.object({ answer: z.string().default("") }),
      initial: "ask",
      states: {
        ask: {
          next: ["done"],
          async run(ctx) {
            const v = await ctx.wait.input({ title: "Questions", body: "Which DB?", schema: z.object({ db: z.enum(["pg", "sqlite"]), why: z.string().default("") }) });
            await ctx.patch({ answer: `${v.db}:${v.why}` });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(cfg([], wf)));
    rt.start();
    const { routine } = rt.engine.start("ask", { input: {} }, "test");
    const item = await until(() => rt.store.attention.list({ status: "open" })[0], "form");
    expect(item.kind).toBe("input");
    expect(JSON.stringify(item.spec)).toMatch(/"enum":\["pg","sqlite"\]/);
    expect(() => rt.engine.answer(item.id, { values: { db: "mysql" } }, "test")).toThrow(/invalid values/);
    rt.engine.answer(item.id, { values: { db: "pg" } }, "test");
    await until(() => state(rt, routine.id)?.status === "done", "done");
    expect(state(rt, routine.id)?.data).toEqual({ answer: "pg:" });
  });

  it("turns an agent's questions into a form: options as suggestions, any typed value accepted", async () => {
    const asked = [
      { id: "category", question: "Which category is **Ataj**?", options: ["expenses:Food", "expenses:Leisure"], default: "expenses:Food" },
      { id: "note", question: "Anything else?", default: "-" },
      { id: "pick", question: "Must answer", options: ["a", "b"] },
    ];
    const wf = defineWorkflow({
      name: "suggest",
      input: z.object({}),
      data: z.object({ got: z.record(z.string(), z.string()).default({}) }),
      initial: "ask",
      states: {
        ask: {
          next: ["done"],
          async run(ctx) {
            const v = await ctx.wait.input({ title: "Questions", schema: z.object({ ...questionFields(asked), extra: suggest(["x", "y"]).default("x") }) });
            await ctx.patch({ got: v });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(cfg([], wf)));
    rt.start();
    const { routine } = rt.engine.start("suggest", { input: {} }, "test");
    const item = await until(() => rt.store.attention.list({ status: "open" })[0], "form");
    const props = (item.spec as { schema: { properties: Record<string, Record<string, unknown>> } }).schema.properties;
    expect(props["category"]).toMatchObject({ type: "string", suggestions: ["expenses:Food", "expenses:Leisure"], default: "expenses:Food", description: "Which category is **Ataj**?" });
    expect(props["note"]?.["suggestions"]).toBeUndefined();
    expect(props["extra"]).toMatchObject({ suggestions: ["x", "y"], default: "x" });
    expect(() => rt.engine.answer(item.id, { values: { category: "expenses:Food" } }, "test")).toThrow(/invalid values/); // pick has no default
    rt.engine.answer(item.id, { values: { category: "expenses:Business Investment", pick: "c" } }, "test");
    await until(() => state(rt, routine.id)?.status === "done", "done");
    expect(state(rt, routine.id)?.data).toEqual({ got: { category: "expenses:Business Investment", note: "-", pick: "c", extra: "x" } });
    expect(() => agentQuestion.parse({ id: "Bad Id", question: "?" })).toThrow();
  });

  it("reviews a document with line comments across rounds, and renders them for an agent", async () => {
    const seen: string[] = [];
    const wf = defineWorkflow({
      name: "rev",
      input: z.object({}),
      data: z.object({ round: z.number().default(0) }),
      initial: "write",
      states: {
        write: { next: ["review"], run: async (ctx) => (await ctx.patch({ round: ctx.data.round + 1 }), "review" as const) },
        review: {
          next: ["write", "done"],
          async run(ctx) {
            const body = `# Plan\n\nstep one\nstep two (round ${String(ctx.data.round)})\n`;
            const r = await ctx.wait.review({ title: "Plan", document: "plan", body, replies: [{ thread: "t1", status: "addressed", note: "done" }], meta: { loop: "plan", summary: ctx.data.round } });
            seen.push(renderReview(r));
            return r.decision === "approve" ? "done" : "write";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(cfg([], wf)));
    rt.start();
    const { routine } = rt.engine.start("rev", { input: {} }, "test");
    const first = await until(() => rt.store.attention.list({ status: "open" })[0], "review 1");
    expect(first.kind).toBe("review");
    expect(first.spec).toMatchObject({ document: "plan", version: 1, previous: null });
    rt.engine.answer(
      first.id,
      { decision: "rework", comment: "tighten it", threads: [{ id: "t1", anchor: { start: 4, end: 4, quote: "step two (round 1)" }, body: "Why two steps?" }] },
      "test",
    );
    const second = await until(() => rt.store.attention.list({ status: "open" })[0], "review 2");
    expect(second.spec).toMatchObject({ version: 2, previous: { version: 1, replies: [{ thread: "t1", status: "addressed" }] } });
    expect(rt.store.documents.list(routine.id).map((d) => d.version)).toEqual([1, 2]);
    // Where each version came from is kept on it, next to review: true.
    expect(rt.store.documents.get(routine.id, "plan", 2)?.meta).toEqual({ loop: "plan", summary: 2, review: true });
    expect(() => rt.engine.answer(second.id, { decision: "ship it" }, "test")).toThrow(/decision must be one of/);
    rt.engine.answer(second.id, { decision: "approve" }, "test");
    await until(() => state(rt, routine.id)?.status === "done", "done");

    expect(seen[0]).toContain("# Review of plan v1: rework");
    expect(seen[0]).toContain("### t1: line 4\n\n> step two (round 1)\n\nWhy two steps?");
  });

  it("reviews a diff: the format and description reach the dashboard, comments on code reach the agent with file and line", async () => {
    const seen: string[] = [];
    const body = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,2 @@", " const x = 1;", "-const y = 2;", "+const y = 3;"].join("\n");
    const wf = defineWorkflow({
      name: "pr",
      input: z.object({}),
      initial: "review",
      states: {
        review: {
          next: ["done"],
          async run(ctx) {
            const r = await ctx.wait.review({ title: "PR", document: "pr", body, format: "diff", description: "[PR](https://github.com/o/r/pull/1)", options: ["merge", "rework"] });
            seen.push(renderReview(r));
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(cfg([], wf)));
    rt.start();
    const { routine } = rt.engine.start("pr", { input: {} }, "test");
    const item = await until(() => rt.store.attention.list({ status: "open" })[0], "review");
    expect(item.spec).toMatchObject({ document: "pr", version: 1, format: "diff", description: "[PR](https://github.com/o/r/pull/1)" });
    expect(() =>
      rt.engine.answer(item.id, { decision: "rework", threads: [{ id: "c1", anchor: { start: 7, end: 7, quote: "+const y = 3;", side: "middle" }, body: "x" }] }, "test"),
    ).toThrow();
    rt.engine.answer(
      item.id,
      {
        decision: "rework",
        threads: [{ id: "c1", anchor: { start: 6, end: 7, quote: "-const y = 2;\n+const y = 3;", file: "src/a.ts", side: "new", line: 2, endLine: 2 }, body: "Why 3?" }],
      },
      "test",
    );
    await until(() => state(rt, routine.id)?.status === "done", "done");
    expect(seen[0]).toContain("## Comments on the code");
    expect(seen[0]).toContain("### c1: `src/a.ts` line 2\n\n```diff\n-const y = 2;\n+const y = 3;\n```\n\nWhy 3?");
  });

  it("refuses signals whose data does not match the schema", async () => {
    const wf = defineWorkflow({
      name: "sig",
      input: z.object({}),
      data: z.object({ pr: z.string().default("") }),
      initial: "wait",
      states: {
        wait: {
          next: ["done"],
          async run(ctx) {
            const r = await ctx.wait.signal("done", { schema: z.object({ pr: z.url() }) });
            if (!r.timedOut) await ctx.patch({ pr: r.value.pr });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(cfg([], wf)));
    rt.start();
    const { routine } = rt.engine.start("sig", { input: {} }, "test");
    await until(() => rt.store.waits.pending({ routineId: routine.id }).length === 1, "waiting");
    expect(() => rt.engine.signal(routine.id, "done", { pr: "not a url" }, "test")).toThrow(/refused/);
    rt.engine.signal(routine.id, "done", { pr: "https://github.com/o/r/pull/1" }, "test");
    await until(() => state(rt, routine.id)?.status === "done", "done");
    expect(state(rt, routine.id)?.data).toEqual({ pr: "https://github.com/o/r/pull/1" });
  });
});

describe("event handlers, child routines and stopping sessions", () => {
  const ticket = defineTopic({ name: "ticket", schema: z.object({ url: z.string(), status: z.string() }) });

  it("moves or cancels a routine on an event in any state, and stops its sessions on cancel", async () => {
    const runner = new FakeRunner();
    const wf = defineWorkflow({
      name: "tk",
      input: z.object({ url: z.string() }),
      initial: "plan",
      on: [
        { event: "ticket", where: (ctx) => ({ url: ctx.input.url, status: "Todo" }), cancel: true, reason: "moved back to Todo" },
        { event: "ticket", where: (ctx) => ({ url: ctx.input.url, status: "closed" }), goto: "done" },
      ],
      states: {
        plan: { next: ["impl"], run: () => "impl" },
        impl: {
          next: ["done"],
          async run(ctx) {
            await ctx.agent.start({ profile: "x", mode: "interactive", description: "impl" });
            await ctx.wait.signal("never");
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const config = defineConfig({ modules: [defineModule({ name: "t", topics: [ticket], workflows: [wf] })], defaultRunner: "fake" });
    const rt = track(runtime(config, { adapters: { runners: [runner] } }));
    rt.start();
    const a = rt.engine.start("tk", { input: { url: "u1" } }, "test").routine.id;
    const b = rt.engine.start("tk", { input: { url: "u2" } }, "test").routine.id;
    await until(() => rt.store.sessions.list({ routineId: a }).length === 1 && rt.store.sessions.list({ routineId: b }).length === 1, "sessions");

    rt.bus.publish("ticket", { url: "u1", status: "closed" }, "test");
    rt.bus.publish("ticket", { url: "u2", status: "Todo" }, "test");
    await until(() => state(rt, a)?.status === "done" && state(rt, b)?.status === "cancelled", "handled");
    expect(rt.store.history.list(b)[0]?.message).toBe("moved back to Todo");
    await until(() => runner.stopped.length === 1, "session stopped");
    expect(runner.stopped).toEqual(["s2"]);
  });

  it("a handler's patch carries the event into data, for the state it goes to", async () => {
    const wf = defineWorkflow({
      name: "tp",
      input: z.object({ url: z.string() }),
      data: z.object({ seen: z.string().default(""), went: z.string().default("") }),
      initial: "wait",
      on: [{ event: "ticket", where: (ctx) => ({ url: ctx.input.url }), in: ["wait"], goto: "after", patch: (e) => ({ seen: (e.payload as { status: string }).status }) }],
      states: {
        wait: { next: ["after"], run: async (ctx) => (await ctx.wait.signal("never"), "after" as const) },
        after: { next: ["done"], run: async (ctx) => (await ctx.patch({ went: `after ${ctx.data.seen}` }), "done" as const) },
        done: { terminal: true },
      },
    });
    const config = defineConfig({ modules: [defineModule({ name: "t", topics: [ticket], workflows: [wf] })] });
    const rt = track(runtime(config));
    rt.start();
    const id = rt.engine.start("tp", { input: { url: "u1" } }, "test").routine.id;
    await until(() => rt.store.waits.pending({ routineId: id, topic: "routine.signal" }).length === 1, "waiting");
    rt.bus.publish("ticket", { url: "u1", status: "review" }, "test");
    await until(() => state(rt, id)?.status === "done", "done");
    expect(state(rt, id)?.data).toEqual({ seen: "review", went: "after review" });
  });

  it("starts child routines and waits for them", async () => {
    const child = defineWorkflow({
      name: "child",
      input: z.object({ n: z.number() }),
      data: z.object({ sq: z.number().default(0) }),
      initial: "go",
      states: { go: { next: ["done"], run: async (ctx) => (await ctx.patch({ sq: ctx.input.n ** 2 }), "done" as const) }, done: { terminal: true } },
    });
    const parent = defineWorkflow({
      name: "parent",
      input: z.object({}),
      data: z.object({ sum: z.number().default(0) }),
      initial: "fan",
      states: {
        fan: {
          next: ["done"],
          async run(ctx) {
            const ids = [await ctx.routines.start("child", { input: { n: 2 }, key: "2" }), await ctx.routines.start("child", { input: { n: 3 }, key: "3" })];
            const results = await Promise.all(ids.map((id) => ctx.wait.routine(id)));
            await ctx.patch({ sum: results.reduce((s, r) => s + ((r.data as { sq: number }).sq), 0) });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(cfg([], child, parent)));
    rt.start();
    const { routine } = rt.engine.start("parent", { input: {} }, "test");
    await until(() => state(rt, routine.id)?.status === "done", "parent done");
    expect(state(rt, routine.id)?.data).toEqual({ sum: 13 });
    expect(rt.store.routines.list({ parentId: routine.id })).toHaveLength(2);
  });

  it("times out waiting for a child routine, and the child keeps running", async () => {
    const slow = defineWorkflow({
      name: "slow",
      input: z.object({}),
      initial: "hold",
      states: { hold: { next: ["done"], run: async (ctx) => (await ctx.wait.signal("go"), "done" as const) }, done: { terminal: true } },
    });
    const parent = defineWorkflow({
      name: "parent",
      input: z.object({}),
      data: z.object({ first: z.string().default(""), second: z.string().default("") }),
      initial: "fan",
      states: {
        fan: {
          next: ["done"],
          async run(ctx) {
            const id = await ctx.routines.start("slow", { input: {}, key: "s" });
            const first = await ctx.wait.routine(id, { timeout: 50 });
            await ctx.patch({ first: first.timedOut ? "timeout" : first.value.status });
            const second = await ctx.wait.routine(id, { timeout: "1h" });
            await ctx.patch({ second: second.timedOut ? "timeout" : second.value.status });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(cfg([], slow, parent)));
    rt.start();
    const { routine } = rt.engine.start("parent", { input: {} }, "test");
    const child = await until(() => rt.store.routines.list({ parentId: routine.id })[0], "child");
    await until(() => state(rt, routine.id)?.data && (state(rt, routine.id)?.data as { first: string }).first === "timeout", "first wait timed out");
    expect(state(rt, child.id)?.status).not.toBe("done");
    rt.bus.publish("routine.signal", { routineId: child.id, name: "go", data: null }, "test", { external: true });
    await until(() => state(rt, routine.id)?.status === "done", "parent done");
    expect(state(rt, routine.id)?.data).toEqual({ first: "timeout", second: "done" });
  });
});

describe("declared emits and the topic catalog", () => {
  const ping = defineTopic({ name: "t.ping", description: "a ping", schema: z.object({ n: z.number() }) });
  const pong = defineTopic({ name: "t.pong", schema: z.json() });
  const pinger = defineJob({
    name: "pinger",
    config: z.object({ topic: z.string().default("t.ping") }),
    emits: [ping.name],
    run(ctx, c) {
      ctx.publish(c.topic, { n: 1 });
      return Promise.resolve();
    },
  });
  const listener = defineWorkflow({
    name: "listener",
    input: z.object({ who: z.string().describe("who to greet") }),
    initial: "wait",
    emits: [pong.name],
    on: [{ event: ping.name, cancel: true, reason: "pinged" }],
    states: { wait: {}, done: { terminal: true } },
  });
  const mod = defineModule({ name: "t", topics: [ping, pong], jobs: [pinger], workflows: [listener] });
  const conf = (topic = "t.ping") =>
    defineConfig({
      modules: [mod],
      defaultRunner: "fake",
      jobs: [job("p", pinger, { config: { topic }, schedule: { every: "1h" }, runOnStart: false })],
      triggers: [eventTrigger({ name: "on-ping", workflow: "listener", on: { event: ping.name }, start: () => ({ input: { who: "x" } }) })],
    });

  it("refuses an emits list that names an unknown topic", () => {
    const bad = defineJob({ name: "bad", config: z.object({}), emits: ["t.nope"], run: () => Promise.resolve() });
    expect(() => runtime(defineConfig({ modules: [defineModule({ name: "b", jobs: [bad] })], jobs: [job("b", bad, { config: {}, schedule: { every: "1h" } })] }))).toThrow(
      /emits unknown topic t\.nope/,
    );
  });

  it("fails a job that publishes a topic it did not declare", async () => {
    const rt = track(runtime(conf("t.pong")));
    await rt.scheduler.runJob("p");
    const failed = rt.store.events.recent({ topic: "job.failed" });
    expect(failed[0]?.payload).toMatchObject({ job: "p", error: expect.stringMatching(/not in its emits/) as unknown });
    expect(rt.store.events.recent({ topic: "t.pong" })).toHaveLength(0);
  });

  it("lists who publishes and consumes each topic, with schemas", () => {
    const rt = track(runtime(conf()));
    const topics = rt.queries.topics();
    const t = topics.find((x) => x.name === "t.ping");
    expect(t?.emittedBy).toEqual([{ kind: "job", name: "p" }]);
    expect(t?.consumedBy).toEqual(expect.arrayContaining([{ kind: "workflow", name: "listener" }, { kind: "trigger", name: "on-ping" }]));
    expect(t?.schema).toMatchObject({ type: "object", properties: { n: { type: "number" } } });
    expect(topics.find((x) => x.name === "t.pong")?.emittedBy).toEqual([{ kind: "workflow", name: "listener" }]);

    const jobs = rt.queries.jobs();
    expect(jobs.jobs[0]).toMatchObject({ emits: ["t.ping"], configSchema: { type: "object" } });
    expect(jobs.triggers[0]).toMatchObject({ kind: "event", on: { event: "t.ping" } });

    const wf = rt.queries.workflows().find((w) => w.name === "listener");
    expect(wf).toMatchObject({ emits: ["t.pong"], startedBy: ["on-ping"], handlers: [{ event: "t.ping", cancel: true, reason: "pinged" }] });
    expect(wf?.input).toMatchObject({ properties: { who: { description: "who to greet" } } });
  });
});
