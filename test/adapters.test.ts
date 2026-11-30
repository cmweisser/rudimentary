import { describe, expect, it } from "vitest";
import { AisRunner } from "../src/adapters/ais/runner.ts";
import { createHttpServer } from "../src/adapters/http/server.ts";
import { board, diff, githubIssues, githubProject } from "../src/modules/github/index.ts";
import github from "../src/modules/github/index.ts";
import { defineConfig, defineModule, defineWorkflow, job, pool, z } from "../src/sdk/index.ts";
import type { Exec, FileSystem } from "../src/ports/system.ts";
import { field } from "../src/core/json.ts";
import { runtime, until } from "./helpers.ts";

describe("github issues module", () => {
  const seen = (labels: string[], state: "open" | "closed" = "open", updatedAt = "t1") => ({ title: "T", url: "u", state, labels, updatedAt });

  it("turns observations into change events", () => {
    expect(diff("o/r", 1, undefined, seen(["bug"])).map((e) => e.change)).toEqual(["appeared"]);
    expect(diff("o/r", 1, seen(["bug"]), seen(["bug", "ready"], "open", "t2"))).toMatchObject([{ change: "labeled", added: ["ready"] }]);
    expect(diff("o/r", 1, seen(["ready"]), seen([], "closed", "t2")).map((e) => e.change)).toEqual(["closed", "unlabeled"]);
    expect(diff("o/r", 1, seen([]), seen([], "open", "t2")).map((e) => e.change)).toEqual(["updated"]);
    expect(diff("o/r", 1, seen([]), seen([]))).toEqual([]);
  });

  it("polls gh as a scheduled job, keeps state, publishes only changes", async () => {
    let labels = [{ name: "bug" }];
    const calls: string[][] = [];
    const exec: Exec = {
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        const issue = { number: 5, title: "Fix it", url: "https://x/5", state: "OPEN", updatedAt: "2026-01-01", labels };
        return Promise.resolve({ code: 0, stdout: JSON.stringify([issue]), stderr: "" });
      },
    };
    const cfg = defineConfig({
      modules: [github],
      defaultRunner: "fake",
      jobs: [job("gh", githubIssues, { config: { repo: "o/r", search: "label:x" }, schedule: { every: "1h" } })],
    });
    const rt = runtime(cfg, { adapters: { exec } });
    rt.start();
    await until(() => rt.store.events.recent({ topic: "github.issue" }).length === 1, "first poll");
    await rt.scheduler.runJob("gh");
    expect(rt.store.events.recent({ topic: "github.issue" })).toHaveLength(1); // unchanged: nothing new
    labels = [{ name: "bug" }, { name: "ready" }];
    await rt.scheduler.runJob("gh");
    const latest = rt.store.events.recent({ topic: "github.issue" })[0];
    expect(latest?.payload).toMatchObject({ change: "labeled", added: ["ready"], number: 5 });
    expect(calls[0]).toContain("--search");
    await rt.stop();
  });
});

describe("ais runner", () => {
  const files = new Map<string, string>();
  const fs: FileSystem = {
    exists: (p) => Promise.resolve(files.has(p)),
    readText: (p) => Promise.resolve(files.get(p) ?? ""),
    writeText: (p, t) => {
      files.set(p, t);
      return Promise.resolve();
    },
  };

  it("starts through ais run --tmux-session and tracks the session by pane", async () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    const calls: string[][] = [];
    let state = { sessions: [] as unknown[] };
    const exec: Exec = {
      run: (_cmd, args) => {
        calls.push(args);
        if (args[0] === "run") return Promise.resolve({ code: 0, stdout: "%42\n", stderr: "" });
        return Promise.resolve({ code: 0, stdout: JSON.stringify(state), stderr: "" });
      },
    };
    let t = now;
    const runner = new AisRunner({ exec, fs, clock: { now: () => t }, promptDir: "/p" });
    const ref = await runner.start({ profile: "claude", mode: "batch", description: "plan it", prompt: "hello", cwd: "/repo", worktree: false });
    expect(calls[0]).toEqual(expect.arrayContaining(["run", "claude", "--tmux-session", "rudimentary", "--batch", "--no-worktree", "--cwd", "/repo"]));
    const promptFile = calls[0]?.[calls[0].indexOf("--prompt-file") + 1] ?? "";
    expect(files.get(promptFile)).toBe("hello");

    expect((await runner.status([ref]))[0]?.status).toBe("starting");

    state = {
      sessions: [
        { id: "old", status: "dead", exit_code: 0, started_at: "2026-11-01T00:00:00Z", tmux: { pane_id: "%42" } },
        {
          id: "abc",
          status: "active",
          exit_code: null,
          started_at: "2026-11-29T12:00:01Z",
          tmux: { pane_id: "%42" },
          notifications: [{ message: "pick one", at: "2026-11-29T12:01:00Z", seen: false }],
          extra: "ignored",
        },
      ],
    };
    t += 5000;
    const [active] = await runner.status([ref]);
    expect(active).toMatchObject({ status: "active", attention: { message: "pick one" }, attachHint: "ais select abc", ref: { id: "abc" } });

    await runner.stop(active?.ref ?? ref);
    expect(calls.at(-1)).toEqual(["kill-pane", "-t", "%42"]);

    state.sessions[1] = { id: "abc", status: "dead", exit_code: 2, started_at: "2026-11-29T12:00:01Z", tmux: { pane_id: "%42" } };
    t += 5000;
    expect((await runner.status([active?.ref ?? ref]))[0]).toMatchObject({ status: "ended", exitCode: 2 });
    const before = calls.length;
    await runner.stop(active?.ref ?? ref); // ended: nothing to stop, and never someone else's pane
    expect(calls.slice(before).some((a) => a[0] === "kill-pane")).toBe(false);
  });

  it("does not take a session ais reaped right after launch as ended", async () => {
    let t = Date.parse("2026-11-29T12:00:00Z");
    const session = { id: "abc", status: "dead", exit_code: null as number | null, started_at: "2026-11-29T12:00:01Z", tmux: { pane_id: "%42" } };
    const exec: Exec = { run: () => Promise.resolve({ code: 0, stdout: JSON.stringify({ sessions: [session] }), stderr: "" }) };
    const runner = new AisRunner({ exec, fs, clock: { now: () => t }, promptDir: "/p", startGraceMs: 60_000 });
    const ref = { pane: "%42", startedAt: t, id: null };
    t += 3000;
    expect((await runner.status([ref]))[0]).toMatchObject({ status: "starting", ref: { id: "abc" } });
    session.status = "active"; // ais revived it
    t += 3000;
    expect((await runner.status([{ ...ref, id: "abc" }]))[0]?.status).toBe("active");
    session.status = "dead";
    session.exit_code = 0; // a real end has an exit code, even inside the grace period
    t += 3000;
    expect((await runner.status([{ ...ref, id: "abc" }]))[0]).toMatchObject({ status: "ended", exitCode: 0 });
  });

  it("gives up on a session that never appears", async () => {
    let t = 0;
    const exec: Exec = { run: () => Promise.resolve({ code: 0, stdout: '{"sessions":[]}', stderr: "" }) };
    const runner = new AisRunner({ exec, fs, clock: { now: () => t }, promptDir: "/p", startGraceMs: 1000 });
    const ref = { pane: "%1", startedAt: 0, id: null };
    expect((await runner.status([ref]))[0]?.status).toBe("starting");
    t = 5000;
    expect((await runner.status([ref]))[0]?.status).toBe("ended");
  });
});

describe("http api", () => {
  const wf = defineWorkflow({
    name: "hello",
    input: z.object({ name: z.string() }),
    initial: "ask",
    states: {
      ask: {
        next: ["done"],
        async run(ctx) {
          await ctx.wait.approval({ title: `hi ${ctx.input.name}?`, options: ["yes"] });
          return "done";
        },
      },
      done: { terminal: true },
    },
  });

  it("starts routines, answers approvals and guards topics", async () => {
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], defaultRunner: "fake" }));
    rt.start();
    const app = createHttpServer({ ...rt, token: "s3cret" });
    const auth = { authorization: "Bearer s3cret" };

    expect((await app.inject({ method: "GET", url: "/api/overview" })).statusCode).toBe(401);
    const bad = await app.inject({ method: "POST", url: "/api/routines", headers: auth, payload: { workflow: "hello", input: {} } });
    expect(bad.statusCode).toBe(400);
    const started = await app.inject({ method: "POST", url: "/api/routines", headers: auth, payload: { workflow: "hello", input: { name: "x" }, key: "k" } });
    expect(started.statusCode).toBe(201);
    const again = await app.inject({ method: "POST", url: "/api/routines", headers: auth, payload: { workflow: "hello", input: { name: "x" }, key: "k" } });
    expect(again.statusCode).toBe(200);
    const id = started.json<{ routine: { id: string } }>().routine.id;

    await until(() => rt.store.attention.list({ status: "open" }).length === 1, "approval");
    const att = (await app.inject({ method: "GET", url: "/api/attention", headers: auth })).json<{ items: { id: string }[] }>();
    const item = att.items[0]?.id ?? "";
    expect((await app.inject({ method: "POST", url: `/api/attention/${item}/resolve`, headers: auth, payload: { decision: "no" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/api/attention/${item}/resolve`, headers: auth, payload: { decision: "yes" } })).statusCode).toBe(200);
    await until(() => rt.store.routines.get(id)?.status === "done", "done");

    const internal = await app.inject({ method: "POST", url: "/api/events", headers: auth, payload: { topic: "routine.finished", payload: {} } });
    expect(internal.statusCode).toBe(400);
    const detail = (await app.inject({ method: "GET", url: `/api/routines/${id}`, headers: auth })).json<{ workflow: { states: unknown[] } }>();
    expect(detail.workflow.states).toHaveLength(2);
    expect((await app.inject({ method: "GET", url: "/api/routines/nope", headers: auth })).statusCode).toBe(404);
    await app.close();
    await rt.stop();
  });

  it("refuses mismatching signals with 400, and shows and overrides pools", async () => {
    const typed = defineWorkflow({
      name: "typed",
      input: z.object({}),
      initial: "wait",
      states: {
        wait: { next: ["done"], uses: ["agents"], run: async (ctx) => (await ctx.wait.signal("done", { schema: z.object({ pr: z.url() }) }), "done" as const) },
        done: { terminal: true },
      },
    });
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [typed] })], defaultRunner: "fake", pools: [pool("agents", { limit: 1 })] }));
    rt.start();
    const app = createHttpServer({ ...rt });
    const id = rt.engine.start("typed", { input: {} }, "test").routine.id;
    await until(() => rt.store.waits.pending({ routineId: id, topic: "routine.signal" }).length === 1, "signal wait");

    const bad = await app.inject({ method: "POST", url: `/api/routines/${id}/signal`, payload: { name: "done", data: { pr: "nope" } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ error: string }>().error).toMatch(/signal done refused/);

    const pools = (await app.inject({ method: "GET", url: "/api/pools" })).json<{ name: string; held: unknown[] }[]>();
    expect(pools.find((p) => p.name === "agents")?.held).toHaveLength(1);
    const o = await app.inject({ method: "POST", url: "/api/pools/override", payload: { pool: "agents", limit: 3, for: "1h" } });
    expect(o.json<{ effective: { limit: number } }>().effective.limit).toBe(3);
    expect((await app.inject({ method: "POST", url: "/api/pools/override", payload: { pool: "gpus", limit: 1, for: "1h" } })).statusCode).toBe(400);

    expect((await app.inject({ method: "POST", url: `/api/routines/${id}/signal`, payload: { name: "done", data: { pr: "https://x.y/1" } } })).statusCode).toBe(200);
    await until(() => rt.store.routines.get(id)?.status === "done", "done");
    await app.close();
    await rt.stop();
  });
});

describe("github projects", () => {
  const node = (n: number, status: string, over: Record<string, unknown> = {}) => ({
    id: `item${String(n)}`,
    fieldValueByName: { name: status },
    content: {
      __typename: "Issue",
      number: n,
      title: `ticket ${String(n)}`,
      url: `https://github.com/o/r/issues/${String(n)}`,
      state: "OPEN",
      updatedAt: "2026-11-01T00:00:00Z",
      repository: { nameWithOwner: "o/r" },
      labels: { nodes: [] },
      parent: null,
      subIssuesSummary: { total: 0, completed: 0 },
      issueDependenciesSummary: { blockedBy: 0 },
      ...over,
    },
  });
  const page = (nodes: unknown[]) => JSON.stringify({ data: { owner: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });

  it("publishes appeared, status, closed and gone, and moves tickets", async () => {
    let board1 = page([node(1, "ready"), node(2, "Todo"), node(3, "Done", { state: "CLOSED" })]);
    const calls: string[][] = [];
    const exec: Exec = {
      run: (_cmd, args) => {
        calls.push(args);
        if (args[0] === "api" && args.some((a) => a.includes("items(first"))) return Promise.resolve({ code: 0, stdout: board1, stderr: "" });
        if (args[0] === "api") {
          const field = { id: "F1", options: [{ id: "o-ready", name: "ready" }, { id: "o-prog", name: "In Progress" }] };
          return Promise.resolve({ code: 0, stdout: JSON.stringify({ data: { owner: { projectV2: { id: "P1", field } } } }), stderr: "" });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    };
    const rt = runtime(
      defineConfig({
        modules: [github],
        jobs: [job("board", githubProject, { config: { owner: "o", number: 7 }, schedule: { every: "1h" }, runOnStart: false })],
      }),
      { adapters: { exec } },
    );
    await rt.scheduler.runJob("board");
    const first = rt.store.events.recent({ topic: "github.ticket" }).map((e) => `${field(e.payload, "url").slice(-1)}:${field(e.payload, "change")}`);
    expect(first.sort()).toEqual(["1:appeared", "2:appeared"]); // closed tickets are recorded, not announced

    board1 = page([node(1, "In Progress"), node(2, "Todo", { state: "CLOSED" })]);
    await rt.scheduler.runJob("board");
    const second = rt.store.events.recent({ topic: "github.ticket", limit: 3 }).map((e) => `${field(e.payload, "url").slice(-1)}:${field(e.payload, "change")}:${field(e.payload, "previousStatus")}`);
    expect(second.sort()).toEqual(["1:status:ready", "2:closed:Todo", "3:gone:Done"]);

    const b = board({ owner: "o", number: 7 });
    await b.setStatus({ exec: (c, a, o) => exec.run(c, a, o) }, "item1", "In Progress");
    expect(calls.at(-1)).toEqual(["project", "item-edit", "--id", "item1", "--project-id", "P1", "--field-id", "F1", "--single-select-option-id", "o-prog"]);
    await expect(b.setStatus({ exec: (c, a, o) => exec.run(c, a, o) }, "item1", "Nope")).rejects.toThrow(/not an option/);
    await rt.stop();
  });
});
