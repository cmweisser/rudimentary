import { afterEach, describe, expect, it } from "vitest";
import { AisRunner } from "../src/adapters/ais/runner.ts";
import { ModelUnavailableError } from "../src/ports/runner.ts";
import type { Exec, FileSystem } from "../src/ports/system.ts";
import { defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const wf = defineWorkflow({
  name: "models",
  input: z.object({ model: z.union([z.string(), z.object({ id: z.string(), fallback: z.array(z.string()) })]) }),
  data: z.object({ first: z.string().default(""), again: z.string().default(""), forks: z.array(z.string()).default([]) }),
  initial: "work",
  retry: { max: 3, backoff: "10ms" },
  states: {
    work: {
      next: ["done"],
      async run(ctx) {
        const first = await ctx.agent.run({ profile: "pi", model: ctx.input.model, mode: "batch", description: "code", prompt: "go", tags: { role: "maker" } });
        const again = await ctx.agent.start({ profile: "ignored", mode: "batch", description: "code 2", prompt: "more", resume: first.sessionId });
        await ctx.wait.session(again);
        // Two forks of one ended session run side by side.
        const forks = await Promise.all(
          ["what went wrong?", "what went well?"].map((p, i) =>
            ctx.agent.start({ profile: "x", model: "opus", mode: "batch", description: `learn ${String(i)}`, prompt: p, fork: again }),
          ),
        );
        await ctx.patch({ first: first.sessionId, again, forks });
        return "done";
      },
    },
    done: { terminal: true },
  },
});

function start(model: z.infer<typeof wf.input>["model"], available?: string[]) {
  const runner = new FakeRunner();
  if (available) runner.available = new Set(available);
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
  open.push(rt);
  rt.start();
  const { routine } = rt.engine.start("models", { input: { model } }, "test");
  return { rt, runner, id: routine.id, get: () => rt.store.routines.get(routine.id) };
}

describe("models and forks", () => {
  it("records the profile, the model that ran and the one asked for; a resume keeps them; forks branch the conversation", async () => {
    const { rt, runner, get } = start({ id: "fable", fallback: ["sonnet", "default"] }, ["sonnet", "opus"]);
    await until(() => runner.started.length === 1, "first");
    runner.say("s1", "I wrote the code");
    runner.use("s1", { input: 10, output: 500, cacheRead: 9000, cacheWrite: 300, context: 4200, messages: 3, costUsd: 0.12 });
    runner.end("s1");
    await until(() => runner.started.length === 2, "resumed");
    runner.end("s2");
    await until(() => runner.started.length === 4, "forks");
    runner.end("s3");
    runner.end("s4");
    await until(() => get()?.status === "done", "done");

    const s = (id: string) => rt.store.sessions.list({}).find((x) => x.ref && (x.ref as { id: string }).id === id);
    // The routine does not wait for its forks; their model arrives with the next status poll.
    await until(() => Boolean(s("s3")?.model && s("s4")?.model), "forks reported");
    expect(s("s1")).toMatchObject({ profile: "pi", model: "sonnet", modelRequested: "fable", tags: { role: "maker" }, cwd: "/fake/s1" });
    // What it used, as the runner reported it once it ended; nothing for a session the runner says nothing about.
    expect(s("s1")?.usage).toEqual({ input: 10, output: 500, cacheRead: 9000, cacheWrite: 300, context: 4200, messages: 3, costUsd: 0.12 });
    expect(s("s2")?.usage).toBeNull();
    expect(s("s2")).toMatchObject({ profile: "pi", model: "sonnet", modelRequested: "fable", forkOf: null });
    expect(s("s3")).toMatchObject({ profile: "pi", model: "opus", modelRequested: "opus", forkOf: s("s2")?.id, resumes: null, cwd: "/fake/s1" });
    expect(runner.forked(3)).toBe("s2");
    expect(runner.transcripts.get("s4")).toContain("I wrote the code");
  });

  it("an unavailable model with no fallback fails the routine at once, retry policy or not", async () => {
    const { rt, runner, get } = start("fable", ["sonnet"]);
    await until(() => get()?.status === "failed", "failed");
    expect(runner.started).toHaveLength(0);
    expect(get()?.attempts).toBe(1);
    expect(get()?.error).toMatch(/model unavailable/);
    expect(rt.store.attention.list({ status: "open" })[0]).toMatchObject({ kind: "failure", options: ["retry", "cancel"] });
  });
});

describe("ais runner models", () => {
  const files = new Map<string, string>();
  const fs: FileSystem = {
    exists: (p) => Promise.resolve(files.has(p)),
    readText: (p) => Promise.resolve(files.get(p) ?? ""),
    writeText: (p, t) => {
      files.set(p, t);
      return Promise.resolve();
    },
  };

  it("passes --model and --model-fallback, forks with --fork, reports model and cwd, and turns exit 4 into ModelUnavailableError", async () => {
    const spawned: string[][] = [];
    let exitNext: number | null = null;
    const sessions = [
      {
        id: "h1",
        status: "dead",
        exit_code: 0,
        cwd: "/wt/x/repo",
        model: "sonnet",
        model_requested: "fable",
        usage: { input: 28, output: 17199, cache_read: 975782, cache_write: 124213, context: 133437, messages: 14 },
      },
    ];
    const exec: Exec = {
      run: (_cmd, args) => Promise.resolve(args[0] === "state" ? { code: 0, stdout: JSON.stringify({ sessions }), stderr: "" } : { code: 0, stdout: "", stderr: "" }),
      spawnDetached: (_cmd, args, o) => {
        spawned.push(args);
        if (exitNext !== null) {
          files.set(o.stderrFile, "model unavailable: no model in [fable] is available for pi");
          return Promise.resolve({ pid: 1, exited: Promise.resolve(exitNext) });
        }
        files.set(o.stdoutFile, `h${String(spawned.length)}\n`);
        return Promise.resolve({ pid: 1, exited: new Promise<number | null>(() => undefined) });
      },
    };
    const runner = new AisRunner({ exec, fs, clock: { now: () => Date.now() }, promptDir: "/p" });
    const ref = await runner.start({ profile: "pi", mode: "batch", description: "code", prompt: "go", model: { id: "fable", fallback: ["sonnet", "default"] } });
    expect(spawned[0]).toEqual(expect.arrayContaining(["--model", "fable", "--model-fallback", "sonnet,default"]));
    expect((await runner.status([ref]))[0]).toMatchObject({
      model: "sonnet",
      modelRequested: "fable",
      cwd: "/wt/x/repo",
      // Claude Code records no cost: null, not 0.
      usage: { input: 28, output: 17199, cacheRead: 975782, cacheWrite: 124213, context: 133437, messages: 14, costUsd: null },
    });

    await runner.start({ profile: "", mode: "batch", description: "learn", prompt: "why?", fork: ref, model: "opus" });
    expect(spawned[1]?.slice(0, 3)).toEqual(["run", "--fork", "h1"]);
    expect(spawned[1]).toEqual(expect.arrayContaining(["--model", "opus", "--headless", "--prompt-file"]));
    expect(spawned[1]).not.toContain("--model-fallback");

    exitNext = 4;
    await expect(runner.start({ profile: "pi", mode: "batch", description: "x", prompt: "go", model: "fable" })).rejects.toBeInstanceOf(ModelUnavailableError);
  });
});
