import { afterEach, describe, expect, it } from "vitest";
import {
  defineConfig,
  defineJob,
  defineModule,
  defineTopic,
  defineWorkflow,
  eventTrigger,
  job,
  pool,
  space,
  z,
  type Config,
} from "../src/sdk/index.ts";
import { createHttpServer } from "../src/adapters/http/server.ts";
import { runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
function track(rt: Rt): Rt {
  open.push(rt);
  return rt;
}
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const ping = defineTopic({ name: "ping", schema: z.object({ n: z.number() }) });
const pong = defineTopic({ name: "pong", schema: z.object({ from: z.string() }) });

/** Waits for a ping with its number, then publishes a pong. */
const listen = defineWorkflow({
  name: "listen",
  input: z.object({ n: z.number() }),
  data: z.object({ got: z.number().nullable().default(null), settings: z.unknown().optional() }),
  initial: "wait",
  emits: ["pong"],
  states: {
    wait: {
      next: ["done"],
      async run(ctx) {
        await ctx.patch({ settings: ctx.space.settings });
        const e = await ctx.wait.event<{ n: number }>("ping", { where: { n: ctx.input.n } });
        if (e.timedOut) throw new Error("timed out");
        await ctx.patch({ got: e.value.seq });
        await ctx.publish("pong", { from: ctx.space.name ?? "global" });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

/** Holds `agents` until signalled. */
const work = defineWorkflow({
  name: "work",
  input: z.object({}),
  initial: "work",
  states: {
    work: { next: ["done"], uses: ["agents"], run: (ctx) => ctx.wait.signal("go").then(() => "done" as const) },
    done: { terminal: true },
  },
});

/** Starts a child; with `elsewhere`, tries to start it in another space. */
const parent = defineWorkflow({
  name: "parent",
  input: z.object({ elsewhere: z.string().optional() }),
  data: z.object({ child: z.string().nullable().default(null) }),
  initial: "start",
  states: {
    start: {
      next: ["done"],
      async run(ctx) {
        const child = await ctx.routines.start("work", { input: {}, ...(ctx.input.elsewhere ? { space: ctx.input.elsewhere } : {}) });
        await ctx.patch({ child });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

const pinger = defineJob({
  name: "pinger",
  config: z.object({ n: z.number() }),
  emits: ["ping"],
  run(ctx, c) {
    const st = ctx.state as { runs: number } | undefined;
    ctx.setState({ runs: (st?.runs ?? 0) + 1 });
    ctx.publish("ping", { n: c.n });
    return Promise.resolve();
  },
});

const mod = defineModule({ name: "t", topics: [ping, pong], workflows: [listen, work, parent], jobs: [pinger] });

const onPing = (name: string) =>
  eventTrigger<{ n: number }>({ name, workflow: "listen", on: { event: "ping" }, start: (e) => ({ key: `${name}-${String(e.seq)}`, input: { n: -1 } }) });

function cfg(extra: Partial<Config> = {}): Config {
  return defineConfig({
    modules: [mod],
    defaultRunner: "fake",
    pools: [pool("agents", { limit: 3 })],
    ...extra,
    spaces: extra.spaces ?? [
      space("a", { title: "Project A", color: "teal", settings: { repo: "/a" }, pools: [pool("agents", { limit: 1 })] }),
      space("b", { settings: { repo: "/b" } }),
    ],
  });
}

const routines = (rt: Rt, space?: string | null) => rt.store.routines.list(space === undefined ? {} : { space });

describe("spaces", () => {
  it("delivers a space's events to its own triggers and global events to every space", async () => {
    const rt = track(runtime(cfg({ spaces: [space("a", { triggers: [onPing("hear")] }), space("b", { triggers: [onPing("hear")] })] })));
    rt.start();
    expect([...rt.registry.triggers.keys()].sort()).toEqual(["a:hear", "b:hear"]);

    rt.bus.publish("ping", { n: 1 }, "test", { space: "a" });
    await until(() => routines(rt, "a").length === 1, "a's trigger fired");
    await new Promise((r) => setTimeout(r, 80));
    expect(routines(rt, "b")).toEqual([]);

    rt.bus.publish("ping", { n: 2 }, "test");
    await until(() => routines(rt, "a").length === 2 && routines(rt, "b").length === 1, "both spaces heard the global ping");
    expect(routines(rt, null)).toEqual([]);
  });

  it("lets global triggers see global events only, and start routines in the space they name", async () => {
    const route = eventTrigger<{ n: number }>({
      name: "router",
      workflow: "listen",
      on: { event: "ping" },
      start: (e) => ({ key: String(e.seq), input: { n: 0 }, ...(e.payload.n === 1 ? { space: "b" } : {}) }),
    });
    const rt = track(runtime(cfg({ triggers: [route] })));
    rt.start();
    rt.bus.publish("ping", { n: 5 }, "test", { space: "a" });
    rt.bus.publish("ping", { n: 1 }, "test");
    rt.bus.publish("ping", { n: 2 }, "test");
    await until(() => routines(rt, "b").length === 1 && routines(rt, null).length === 1, "routed");
    expect(routines(rt, "a")).toEqual([]);
  });

  it("refuses a space's trigger that starts routines in another space", async () => {
    const escape = eventTrigger({ name: "escape", workflow: "listen", on: { event: "ping" }, start: () => ({ input: { n: 0 }, space: "b" }) });
    const rt = track(runtime(cfg({ spaces: [space("a", { triggers: [escape] }), space("b")] })));
    rt.start();
    rt.bus.publish("ping", { n: 1 }, "test", { space: "a" });
    const failed = await until(() => rt.store.events.recent({ topic: "trigger.failed" })[0], "trigger.failed");
    expect(JSON.stringify(failed.payload)).toMatch(/cannot start listen in space b from space a/);
    expect(failed.space).toBe("a");
    expect(routines(rt)).toEqual([]);
  });

  it("resolves waits on events from the routine's space and global ones, never another space's", async () => {
    const rt = track(runtime(cfg()));
    rt.start();
    const a = rt.engine.start("listen", { input: { n: 7 }, space: "a" }, "test").routine;
    const g = rt.engine.start("listen", { input: { n: 8 } }, "test").routine;
    expect(a.space).toBe("a");
    expect(g.space).toBeNull();
    await until(() => rt.store.waits.pending({ routineId: a.id, kind: "event" }).length === 1, "a waits");
    await until(() => rt.store.waits.pending({ routineId: g.id, kind: "event" }).length === 1, "global waits");

    rt.bus.publish("ping", { n: 7 }, "test", { space: "b" });
    rt.bus.publish("ping", { n: 8 }, "test", { space: "a" });
    await new Promise((r) => setTimeout(r, 80));
    expect(rt.store.routines.get(a.id)?.state).toBe("wait");
    expect(rt.store.routines.get(g.id)?.state).toBe("wait");

    const hit = rt.bus.publish("ping", { n: 7 }, "test", { space: "a" });
    rt.bus.publish("ping", { n: 8 }, "test");
    await until(() => rt.store.routines.get(a.id)?.status === "done" && rt.store.routines.get(g.id)?.status === "done", "both done");
    expect(rt.store.routines.get(a.id)?.data).toMatchObject({ got: hit.seq, settings: { repo: "/a" } });

    // What a routine publishes stays in its space.
    const pongs = rt.store.events.recent({ topic: "pong" });
    expect(pongs.map((e) => [e.space, (e.payload as { from: string }).from])).toEqual(
      expect.arrayContaining([
        ["a", "a"],
        [null, "global"],
      ]),
    );
    expect(pongs).toHaveLength(2);
    // Engine events carry the routine's space too.
    expect(rt.store.events.recent({ topic: "routine.finished", space: null }).map((e) => e.payload)).toEqual([
      expect.objectContaining({ routineId: g.id }),
    ]);
  });

  it("catches up on an event published in the routine's space before it waited, and ignores others", async () => {
    const dataDir = tempDir();
    const first = runtime(cfg(), { dataDir });
    first.start();
    const id = first.engine.start("listen", { input: { n: 3 }, space: "b" }, "test").routine.id;
    await until(() => first.store.waits.pending({ routineId: id, kind: "event" }).length === 1, "waits");
    await first.stop();
    const rt = track(runtime(cfg(), { dataDir }));
    // Published "while down": appended directly, so only the catch-up on restart can see them.
    rt.store.events.append({ topic: "ping", payload: { n: 3 }, source: "test", space: "a", at: Date.now() });
    const ok = rt.store.events.append({ topic: "ping", payload: { n: 3 }, source: "test", space: "b", at: Date.now() });
    rt.start();
    await until(() => rt.store.routines.get(id)?.status === "done", "done after restart");
    expect(rt.store.routines.get(id)?.data).toMatchObject({ got: ok.seq });
  });

  it("publishes a space's job events in that space", async () => {
    const rt = track(
      runtime(
        cfg({
          jobs: [job("shared", pinger, { config: { n: 1 }, schedule: { every: "1h" }, runOnStart: false })],
          spaces: [space("a", { jobs: [job("poll", pinger, { config: { n: 2 }, schedule: { every: "1h" }, runOnStart: false })] }), space("b")],
        }),
      ),
    );
    rt.start();
    expect([...rt.registry.jobs.keys()].sort()).toEqual(["a:poll", "shared"]);
    await rt.scheduler.runJob("a:poll");
    await rt.scheduler.runJob("shared");
    expect(rt.store.events.recent({ topic: "ping" }).map((e) => e.space)).toEqual([null, "a"]);
    expect(rt.store.events.recent({ topic: "ping", space: "b" }).map((e) => e.space)).toEqual([null]);
  });

  it("takes over a renamed job's state with stateFrom", async () => {
    const dataDir = tempDir();
    const before = runtime(cfg({ jobs: [job("old-poll", pinger, { config: { n: 1 }, schedule: { every: "1h" }, runOnStart: false })] }), { dataDir });
    before.start();
    await before.scheduler.runJob("old-poll");
    await before.stop();
    const rt = track(
      runtime(
        cfg({
          spaces: [space("a", { jobs: [job("poll", pinger, { config: { n: 1 }, schedule: { every: "1h" }, runOnStart: false, stateFrom: "old-poll" })] })],
        }),
        { dataDir },
      ),
    );
    rt.start();
    await rt.scheduler.runJob("a:poll");
    expect(rt.store.kv.get("job:a:poll")).toEqual({ runs: 2 });
  });

  it("deduplicates keys per space", () => {
    const rt = track(runtime(cfg()));
    rt.start();
    const a1 = rt.engine.start("listen", { input: { n: 1 }, key: "k", space: "a" }, "test");
    const a2 = rt.engine.start("listen", { input: { n: 1 }, key: "k", space: "a" }, "test");
    const b = rt.engine.start("listen", { input: { n: 1 }, key: "k", space: "b" }, "test");
    const g = rt.engine.start("listen", { input: { n: 1 }, key: "k" }, "test");
    expect(a2.created).toBe(false);
    expect(a2.routine.id).toBe(a1.routine.id);
    expect(b.created).toBe(true);
    expect(g.created).toBe(true);
    expect(() => rt.engine.start("listen", { input: { n: 1 }, space: "nope" }, "test")).toThrow(/unknown space: nope/);
  });

  it("needs room in the global pool and the space's pool of the same name", async () => {
    const rt = track(runtime(cfg()));
    rt.start();
    const held = (id: string) => rt.store.leases.held({ routineId: id }).map((l) => l.pool).sort();
    const a1 = rt.engine.start("work", { input: {}, key: "1", space: "a" }, "test").routine.id;
    const a2 = rt.engine.start("work", { input: {}, key: "2", space: "a" }, "test").routine.id;
    const b1 = rt.engine.start("work", { input: {}, key: "3", space: "b" }, "test").routine.id;
    const b2 = rt.engine.start("work", { input: {}, key: "4", space: "b" }, "test").routine.id;
    const b3 = rt.engine.start("work", { input: {}, key: "5", space: "b" }, "test").routine.id;
    await until(() => held(a1).length === 2 && held(b1).length === 1 && held(b2).length === 1, "a1, b1, b2 admitted");
    expect(held(a1)).toEqual(["a:agents", "agents"]);
    const why = await until(() => rt.store.waits.pending({ routineId: a2, kind: "slot" })[0]?.progress ?? undefined, "a2 queued");
    expect(JSON.stringify(why)).toMatch(/a:agents: 1 of 1 in use/);
    const whyB = await until(() => rt.store.waits.pending({ routineId: b3, kind: "slot" })[0]?.progress ?? undefined, "b3 queued");
    expect(JSON.stringify(whyB)).toMatch(/agents: 3 of 3 in use/);

    const usage = rt.engine.pools.usage().find((p) => p.name === "a:agents");
    expect(usage).toMatchObject({ space: "a", local: "agents", held: [expect.objectContaining({ routineId: a1 })] });

    rt.engine.signal(a1, "go", undefined, "test");
    await until(() => held(a2).length === 2, "a2 admitted when a1 is done");
    expect(held(b3)).toEqual([]);
  });

  it("lists a held pool that the config no longer declares instead of failing", async () => {
    const dataDir = tempDir();
    const before = runtime(cfg({ pools: [pool("agents", {}), pool("agents/*", { limit: 1 })] }), { dataDir });
    before.start();
    const id = before.engine.start("work", { input: {} }, "test").routine.id;
    await until(() => before.store.leases.held({ routineId: id }).length === 1, "admitted");
    before.store.leases.insert({ id: "old", pool: "agents/storefront", routineId: id, visit: 1, scope: "visit", acquiredAt: Date.now(), releasedAt: null });
    await before.stop();
    const rt = track(runtime(cfg(), { dataDir }));
    rt.start();
    const old = rt.engine.pools.usage().find((p) => p.name === "agents/storefront");
    expect(old).toMatchObject({ configured: { limit: null }, held: [expect.objectContaining({ routineId: id })] });
    expect(old?.description).toMatch(/no longer declared/);
  });

  it("starts child routines in the parent's space and nowhere else", async () => {
    const rt = track(runtime(cfg({ pools: [pool("agents", {})] })));
    rt.start();
    const p = rt.engine.start("parent", { input: {}, space: "b" }, "test").routine.id;
    const child = await until(() => (rt.store.routines.get(p)?.data as { child: string | null }).child ?? undefined, "child started");
    expect(rt.store.routines.get(child)?.space).toBe("b");

    const bad = rt.engine.start("parent", { input: { elsewhere: "a" }, space: "b" }, "test").routine.id;
    await until(() => rt.store.routines.get(bad)?.status === "failed", "refused");
    expect(rt.store.routines.get(bad)?.error).toMatch(/a routine in b cannot start one in a/);
  });

  it("moves routines from before spaces into the legacy space, once", async () => {
    const dataDir = tempDir();
    const old = runtime(defineConfig({ modules: [mod], defaultRunner: "fake", pools: [pool("agents", {})] }), { dataDir });
    old.start();
    const before = old.engine.start("listen", { input: { n: 1 }, key: "k" }, "test").routine.id;
    await until(() => old.store.waits.pending({ routineId: before, kind: "event" }).length === 1, "old routine waits");
    await old.stop();

    const rt = track(runtime(cfg({ legacySpace: "a" }), { dataDir }));
    expect(rt.start().adopted).toBe(1);
    expect(rt.store.routines.get(before)?.space).toBe("a");
    // It now waits in a: an event there resolves it.
    rt.bus.publish("ping", { n: 1 }, "test", { space: "a" });
    await until(() => rt.store.routines.get(before)?.status === "done", "legacy routine done");
    const later = rt.engine.start("listen", { input: { n: 2 } }, "test").routine.id;
    await rt.stop();
    open.splice(open.indexOf(rt), 1);

    const again = track(runtime(cfg({ legacySpace: "a" }), { dataDir }));
    expect(again.start().adopted).toBe(0);
    expect(again.store.routines.get(later)?.space).toBeNull();
  });

  it("starts a workflow restricted to some spaces only there, refusing before anything is created", async () => {
    const onlyA = defineWorkflow({ ...work, name: "only-a", spaces: ["a"] });
    const aOrGlobal = defineWorkflow({ ...work, name: "a-or-global", spaces: ["a", null] });
    const rt = track(runtime(cfg({ modules: [mod, defineModule({ name: "r", workflows: [onlyA, aOrGlobal] })] })));
    rt.start();
    expect(rt.engine.start("only-a", { input: {}, space: "a" }, "test").created).toBe(true);
    expect(() => rt.engine.start("only-a", { input: {} }, "test")).toThrow(/only-a runs only in a, not in global/);
    expect(() => rt.engine.start("only-a", { input: {}, space: "b" }, "test")).toThrow(/runs only in a, not in b/);
    expect(rt.engine.start("a-or-global", { input: {} }, "test").created).toBe(true);
    expect(routines(rt).map((r) => [r.workflow, r.space])).toEqual(expect.arrayContaining([["only-a", "a"], ["a-or-global", null]]));
    expect(routines(rt)).toHaveLength(2);

    const app = createHttpServer(rt);
    const res = await app.inject({ method: "POST", url: "/api/routines", payload: { workflow: "only-a", input: {} } });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toMatch(/runs only in a/);
    const listed = (await app.inject({ method: "GET", url: "/api/workflows" })).json<{ name: string; spaces: (string | null)[] | null }[]>();
    expect(listed.find((w) => w.name === "only-a")?.spaces).toEqual(["a"]);
    expect(listed.find((w) => w.name === "work")?.spaces).toBeNull();
  });

  it("checks space names and references at load time", () => {
    expect(() => runtime(cfg({ spaces: [space("Bad Name")] }))).toThrow(/use lowercase letters/);
    expect(() => runtime(cfg({ spaces: [space("global")] }))).toThrow(/reserved/);
    expect(() => runtime(cfg({ legacySpace: "zzz" }))).toThrow(/legacySpace: unknown space zzz/);
    expect(() => runtime(cfg({ spaces: [space("a", { pools: [pool("x:y", {})] })] }))).toThrow(/reserved for spaces/);
    // A pool used by a workflow may be declared in a space only.
    expect(() => runtime(cfg({ pools: [], spaces: [space("a", { pools: [pool("agents", {})] })] }))).not.toThrow();
    const restricted = (spaces: (string | null)[]) => defineModule({ name: "r", workflows: [defineWorkflow({ ...work, name: "r", spaces })] });
    expect(() => runtime(cfg({ modules: [mod, restricted(["zzz"])] }))).toThrow(/workflow r: unknown space zzz/);
    expect(() => runtime(cfg({ modules: [mod, restricted([])] }))).toThrow(/spaces is empty/);
  });
});

describe("spaces over http", () => {
  it("filters routines, attention and events by space, and counts each space", async () => {
    const ask = defineWorkflow({
      name: "ask",
      input: z.object({}),
      initial: "ask",
      states: {
        ask: { next: ["done"], run: (ctx) => ctx.wait.approval({ title: "ok?", options: ["yes"] }).then(() => "done" as const) },
        done: { terminal: true },
      },
    });
    const rt = track(runtime(cfg({ modules: [mod, defineModule({ name: "ask", workflows: [ask] })] })));
    rt.start();
    const app = createHttpServer(rt);
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const get = async <T>(url: string) => (await app.inject({ method: "GET", url })).json<T>();

    expect((await post("/api/routines", { workflow: "ask", input: {}, space: "a" })).statusCode).toBe(201);
    expect((await post("/api/routines", { workflow: "ask", input: {} })).statusCode).toBe(201);
    expect((await post("/api/routines", { workflow: "ask", input: {}, space: "zzz" })).statusCode).toBe(400);
    await until(() => rt.store.attention.list({ status: "open" }).length === 2, "two approvals");

    const inA = await get<{ space: string | null }[]>("/api/routines?space=a");
    expect(inA.map((r) => r.space)).toEqual(["a"]);
    expect((await get<{ space: string | null }[]>("/api/routines?space=global")).map((r) => r.space)).toEqual([null]);
    expect(await get<unknown[]>("/api/routines")).toHaveLength(2);
    expect((await get<{ items: unknown[] }>("/api/attention?space=a")).items).toHaveLength(1);
    expect((await get<{ items: unknown[] }>("/api/attention?space=b")).items).toHaveLength(0);
    expect((await app.inject({ method: "GET", url: "/api/routines?space=zzz" })).statusCode).toBe(400);

    const spaces = await get<{ spaces: { name: string; title: string; color: string | null; active: number; attention: number }[]; global: { active: number } }>("/api/spaces");
    expect(spaces.spaces.map((s) => [s.name, s.title, s.color, s.active, s.attention])).toEqual([
      ["a", "Project A", "teal", 1, 1],
      ["b", "b", null, 0, 0],
    ]);
    expect(spaces.global.active).toBe(1);

    rt.bus.publish("ping", { n: 1 }, "test", { space: "b" });
    rt.bus.publish("ping", { n: 2 }, "test");
    const pingsInA = await get<{ space: string | null }[]>("/api/events?topic=ping&space=a");
    expect(pingsInA.map((e) => e.space)).toEqual([null]);
  });
});
