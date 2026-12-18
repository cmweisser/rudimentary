import { readFileSync } from "node:fs";
import { expect, expectTypeOf, it } from "vitest";
import { testRuntime, until } from "../src/app/testing.ts";
import {
  defineJob, defineModule, defineSignal, defineTopic, defineWorkflow, eventTrigger, job, workflowRef, z,
  type EventRecord, type JobContext, type StateContext, type WaitResult, type WorkflowRef,
} from "../src/sdk/index.ts";

const ticketTopic = defineTopic({ name: "t.ticket", schema: z.object({ id: z.string(), status: z.literal("ready") }) });
type Ticket = z.output<typeof ticketTopic.schema>;
const changeTopic = defineTopic({ name: "t.change", schema: z.object({
  url: z.string(), change: z.enum(["pushed", "checks"]),
  metadata: z.object({ author: z.string(), draft: z.boolean() }).optional(),
  labels: z.array(z.object({ name: z.string(), color: z.string() })),
}) });
const child = defineWorkflow({
  name: "child", input: z.object({ n: z.number(), flag: z.boolean().default(false) }), initial: "plan",
  states: { plan: { next: ["done"], run: () => "done" }, done: { terminal: true } },
});
const makePlanSignal = () => defineSignal({ name: "plan", schema: z.object({ text: z.string(), revision: z.number().default(1) }) });
type Plan = { text: string; revision: number };

// The function is type-checked but never run: its negative twins are intentionally invalid calls.
it("infers payloads, filters and workflow input from handles", () => {
  const check = (ctx: StateContext<string, unknown, unknown>, jobCtx: JobContext<unknown>) => {
    void ctx.publish(ticketTopic, { id: "1", status: "ready" });
    // @ts-expect-error the id must be a string
    void ctx.publish(ticketTopic, { id: 1, status: "ready" });
    void ctx.publish(ticketTopic, { id: "1", status: "ready" });
    // @ts-expect-error status is required
    void ctx.publish(ticketTopic, { id: "1" });
    void ctx.publish(ticketTopic, { id: "1", status: "ready" });
    // @ts-expect-error object literals cannot add extra payload fields
    void ctx.publish(ticketTopic, { id: "1", status: "ready", extra: true });
    expectTypeOf(ctx.wait.event(ticketTopic)).resolves.toEqualTypeOf<WaitResult<EventRecord & { payload: Ticket }>>();

    void ctx.wait.event(changeTopic, { where: { url: "x" } });
    // @ts-expect-error not a field of the payload
    void ctx.wait.event(changeTopic, { where: { uri: "x" } });
    void ctx.wait.event(changeTopic, { where: { change: "pushed" } });
    // @ts-expect-error the field has a literal union type
    void ctx.wait.event(changeTopic, { where: { change: "closed" } });
    void ctx.wait.event(changeTopic, { where: { metadata: { draft: true }, labels: [{ name: "bug" }] } });

    jobCtx.publish(ticketTopic, { id: "1", status: "ready" });
    // @ts-expect-error jobs check topic payloads too
    jobCtx.publish(ticketTopic, { id: 1, status: "ready" });

    void ctx.routines.start(child, { input: { n: 1 } });
    // @ts-expect-error n must be a number, while flag can be omitted
    void ctx.routines.start(child, { input: { n: "x" } });
    void ctx.routines.start(child, { input: { n: 1 } });
    // @ts-expect-error n is required
    void ctx.routines.start(child, { input: {} });
  };
  expectTypeOf(check).toBeFunction();
});

// A helper that starts workflows it is given: `WorkflowRef<Sent>` must mean "accepts every Sent".
it("a WorkflowRef parameter takes workflows whose input accepts what the helper sends", () => {
  type Sent = { n: number; flag: boolean };
  const startAll = (ctx: StateContext<string, unknown, unknown>, workflow: WorkflowRef<Sent>) =>
    ctx.routines.start(workflow, { input: { n: 1, flag: true } });
  const states = { plan: { next: ["done"] as const, run: () => "done" as const }, done: { terminal: true } };
  // Accepts more than it is sent: flag may be omitted, note is optional.
  const wider = defineWorkflow({ name: "wider", input: z.object({ n: z.number(), flag: z.boolean().default(false), note: z.string().optional() }), initial: "plan", states });
  // Needs more than it is sent: every start would fail validation.
  const narrower = defineWorkflow({ name: "narrower", input: z.object({ n: z.number(), flag: z.boolean(), extra: z.string() }), initial: "plan", states });
  const check = (ctx: StateContext<string, unknown, unknown>) => {
    void startAll(ctx, child);
    void startAll(ctx, wider);
    // @ts-expect-error the workflow needs `extra`, which the helper never sends
    void startAll(ctx, narrower);
  };
  expectTypeOf(check).toBeFunction();
});

// A workflow defined elsewhere: its name and input schema, the input type inferred from the schema.
it("workflowRef infers the input from the schema; a hand-built object is not a ref", () => {
  const remote = workflowRef("remote", z.object({ n: z.number(), flag: z.boolean().default(false) }));
  const check = (ctx: StateContext<string, unknown, unknown>) => {
    void ctx.routines.start(remote, { input: { n: 1 } });
    // @ts-expect-error n must be a number
    void ctx.routines.start(remote, { input: { n: "x" } });
    // @ts-expect-error the annotation must match the schema
    const wrong: WorkflowRef<{ other: string }> = workflowRef("remote", z.object({ n: z.number() }));
    // @ts-expect-error a plain object carries no input type; use workflowRef or the definition
    const plain: WorkflowRef<{ n: number }> = { name: "remote", input: z.object({ n: z.number() }) };
    return [wrong, plain];
  };
  expectTypeOf(check).toBeFunction();
  expect(remote).toEqual({ name: "remote", input: remote.input });
});

it("runs the same publish, event wait and child start by handle and by name", async () => {
  const topic = defineTopic({ name: "t.update", schema: z.object({ id: z.string(), ready: z.boolean().default(true) }) });
  const run = async (handles: boolean) => {
    const receiver = defineWorkflow({
      name: "receiver", input: z.object({}), data: z.object({ ready: z.boolean().default(false) }), initial: "run", states: {
        run: { next: ["done"], async run(ctx) {
          const options = { where: { id: "1" } };
          const event = handles ? await ctx.wait.event(topic, options) : await ctx.wait.event<z.output<typeof topic.schema>>(topic.name, options);
          if (event.timedOut) throw new Error("unexpected timeout");
          expectTypeOf(event.value.payload.ready).toEqualTypeOf<boolean>();
          await ctx.patch({ ready: event.value.payload.ready });
          return "done";
        } },
        done: { terminal: true },
      },
    });
    const sender = defineWorkflow({
      name: "sender", input: z.object({}), initial: "run", states: {
        run: { next: ["done"], async run(ctx) {
          const request = { key: "one", input: { n: 1 } };
          if (handles) {
            await ctx.publish(topic, { id: "1" });
            await ctx.routines.start(child, request);
          } else {
            await ctx.publish(topic.name, { id: "1" });
            await ctx.routines.start(child.name, request);
          }
          return "done";
        } },
        done: { terminal: true },
      },
    });
    const rt = testRuntime({ modules: [defineModule({ name: "t", topics: [topic], workflows: [receiver, sender, child] })] });
    try {
      const { routine: { id: receiverId } } = rt.engine.start(receiver.name, { input: {} }, "test");
      const wait = await until(() => {
        const receiver = rt.store.routines.get(receiverId);
        if (receiver?.status === "failed") throw new Error(receiver.error ?? "receiver failed");
        return rt.store.waits.pending({ routineId: receiverId })[0];
      }, "receiver to wait");
      expect(wait.topic).toBe("t.update");
      expect(wait.spec).toEqual({ topic: "t.update", where: { id: "1" } });
      const { routine: { id: senderId } } = rt.engine.start(sender.name, { input: {} }, "test");
      const rows = await until(() => {
        const routines = rt.store.routines.list();
        return routines.length === 3 && routines.every((r) => r.status === "done") && routines;
      }, "sender, receiver and child to finish");
      expect(rt.store.journal.all(senderId).map((j) => j.key)).toEqual(expect.arrayContaining([
        "run/0:step:publish:t.update", "run/1:step:start:child:one",
      ]));
      expect(rows.find((r) => r.workflow === receiver.name)?.data).toEqual({ ready: true });
      expect(rows.find((r) => r.workflow === child.name)).toMatchObject({ input: { n: 1, flag: false }, parentId: senderId });
      const events = rt.store.events.recent({ topic: topic.name });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ payload: { id: "1", ready: true }, source: `routine:${senderId}` });
      return {
        // Ignore generated IDs and clock values, but keep the parent/source identities.
        routines: rows.map(({ id: _id, createdAt: _created, updatedAt: _updated, parentId, ...r }) => ({
          ...r, parent: rows.find((p) => p.id === parentId)?.workflow ?? null,
        })).sort((a, b) => a.workflow.localeCompare(b.workflow)),
        events: events.map(({ at: _at, seq: _seq, source, ...e }) => ({ ...e, source: source.replace(senderId, sender.name) })),
      };
    } finally {
      await rt.stop();
    }
  };
  const strings = await run(false);
  expect(await run(true)).toEqual(strings);
});

it("uses a signal handle's schema and name for the wait and command", async () => {
  const planSignal = makePlanSignal();
  const wf = defineWorkflow({
    name: "receive-plan", input: z.object({}), initial: "run", states: {
      run: { next: ["done"], async run(ctx) {
        expect(ctx.signalCommand(planSignal)).toBe(`rudimentary signal ${ctx.routine.id} plan`);
        const r = await ctx.wait.signal(planSignal, { timeout: "10s" });
        if (r.timedOut) throw new Error("unexpected timeout");
        expectTypeOf(r.value).toEqualTypeOf<Plan>();
        // @ts-expect-error the parsed signal is a Plan, not a number
        expectTypeOf(r.value).toEqualTypeOf<number>();
        expect(r.value).toEqual({ text: "ready", revision: 1 });
        return "done";
      } },
      done: { terminal: true },
    },
  });
  const rt = testRuntime({ modules: [defineModule({ name: "t", workflows: [wf] })] });
  try {
    const { routine: { id } } = rt.engine.start(wf.name, { input: {} }, "test");
    const wait = await until(() => rt.store.waits.pending({ routineId: id, topic: "routine.signal" })[0], "plan signal wait");
    expect(wait.key).toBe("run/0:wait:signal:plan");
    expect(wait.dueAt).not.toBeNull();
    expect(wait.spec).toMatchObject({ where: { routineId: id, name: "plan" }, validated: true });
    expect(() => rt.engine.signal(id, "plan", { text: 42 }, "test")).toThrow(/refused/);
    rt.engine.signal(id, "plan", { text: "ready" }, "test");
    await until(() => rt.store.routines.get(id)?.status === "done", "plan receiver to finish");
  } finally {
    await rt.stop();
  }
});

it("deprecates the topic and workflow string forms, but not signals", () => {
  const context = readFileSync(new URL("../src/core/context.ts", import.meta.url), "utf8");
  const defs = readFileSync(new URL("../src/core/define.ts", import.meta.url), "utf8");
  const deprecated = String.raw`/\*\*(?:(?!\*/)[\s\S])*@deprecated(?:(?!\*/)[\s\S])*\*/\s*`;
  for (const [source, signature] of [
    [context, String.raw`publish\(topic: string`], [defs, String.raw`publish\(topic: string`],
    [context, String.raw`event<[^\n]+>\(topic: string`], [context, String.raw`start\(workflow: string`],
  ] as const) {
    expect(new RegExp(deprecated + signature).test(source), `missing deprecation for ${signature}`).toBe(true);
  }
  for (const signature of [String.raw`signal<[^\n]+>\(name: string`, String.raw`signalCommand\(`]) {
    expect(context).toMatch(new RegExp(signature));
    expect(context).not.toMatch(new RegExp(deprecated + signature));
  }
});

const pinger = defineJob({
  name: "pinger", config: z.object({}), emits: [ticketTopic],
  run(ctx) { ctx.publish(ticketTopic, { id: "from-job", status: "ready" }); return Promise.resolve(); },
});
const listener = defineWorkflow({
  name: "listener", input: z.object({ id: z.string() }), emits: [ticketTopic], initial: "done", states: { done: { terminal: true } },
});
const trigger = eventTrigger({
  name: "on-ticket", workflow: listener.name, on: { event: ticketTopic },
  start: (e) => {
    expectTypeOf(e.payload).toEqualTypeOf<z.output<typeof ticketTopic.schema> & EventRecord["payload"]>();
    return { input: { id: e.payload.id } };
  },
});
const catalogRuntime = () => testRuntime({
  modules: [defineModule({ name: "t", topics: [ticketTopic], workflows: [listener], jobs: [pinger] })],
  jobs: [job("ping", pinger, { config: {}, schedule: { every: "1h" }, runOnStart: false })], triggers: [trigger],
});

it("runs a job and fires a trigger whose event is a handle", async () => {
  const rt = catalogRuntime();
  try {
    rt.start();
    await rt.scheduler.runJob("ping");
    expect(rt.store.events.recent({ topic: ticketTopic.name })[0]?.payload).toEqual({ id: "from-job", status: "ready" });
    const routine = await until(() => rt.store.routines.list({ workflow: listener.name })[0], "trigger to start listener");
    expect(routine.input).toEqual({ id: "from-job" });
  } finally {
    await rt.stop();
  }
});

const triggerTopic = defineTopic({ name: "t.trigger", schema: z.object({}) });

it.each([
  { form: "name", event: triggerTopic.name },
  { form: "handle", event: triggerTopic },
])("rejects an unregistered trigger topic referenced by $form", async ({ event }) => {
  const runtime = (registered: boolean) => testRuntime({
    modules: [defineModule({ name: "t", topics: registered ? [ticketTopic, triggerTopic] : [ticketTopic], workflows: [listener] })],
    triggers: [eventTrigger({ name: "on-trigger", workflow: listener.name, on: { event }, start: () => null })],
  });
  expect(() => runtime(false)).toThrow(/^trigger on-trigger: unknown topic t\.trigger$/);
  // Looking up the raw handle would reject even the registered topic.
  const rt = runtime(true);
  await rt.stop();
});

it("queries report names, not schema-bearing handles", async () => {
  const rt = catalogRuntime();
  try {
    const jobs = rt.queries.jobs();
    const wf = rt.queries.workflows().find((w) => w.name === listener.name);
    const topic = rt.queries.topics().find((t) => t.name === ticketTopic.name);
    expect(wf?.startedBy).toEqual(["on-ticket"]);
    expect(topic?.schema).toMatchObject({ type: "object" }); // the catalog still intentionally displays the schema
    const references = {
      workflowEmits: wf?.emits, jobEmits: jobs.jobs[0]?.emits, on: jobs.triggers[0]?.on,
      emittedBy: topic?.emittedBy, consumedBy: topic?.consumedBy,
    };
    expect(references).toEqual({
      workflowEmits: ["t.ticket"], jobEmits: ["t.ticket"], on: { event: "t.ticket", where: null },
      emittedBy: [{ kind: "job", name: "ping" }, { kind: "workflow", name: "listener" }],
      consumedBy: [{ kind: "trigger", name: "on-ticket" }],
    });
    expect(JSON.stringify(references)).not.toContain('"schema"');
    expect(listener.emits?.[0]).toBe(ticketTopic);
    expect(trigger.on.event).toBe(ticketTopic);
  } finally {
    await rt.stop();
  }
});

it("enforces emits declared with a handle at startup and when publishing", async () => {
  const unknown = defineTopic({ name: "t.unknown", schema: z.object({}) });
  const bad = defineWorkflow({ name: "bad", input: z.object({}), initial: "done", states: { done: { terminal: true } }, emits: [unknown] });
  expect(() => testRuntime({ modules: [defineModule({ name: "t", workflows: [bad] })] })).toThrow(/emits unknown topic t\.unknown/);

  const publisher = defineWorkflow({
    name: "publisher", input: z.object({}), initial: "run", emits: [ticketTopic], states: {
      run: { next: ["done"], async run(ctx) {
        await ctx.publish(ticketTopic, { id: "1", status: "ready" });
        await ctx.publish(changeTopic, { url: "x", change: "pushed", labels: [] });
        return "done" as const;
      } },
      done: { terminal: true },
    },
  });
  const rt = testRuntime({ modules: [defineModule({ name: "t", topics: [ticketTopic, changeTopic], workflows: [publisher] })] });
  try {
    const { routine: { id } } = rt.engine.start(publisher.name, { input: {} }, "test");
    const failed = await until(() => {
      const r = rt.store.routines.get(id);
      return r?.status === "failed" && r;
    }, "publisher to fail");
    expect(failed.error).toMatch(/publishes t\.change, which is not in its emits/);
    expect(rt.store.events.recent({ topic: ticketTopic.name })).toHaveLength(1);
    expect(rt.store.events.recent({ topic: changeTopic.name })).toEqual([]);
  } finally {
    await rt.stop();
  }
});
