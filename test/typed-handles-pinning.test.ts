import { expect, expectTypeOf, it } from "vitest";
import { testRuntime, until } from "../src/app/testing.ts";
import { defineModule, defineTopic, defineWorkflow, z, type EventRecord, type StateContext, type WaitResult } from "../src/sdk/index.ts";

const topic = defineTopic({ name: "t.topic", schema: z.object({ n: z.number() }) });
const child = defineWorkflow({ name: "child", input: topic.schema, initial: "done", states: { done: { terminal: true } } });

it.each([
  { name: "string publish validates payloads", run: (ctx: StateContext<string, unknown, unknown>) => ctx.publish("t.topic", { bad: 1 }), error: /invalid payload for t\.topic/ },
  { name: "string wait.event rejects an unknown topic", run: (ctx: StateContext<string, unknown, unknown>) => ctx.wait.event("t.nope"), error: /unknown topic: t\.nope/ },
  { name: "string start validates input", run: (ctx: StateContext<string, unknown, unknown>) => ctx.routines.start("child", { input: { n: "x" } }), error: /invalid input/ },
  { name: "string emits is enforced in a workflow", run: (ctx: StateContext<string, unknown, unknown>) => ctx.publish("t.topic", { n: 1 }), error: /not in its emits/, emits: [] },
])("$name", async ({ run, error, emits }) => {
  const caller = defineWorkflow({
    name: "caller", input: z.object({}), initial: "run", ...(emits === undefined ? {} : { emits }),
    states: { run: { next: ["done"], async run(ctx) { await run(ctx); return "done"; } }, done: { terminal: true } },
  });
  const rt = testRuntime({ modules: [defineModule({ name: "t", topics: [topic], workflows: [caller, child] })] });
  try {
    const { routine: { id } } = rt.engine.start("caller", { input: {} }, "test");
    const failed = await until(() => {
      const r = rt.store.routines.get(id);
      return r?.status === "failed" && r;
    }, "caller to fail");
    expect(failed.error).toMatch(error);
    expect(rt.store.events.recent({ topic: topic.name })).toEqual([]);
    expect(rt.store.routines.list({ workflow: child.name })).toEqual([]);
  } finally {
    await rt.stop();
  }
});

it("the string overloads still type-check and keep their journal keys", async () => {
  type Payload = { n: number };
  const caller = defineWorkflow({
    name: "caller", input: z.object({}), initial: "run", states: {
      run: { next: ["done"], async run(ctx) {
        await ctx.publish("t.topic", { n: 1 });
        await ctx.routines.start("child", { key: "one", input: { n: 1 } });
        // Read the event just published, using the existing after cursor and explicit type argument.
        const event = ctx.wait.event<Payload>("t.topic", { where: { n: 1 }, after: 0 });
        expectTypeOf(event).resolves.toEqualTypeOf<WaitResult<EventRecord & { payload: Payload }>>();
        expect(await event).toMatchObject({ timedOut: false, value: { payload: { n: 1 } } });
        const signal = ctx.wait.signal<Payload>("go", { schema: topic.schema });
        expectTypeOf(signal).resolves.toEqualTypeOf<WaitResult<Payload>>();
        expect(await signal).toEqual({ timedOut: false, value: { n: 2 } });
        return "done";
      } },
      done: { terminal: true },
    },
  });
  const rt = testRuntime({ modules: [defineModule({ name: "t", topics: [topic], workflows: [caller, child] })] });
  try {
    const { routine: { id } } = rt.engine.start("caller", { input: {} }, "test");
    await until(() => rt.store.waits.pending({ routineId: id, topic: "routine.signal" })[0], "signal wait");
    rt.engine.signal(id, "go", { n: 2 }, "test");
    await until(() => rt.store.routines.get(id)?.status === "done", "caller to finish");
    expect(rt.store.journal.all(id).map((j) => j.key)).toEqual(expect.arrayContaining([
      "run/0:step:publish:t.topic", "run/1:step:start:child:one",
    ]));
  } finally {
    await rt.stop();
  }
});
