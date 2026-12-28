import { describe, expect, it } from "vitest";
import { AisRunner } from "../src/adapters/ais/runner.ts";
import { createHttpServer } from "../src/adapters/http/server.ts";
import { board, checksResult, diff, diffBoard, diffPr, githubIssues, githubProject, githubPulls } from "../src/modules/github/index.ts";
import github from "../src/modules/github/index.ts";
import { defineConfig, defineModule, defineWorkflow, job, pool, z } from "../src/sdk/index.ts";
import type { Exec, FileSystem } from "../src/ports/system.ts";
import { field } from "../src/core/json.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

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

describe("github pulls module", () => {
  const pr = (over: Record<string, unknown> = {}) => ({
    number: 7,
    url: "https://github.com/o/r/pull/7",
    title: "Do it",
    state: "OPEN",
    headRefOid: "aaa",
    reviews: [] as { id: string; author: { login: string }; body: string; state: string; submittedAt: string }[],
    comments: [] as { id: string; author: { login: string }; body: string; createdAt: string }[],
    statusCheckRollup: [{ name: "check", status: "IN_PROGRESS", conclusion: null }] as { name: string; status: string; conclusion: string | null }[],
    ...over,
  });

  it("combines checks", () => {
    expect(checksResult({ statusCheckRollup: [] })).toEqual({ result: "none", failing: [] });
    expect(checksResult({ statusCheckRollup: [{ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }, { context: "b", state: "PENDING" }] }).result).toBe("pending");
    expect(checksResult({ statusCheckRollup: [{ name: "a", status: "COMPLETED", conclusion: "FAILURE" }, { name: "b", status: "IN_PROGRESS" }] })).toEqual({ result: "failure", failing: ["a"] });
    expect(checksResult({ statusCheckRollup: [{ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }, { context: "b", state: "SUCCESS" }] }).result).toBe("success");
    // a job GitHub finished but left IN_PROGRESS (it has a conclusion and a completedAt) is not pending
    expect(checksResult({ statusCheckRollup: [{ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "b", status: "IN_PROGRESS", conclusion: "SUCCESS" }] }).result).toBe("success");
    expect(checksResult({ statusCheckRollup: [{ name: "b", status: "IN_PROGRESS", conclusion: "" }] }).result).toBe("pending");
    expect(checksResult({ statusCheckRollup: [{ name: "b", status: "IN_PROGRESS", conclusion: null }] }).result).toBe("pending");
  });

  it("turns observations into change events, each once", () => {
    const first = diffPr("o/r", undefined, pr());
    expect(first.events.map((e) => e.change)).toEqual(["appeared"]);
    const reviewed = pr({
      reviews: [{ id: "R1", author: { login: "me" }, body: "two things", state: "COMMENTED", submittedAt: "2026-12-01T10:00:00Z" }],
      comments: [{ id: "C1", author: { login: "me" }, body: "and this", createdAt: "2026-12-01T10:01:00Z" }],
      statusCheckRollup: [{ name: "check", status: "COMPLETED", conclusion: "FAILURE" }],
    });
    const second = diffPr("o/r", first.seen, reviewed);
    expect(second.events).toMatchObject([
      { change: "review", author: "me", body: "two things", reviewState: "COMMENTED" },
      { change: "comment", body: "and this" },
      { change: "checks", checks: "failure", head: "aaa", failing: ["check"] },
    ]);
    expect(diffPr("o/r", second.seen, reviewed).events).toEqual([]);
    const fixed = diffPr("o/r", second.seen, { ...reviewed, headRefOid: "bbb", statusCheckRollup: [{ name: "check", status: "COMPLETED", conclusion: "SUCCESS" }] });
    expect(fixed.events).toMatchObject([{ change: "checks", checks: "success", head: "bbb" }]);
    expect(diffPr("o/r", fixed.seen, { ...reviewed, headRefOid: "bbb", state: "MERGED", statusCheckRollup: [] }).events).toMatchObject([{ change: "merged", state: "merged" }]);
  });

  it("polls gh as a job; the first poll only learns what is there", async () => {
    let current = pr();
    const exec: Exec = { run: () => Promise.resolve({ code: 0, stdout: JSON.stringify([current]), stderr: "" }) };
    const cfg = defineConfig({ modules: [github], defaultRunner: "fake", jobs: [job("prs", githubPulls, { config: { repo: "o/r" }, schedule: { every: "1h" }, runOnStart: false })] });
    const rt = runtime(cfg, { adapters: { exec } });
    rt.start();
    await rt.scheduler.runJob("prs");
    expect(rt.store.events.recent({ topic: "github.pr" })).toHaveLength(0);
    current = pr({ comments: [{ id: "C1", author: { login: "me" }, body: "fix the name", createdAt: "2026-12-01T10:01:00Z" }] });
    await rt.scheduler.runJob("prs");
    expect(rt.store.events.recent({ topic: "github.pr" }).map((e) => e.payload)).toMatchObject([{ change: "comment", body: "fix the name", number: 7 }]);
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
    const runner = new AisRunner({ exec, fs, clock: { now: () => t }, promptDir: "/p", headless: false });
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

  it("lets ais create worktrees for multiple repos without conflicting flags", async () => {
    const calls: string[][] = [];
    const exec: Exec = {
      run: (_cmd, args) => {
        calls.push(args);
        return Promise.resolve({ code: 0, stdout: "%42\n", stderr: "" });
      },
    };
    const runner = new AisRunner({ exec, fs, clock: { now: () => 1 }, promptDir: "/p", headless: false });
    for (const worktree of [true, undefined]) {
      await runner.start({ profile: "claude", mode: "interactive", description: "chat", repos: ["/one", "/two"], ...(worktree === undefined ? {} : { worktree }) });
      expect(calls.at(-1)).toContain("--repos");
      expect(calls.at(-1)).toContain("/one,/two");
      expect(calls.at(-1)).not.toContain("--worktree");
      expect(calls.at(-1)).not.toContain("--no-worktree");
    }
    await expect(runner.start({ profile: "claude", mode: "interactive", description: "chat", repos: ["/one", "/two"], worktree: false })).rejects.toThrow(/repos require worktrees/);
    expect(calls).toHaveLength(2);
  });

  it("runs batch sessions headless, resumes them, reads their transcript and stops them", async () => {
    const t = Date.parse("2026-11-29T12:00:00Z");
    const calls: string[][] = [];
    const spawned: string[][] = [];
    const sessions: Record<string, unknown>[] = [];
    let n = 0;
    const exec: Exec = {
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args[0] === "state") return Promise.resolve({ code: 0, stdout: JSON.stringify({ sessions }), stderr: "" });
        if (args[0] === "log" && args.includes("--full")) return Promise.resolve({ code: args[1] === "h1" ? 0 : 1, stdout: args[1] === "h1" ? "── you\nhello\n" : "", stderr: "" });
        if (args[0] === "log") return Promise.resolve({ code: 0, stdout: "the last answer\n", stderr: "" });
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      spawnDetached: (cmd, args, o) => {
        spawned.push([cmd, ...args]);
        n += 1;
        files.set(o.stdoutFile, `h${String(n)}\n`); // what ais run --headless prints
        return Promise.resolve({ pid: 100 + n, exited: new Promise<number | null>(() => undefined) });
      },
    };
    const runner = new AisRunner({ exec, fs, clock: { now: () => t }, promptDir: "/p" });
    const ref = await runner.start({ profile: "claude", mode: "batch", description: "plan it", prompt: "hello", cwd: "/repo", worktree: false });
    expect(spawned[0]).toEqual(expect.arrayContaining(["ais", "run", "claude", "--headless", "--no-worktree", "--cwd", "/repo", "--prompt-file"]));
    expect(spawned[0]).not.toContain("--tmux-session");
    expect(ref).toMatchObject({ id: "h1", pane: null, headless: true });

    sessions.push({ id: "h1", status: "active", exit_code: null, started_at: "2026-11-29T12:00:01Z", headless: true, pid: 4242, notifications: [{ message: "x", at: "2026-11-29T12:01:00Z" }] });
    expect((await runner.status([ref]))[0]).toMatchObject({ status: "active", attention: null, attachHint: "ais log h1 -f" });
    expect(await runner.transcript(ref)).toContain("hello");

    await runner.stop(ref);
    expect(calls.at(-1)).toEqual(["kill", "-TERM", "4242"]);
    sessions[0] = { ...sessions[0], status: "dead", exit_code: 0 };
    expect((await runner.status([ref]))[0]).toMatchObject({ status: "ended", attachHint: "ais restart h1" });

    const next = await runner.start({ profile: "claude", mode: "batch", description: "plan it", prompt: "the review", resume: ref, cwd: "/elsewhere" });
    expect(spawned[1]?.slice(0, 5)).toEqual(["ais", "run", "--resume", "h1", "-d"]);
    expect(spawned[1]).toContain("--headless");
    expect(spawned[1]).not.toContain("--cwd"); // a resumed session runs where its conversation is
    expect(next).toMatchObject({ id: "h2" });
    expect(await runner.transcript(next)).toBe("the last answer\n"); // no transcript: the run's own log

    await expect(runner.start({ profile: "claude", mode: "batch", description: "x", resume: { pane: "%1", startedAt: t, id: null } })).rejects.toThrow(/not reported yet/);
  });

  it("gives interactive runs and take-overs their profile's extra arguments, and batch runs none", async () => {
    const calls: string[][] = [];
    const sessions = [{ id: "h1", status: "dead", exit_code: 0, profile: "claude", headless: true }];
    const exec: Exec = {
      run: (_cmd, args) => {
        calls.push(args);
        if (args[0] === "state") return Promise.resolve({ code: 0, stdout: JSON.stringify({ sessions }), stderr: "" });
        return Promise.resolve({ code: 0, stdout: "%7\n", stderr: "" });
      },
    };
    const runner = new AisRunner({ exec, fs, clock: { now: () => 0 }, promptDir: "/p", headless: false, interactiveArgs: { claude: ["--remote-control"] } });
    const runs = () => calls.filter((a) => a[0] === "run");

    await runner.start({ profile: "claude", mode: "interactive", description: "drive", prompt: "hi", cwd: "/repo" });
    expect(runs()[0]?.slice(-2)).toEqual(["--", "--remote-control"]);
    expect(runs()[0]?.slice(0, 2)).toEqual(["run", "claude"]);

    await runner.start({ profile: "pi", mode: "interactive", description: "drive", cwd: "/repo" });
    await runner.start({ profile: "claude", mode: "batch", description: "turn", cwd: "/repo" });
    expect(runs()[1]).not.toContain("--");
    expect(runs()[2]).not.toContain("--");

    await runner.start({ profile: "", mode: "interactive", description: "take over", resume: { pane: null, startedAt: 0, id: "h1", headless: true } });
    expect(runs()[3]?.slice(0, 4)).toEqual(["run", "claude", "--resume", "h1"]);
    expect(runs()[3]?.slice(-2)).toEqual(["--", "--remote-control"]);
  });

  it("opens a take-over in the tmux session the work asked for, even when its turns ran headless", async () => {
    const calls: string[][] = [];
    const exec: Exec = {
      run: (_cmd, args) => {
        calls.push(args);
        return Promise.resolve({ code: 0, stdout: args[0] === "state" ? '{"sessions":[]}' : "%9\n", stderr: "" });
      },
      spawnDetached: (_cmd, _args, o) => {
        files.set(o.stdoutFile, "h1\n");
        return Promise.resolve({ pid: 1, exited: new Promise<number | null>(() => undefined) });
      },
    };
    const runner = new AisRunner({ exec, fs, clock: { now: () => 0 }, promptDir: "/p" });
    const turn = await runner.start({ profile: "claude", mode: "batch", group: "acme", description: "implement", cwd: "/repo" });
    expect(turn).toMatchObject({ id: "h1", headless: true, group: "acme" });

    const next = await runner.start({ profile: "claude", mode: "batch", description: "implement, turn 2", resume: turn });
    expect(next).toMatchObject({ group: "acme" }); // a resumed turn that names no group keeps it

    const taken = await runner.start({ profile: "", mode: "interactive", description: "take over", resume: next });
    const run = calls.find((a) => a[0] === "run") ?? [];
    expect(run[run.indexOf("--tmux-session") + 1]).toBe("acme");
    expect(taken).toMatchObject({ pane: "%9", group: "acme" });

    await runner.start({ profile: "", mode: "interactive", description: "take over", resume: { pane: null, startedAt: 0, id: "old", headless: true } });
    const old = calls.filter((a) => a[0] === "run")[1] ?? [];
    expect(old[old.indexOf("--tmux-session") + 1]).toBe("rudimentary"); // from before groups were kept: the default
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

  it("shows each visit to a state with what happened inside it", async () => {
    const loop = defineWorkflow({
      name: "loop",
      input: z.object({}),
      data: z.object({ n: z.number().default(0) }),
      initial: "work",
      states: {
        work: {
          next: ["ask"],
          async run(ctx) {
            const n = await ctx.step("count", () => ctx.data.n + 1);
            await ctx.patch({ n });
            return ctx.go("ask", `round ${String(n)}`);
          },
        },
        ask: {
          next: ["work", "done"],
          async run(ctx) {
            const a = await ctx.wait.approval({ title: "again?", options: ["again", "stop"] });
            return a.decision === "again" ? "work" : "done";
          },
        },
        done: { terminal: true },
      },
    });
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [loop] })], defaultRunner: "fake" }));
    rt.start();
    const app = createHttpServer({ ...rt });
    const { routine } = rt.engine.start("loop", { input: {} }, "test");
    const answer = async (decision: string) => {
      const item = await until(() => rt.store.attention.list({ status: "open" })[0], "approval");
      rt.engine.answer(item.id, { decision }, "test");
    };
    await answer("again");
    await answer("stop");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");

    type Visit = { visit: number; state: string; leftTo: string | null; leftBecause: string | null; journal: { key: string; result: unknown }[]; waits: { kind: string; status: string }[]; attention: { title: string }[] };
    const work = (await app.inject({ method: "GET", url: `/api/routines/${routine.id}/visits?state=work` })).json<Visit[]>();
    expect(work.map((v) => [v.visit, v.leftTo, v.leftBecause])).toEqual([
      [1, "ask", "round 1"],
      [3, "ask", "round 2"],
    ]);
    expect(work[1]?.journal.find((j) => j.key.endsWith("count"))?.result).toBe(2);
    const ask = (await app.inject({ method: "GET", url: `/api/routines/${routine.id}/visits?state=ask` })).json<Visit[]>();
    expect(ask.map((v) => [v.visit, v.leftTo])).toEqual([
      [2, "work"],
      [4, "done"],
    ]);
    expect(ask[0]?.waits.map((w) => [w.kind, w.status])).toEqual([["approval", "resolved"]]);
    expect(ask[0]?.attention.map((a) => a.title)).toEqual(["again?"]);
    const all = (await app.inject({ method: "GET", url: `/api/routines/${routine.id}/visits` })).json<Visit[]>();
    expect(all.map((v) => v.state)).toEqual(["work", "ask", "work", "ask", "done"]);
    expect((await app.inject({ method: "GET", url: "/api/routines/nope/visits" })).statusCode).toBe(404);
    await app.close();
    await rt.stop();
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

  it("closes promptly while a dashboard holds the event stream open", async () => {
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], defaultRunner: "fake" }));
    rt.start();
    const app = createHttpServer(rt);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${String(port)}/api/stream`);
    const reader = res.body?.getReader();
    await reader?.read(); // the stream is open

    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(1000);
    expect((await reader?.read())?.done).toBe(true);
    await rt.stop();
  });

  it("works with an agent in turns: resume continues a session, the transcript shows the conversation", async () => {
    const turns = defineWorkflow({
      name: "turns",
      input: z.object({}),
      data: z.object({ session: z.string().default("") }),
      initial: "first",
      states: {
        first: {
          next: ["second"],
          async run(ctx) {
            const id = await ctx.agent.start({ profile: "p", mode: "batch", description: "turn 1", prompt: "start", cwd: "/repo" });
            await ctx.wait.session(id);
            await ctx.patch({ session: id });
            return "second";
          },
        },
        second: {
          next: ["done"],
          async run(ctx) {
            const id = await ctx.agent.start({ profile: "p", mode: "batch", description: "turn 2", prompt: "the answer", resume: ctx.data.session });
            await ctx.wait.session(id);
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const runner = new FakeRunner();
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [turns] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
    rt.start();
    const app = createHttpServer({ ...rt });
    const { routine } = rt.engine.start("turns", { input: {} }, "test");
    await until(() => runner.started.length === 1, "turn 1");
    runner.say("s1", "a question?");
    runner.end("s1");
    await until(() => runner.started.length === 2, "turn 2");
    expect(runner.resumed(2)).toBe("s1");
    expect(runner.started[1]).not.toHaveProperty("runner");
    runner.end("s2");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    const [, second] = rt.store.sessions.list({ routineId: routine.id }).sort((a, b) => a.description.localeCompare(b.description));
    const res = (await app.inject({ method: "GET", url: `/api/sessions/${second?.id ?? ""}/transcript` })).json<{ text: string }>();
    expect(res.text).toBe("> start\na question?\n> the answer\n");
    expect((await app.inject({ method: "GET", url: "/api/sessions/nope/transcript" })).statusCode).toBe(404);
    await rt.stop();
  });

  it("takes over an ended session: an interactive session resumes its conversation, one writer at a time", async () => {
    const asks = defineWorkflow({
      name: "asks",
      input: z.object({}),
      initial: "turn",
      states: {
        turn: {
          next: ["done"],
          async run(ctx) {
            await ctx.agent.run({ profile: "p", mode: "batch", description: "implement", prompt: "go", cwd: "/repo" });
            await ctx.wait.signal("turn");
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const runner = new FakeRunner();
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [asks] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
    rt.start();
    const app = createHttpServer({ ...rt });
    const { routine } = rt.engine.start("asks", { input: {} }, "test");
    await until(() => runner.started.length === 1, "turn 1");
    const first = rt.store.sessions.list({ routineId: routine.id })[0];
    const take = () => app.inject({ method: "POST", url: `/api/sessions/${first?.id ?? ""}/takeover`, payload: {} });
    expect((await take()).statusCode).toBe(400); // still running

    runner.end("s1");
    await until(() => rt.store.waits.pending({ routineId: routine.id, topic: "routine.signal" }).length === 1, "waiting for the turn signal");
    const res = await take();
    expect(res.statusCode).toBe(200);
    const { session } = res.json<{ session: { id: string; routineId: string; mode: string; description: string } }>();
    expect(session).toMatchObject({ routineId: routine.id, mode: "interactive", description: "take over: implement" });
    expect(runner.resumed(2)).toBe("s1");
    expect(runner.started[1]).toMatchObject({ mode: "interactive" });
    expect((await take()).statusCode).toBe(400); // the take-over is running: no second writer
    expect((await app.inject({ method: "POST", url: "/api/sessions/nope/takeover", payload: {} })).statusCode).toBe(404);

    // The routine waited on as before; the human hands back with the signal.
    rt.engine.signal(routine.id, "turn", null, "test");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    await rt.stop();
  });

  it("publishes session.ended when a session ends, marking take-overs, so a workflow can notice one ending", async () => {
    const watches = defineWorkflow({
      name: "watches",
      input: z.object({}),
      data: z.object({ ended: z.array(z.json()).default([]) }),
      initial: "turn",
      states: {
        turn: {
          next: ["wait"],
          async run(ctx) {
            await ctx.agent.run({ profile: "p", mode: "batch", description: "implement", prompt: "go", cwd: "/repo" });
            return "wait";
          },
        },
        wait: {
          next: ["done"],
          async run(ctx) {
            const ended = await ctx.wait.event("session.ended", { where: { routineId: ctx.routine.id, takeover: true } });
            if (ended.timedOut) throw new Error("unreachable");
            await ctx.patch({ ended: [ended.value.payload] });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const runner = new FakeRunner();
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [watches] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
    rt.start();
    const { routine } = rt.engine.start("watches", { input: {} }, "test");
    await until(() => runner.started.length === 1, "turn 1");
    runner.end("s1");
    await until(() => rt.store.routines.get(routine.id)?.state === "wait", "waiting for a take-over to end");
    const [first] = rt.store.sessions.list({ routineId: routine.id });
    const ownEnd = rt.store.events.after(0, { topic: "session.ended" }).map((e) => e.payload);
    expect(ownEnd).toEqual([{ routineId: routine.id, sessionId: first?.id, mode: "batch", takeover: false, resumes: null, exitCode: 0, startedAt: first?.startedAt }]);

    const took = await rt.engine.takeOver(first?.id ?? "", "me");
    await until(() => rt.store.sessions.get(took.id)?.status === "active", "take-over running");
    runner.end("s2");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    expect(rt.store.routines.get(routine.id)?.data).toEqual({
      ended: [{ routineId: routine.id, sessionId: took.id, mode: "interactive", takeover: true, resumes: first?.id, exitCode: 0, startedAt: took.startedAt }],
    });
    await rt.stop();
  });

  it("a resume waits while a take-over of the same conversation is still open", async () => {
    const turns = defineWorkflow({
      name: "turns",
      input: z.object({}),
      initial: "turn",
      states: {
        turn: {
          next: ["done"],
          async run(ctx) {
            const first = await ctx.agent.start({ profile: "p", mode: "batch", description: "turn 1", prompt: "go", cwd: "/repo" });
            await ctx.wait.session(first);
            await ctx.wait.signal("again");
            // e.g. failing CI while you still talk to the agent in a take-over
            await ctx.agent.run({ profile: "p", mode: "batch", description: "turn 2", resume: first, prompt: "fix CI" });
            return "done";
          },
        },
        done: { terminal: true },
      },
    });
    const runner = new FakeRunner();
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [turns] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
    rt.start();
    const { routine } = rt.engine.start("turns", { input: {} }, "test");
    await until(() => runner.started.length === 1, "turn 1");
    runner.end("s1");
    await until(() => rt.store.waits.pending({ routineId: routine.id, topic: "routine.signal" }).length === 1, "waiting for the signal");
    const [first] = rt.store.sessions.list({ routineId: routine.id });
    const took = await rt.engine.takeOver(first?.id ?? "", "me");
    expect(took.resumes).toBe(first?.id);
    expect(took.takeover).toBe(true);
    expect(rt.store.sessions.get(first?.id ?? "")?.takeover).toBe(false);
    await until(() => rt.store.sessions.get(took.id)?.status === "active", "take-over running");

    rt.engine.signal(routine.id, "again", null, "test");
    await until(() => rt.store.history.list(routine.id).some((h) => /turn 2 waits for take over: turn 1 to end/.test(h.message)), "turn 2 waits");
    await new Promise((r) => setTimeout(r, 300));
    expect(runner.started.length).toBe(2); // turn 1 and the take-over, no turn 2 yet

    runner.end("s2");
    await until(() => runner.started.length === 3, "turn 2 after the take-over");
    expect(runner.resumed(3)).toBe("s1");
    const turn2 = rt.store.sessions.list({ routineId: routine.id }).find((s) => s.description === "turn 2");
    expect(turn2?.resumes).toBe(first?.id);
    runner.end("s3");
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "done");
    const ended = rt.store.events.after(0, { topic: "session.ended" }).map((e) => e.payload as { sessionId: string; takeover: boolean; mode: string });
    const name = (id: string) => rt.store.sessions.get(id)?.description ?? id;
    expect(ended.map((p) => `${name(p.sessionId)} ${p.mode}${p.takeover ? " takeover" : ""}`)).toEqual([
      "turn 1 batch",
      "take over: turn 1 interactive takeover",
      "turn 2 batch",
    ]);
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
  it("reads an issue's children live, with their item and status on this board", async () => {
    const child = (n: number, items: unknown[], state = "OPEN") => ({
      id: `I${String(n)}`, url: `https://github.com/o/r/issues/${String(n)}`, title: `c${String(n)}`, state,
      labels: { nodes: [{ name: "x" }] }, subIssuesSummary: { total: 0, completed: 0 }, issueDependenciesSummary: { blockedBy: n === 3 ? 1 : 0 },
      projectItems: { nodes: items },
    });
    const exec: Exec = {
      run: (_cmd, args) => {
        if (args.some((a) => a.includes("subIssues(first"))) {
          const nodes = [
            child(2, [{ id: "item2", project: { id: "P1" }, fieldValueByName: { name: "Todo" } }]),
            child(3, [{ id: "other", project: { id: "P9" }, fieldValueByName: { name: "ready" } }]),
            child(4, [], "CLOSED"),
          ];
          return Promise.resolve({ code: 0, stdout: JSON.stringify({ data: { resource: { id: "E", subIssues: { nodes } } } }), stderr: "" });
        }
        const field = { id: "F1", options: [{ id: "o-ready", name: "ready" }] };
        return Promise.resolve({ code: 0, stdout: JSON.stringify({ data: { owner: { projectV2: { id: "P1", field } } } }), stderr: "" });
      },
    };
    const kids = await board({ owner: "o", number: 7 }).children({ exec: (c, a, o) => exec.run(c, a, o) }, "https://github.com/o/r/issues/1");
    expect(kids.map((k) => [k.url.slice(-1), k.state, k.itemId, k.status, k.blockedBy])).toEqual([
      ["2", "open", "item2", "Todo", 0],
      ["3", "open", null, null, 1], // on another board only
      ["4", "closed", null, null, 0],
    ]);
  });

  it("re-announces open tickets in the `present` statuses every poll when nothing else changed", () => {
    const t = (n: number, status: string, over: Record<string, unknown> = {}) => ({
      itemId: `i${String(n)}`, url: `u${String(n)}`, repo: "o/r", number: n, title: "t", state: "open" as const, status, labels: [], parent: null,
      subIssues: { total: 0, completed: 0 }, blockedBy: 0, updatedAt: "x", ...over,
    });
    const before = { u1: t(1, "ready"), u2: t(2, "Todo"), u3: t(3, "ready"), u4: t(4, "scheduled", { state: "closed" }) };
    const now = [t(1, "ready"), t(2, "Todo"), t(3, "ready", { updatedAt: "y" }), t(4, "scheduled", { state: "closed" })];
    const events = diffBoard("o/7", before, now, ["ready", "scheduled"]).map((e) => `${e.url}:${e.change}`);
    expect(events).toEqual(["u1:present", "u3:edited"]); // one event per ticket; closed ones are not announced
    expect(diffBoard("o/7", before, now)).toHaveLength(1);
  });
});
