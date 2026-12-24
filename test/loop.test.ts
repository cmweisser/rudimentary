import { afterEach, describe, expect, it } from "vitest";
import { critiqueLoop, defineConfig, defineModule, defineWorkflow, loopRecord, renderPrompt, z } from "../src/sdk/index.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

/**
 * cheap loop → (approve) pr, (reject) strong loop seeded from the cheap
 * one's record → (approve) pr, (reject or stalled) ask.
 */
const Input = z.object({ repo: z.string(), task: z.string() });
const Data = z.object({});
type Input = z.infer<typeof Input>;
type Data = z.infer<typeof Data>;

const wf = defineWorkflow({
  name: "code-review",
  input: Input,
  data: Data,
  initial: "cheap",
  states: {
    cheap: critiqueLoop<Input, Data>({
      name: "cheap",
      maxRounds: 2,
      phases: { checker: "judging" },
      maker: (ctx) => ({
        profile: "pi",
        model: "terra",
        cwd: ctx.input.repo,
        worktree: true,
        prompt: (t) => renderPrompt("Do: {{task}}", { task: t.ctx.input.task }),
      }),
      checker: {
        profile: "claude",
        model: { id: "sonnet", fallback: ["default"] },
        prompt: (t) => `Check the work on "${t.ctx.input.task}". The author says: ${t.summary ?? ""}`,
        next: (t) => `They revised it. Their summary: ${t.summary ?? ""}`,
      },
      on: { approve: "pr", reject: "strong", stalled: "ask" },
    }),
    strong: critiqueLoop<Input, Data>({
      name: "strong",
      maxRounds: 1,
      maker: async (ctx) => {
        // Seed this loop from what the cheap one left: carry on in its maker's conversation, with a stronger model.
        const cheap = await loopRecord(ctx, "cheap");
        const last = cheap?.rounds.at(-1)?.checker?.critique;
        const critique = last ? ((await ctx.artifacts.get(last.name, last.version))?.body ?? "") : "";
        return {
          profile: "claude",
          model: "opus",
          from: { resume: cheap?.maker ?? "" },
          prompt: () => `A stricter reviewer takes over. The last critique was:\n\n${critique}`,
        };
      },
      checker: { profile: "pi", model: "sol", prompt: () => "Judge strictly." },
      on: { approve: "pr", reject: "ask", stalled: "ask" },
    }),
    pr: { terminal: true },
    ask: {},
  },
  on: [],
});

const files = new Map<string, string>();

function boot(runner: FakeRunner, dataDir?: string) {
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })], defaultRunner: "fake" }), {
    ...(dataDir === undefined ? {} : { dataDir }),
    adapters: {
      runners: [runner],
      fs: {
        exists: (p) => Promise.resolve(files.has(p)),
        readText: (p) => (files.has(p) ? Promise.resolve(files.get(p) ?? "") : Promise.reject(new Error(`no ${p}`))),
        writeText: (p, t) => {
          files.set(p, t);
          return Promise.resolve();
        },
      },
    },
  });
  open.push(rt);
  rt.start();
  return rt;
}

function start(dataDir?: string) {
  const runner = new FakeRunner();
  runner.available = new Set(["terra", "opus", "sol"]); // no sonnet: the checker falls back to the default
  const rt = boot(runner, dataDir);
  const { routine } = rt.engine.start("code-review", { input: { repo: "/repo", task: "add retries" } }, "test");
  const get = () => rt.store.routines.get(routine.id);
  return { rt, runner, id: routine.id, get };
}

/** Play the agent of the n-th session: write what the prompt asks for, signal, exit. */
async function act(rt: Rt, runner: FakeRunner, id: string, n: number, data: Record<string, string>, critique?: string) {
  await until(() => runner.started.length >= n, `session ${String(n)}`);
  const prompt = runner.started[n - 1]?.prompt ?? "";
  const signal = /rudimentary signal \S+ (\S+) --data-file/.exec(prompt)?.[1];
  if (!signal) throw new Error(`no signal in prompt of session ${String(n)}:\n${prompt}`);
  const critiqueFile = /Write your critique to `([^`]+)`/.exec(prompt)?.[1];
  if (critique !== undefined && critiqueFile) files.set(critiqueFile, critique);
  rt.engine.signal(id, signal, data, "test");
  runner.end(runner.id(n));
}

describe("critiqueLoop", () => {
  it("goes back and forth, the critique becomes the maker's prompt, the final round must decide, outcomes route on", async () => {
    const { rt, runner, id, get } = start();

    // Round 1: maker codes, checker asks for changes. The badge says what each side does: the default, or the loop's own.
    await until(() => runner.started.length >= 1, "maker r1");
    expect(get()?.progress).toEqual({ label: "cheap", round: 1, of: 2, phase: "coding" });
    await act(rt, runner, id, 1, { summary: "added retries" });
    await until(() => (get()?.progress as { phase?: string } | null)?.phase === "judging", "judging");
    expect(get()?.progress).toEqual({ label: "cheap", round: 1, of: 2, phase: "judging" });
    // Round 1 must list every blocking problem: later rounds may not block on new minor ones.
    expect(runner.started[1]?.prompt).toContain("List every problem that blocks approval now");
    expect(runner.started[1]?.prompt).not.toContain("Judge the work against your earlier critiques");
    await act(rt, runner, id, 2, { verdict: "revise", summary: "needs backoff" }, "Use exponential backoff.");

    // Round 2: the maker resumes its conversation with the critique.
    await until(() => runner.started.length >= 3, "maker r2");
    expect(runner.resumed(3)).toBe("s1");
    expect(runner.started[2]?.prompt).toContain("Use exponential backoff.");
    await act(rt, runner, id, 3, { summary: "backoff added" });

    // The checker resumes its own conversation; in the final round "revise" is refused.
    await until(() => runner.started.length >= 4, "checker r2");
    expect(runner.resumed(4)).toBe("s2");
    expect(runner.started[3]?.prompt).toContain("final round");
    expect(runner.started[3]?.prompt).toContain("Judge the work against your earlier critiques");
    expect(runner.started[3]?.prompt).toContain('is not a reason to reject: approve, and list it under "Caveats"');
    expect(() => rt.engine.signal(id, "cheap-checker-2", { verdict: "revise", summary: "more" }, "test")).toThrow(/final round/);
    await act(rt, runner, id, 4, { verdict: "reject", summary: "still flaky" }, "Retries mask a real bug.");

    // reject → the strong loop, whose maker resumes the cheap maker with another model.
    await until(() => get()?.state === "strong", "strong");
    await until(() => runner.started.length >= 5, "strong maker");
    expect(runner.resumed(5)).toBe("s3");
    expect(runner.started[4]?.model).toBe("opus");
    expect(runner.started[4]?.prompt).toContain("Retries mask a real bug.");
    await act(rt, runner, id, 5, { summary: "fixed the bug" });
    await act(rt, runner, id, 6, { verdict: "approve", summary: "good" }, "Approved: the bug is fixed.");
    await until(() => get()?.status === "done", "done");
    expect(get()?.state).toBe("pr");

    // What it left behind.
    const sessions = rt.store.sessions.list({ routineId: id });
    const s = (n: number) => sessions.find((x) => (x.ref as { id: string }).id === `s${String(n)}`);
    expect(s(1)).toMatchObject({ profile: "pi", model: "terra", tags: { loop: "cheap", role: "maker", round: "1" } });
    expect(s(1)?.cwd).toBe("/repo.wt/s1"); // the maker's worktree
    expect(s(2)).toMatchObject({ profile: "claude", model: "default", modelRequested: "sonnet", cwd: "/repo.wt/s1" });
    expect(runner.started[1]).toMatchObject({ cwd: "/repo.wt/s1", worktree: false }); // the checker works where the maker did
    const critiques = rt.store.documents.list(id, { prefix: "cheap/critique" });
    expect(critiques.map((d) => [d.version, d.body, d.meta["verdict"]])).toEqual([
      [1, "Use exponential backoff.", "revise"],
      [2, "Retries mask a real bug.", "reject"],
    ]);
    const record = JSON.parse(rt.store.documents.get(id, "cheap/record")?.body ?? "{}") as { outcome: string; rounds: unknown[]; maker: string };
    expect(record).toMatchObject({ outcome: "reject", maker: s(3)?.id });
    expect(record.rounds).toHaveLength(2);
    expect(JSON.parse(rt.store.documents.get(id, "strong/record")?.body ?? "{}")).toMatchObject({ outcome: "approve" });
    expect(rt.store.history.list(id).some((h) => h.kind === "transition" && h.to === "strong" && h.message === "cheap: reject")).toBe(true);
    // Each session keeps its prompt in parts: the role's text, then the loop's protocol; a default revision names its critique.
    const parts = (n: number) => rt.store.sessions.prompt(s(n)?.id ?? "") ?? [];
    expect(parts(1)[0]).toEqual({ text: "Do: add retries" });
    expect(parts(1).slice(1).every((p) => p.template === "rudimentary: maker protocol")).toBe(true);
    expect(parts(1).some((p) => p.var === "signal" && p.text.includes("cheap-maker-1"))).toBe(true);
    expect(parts(3).find((p) => p.var === "critique")).toEqual({
      text: "Use exponential backoff.",
      template: "rudimentary: revise",
      var: "critique",
      source: "artifact cheap/critique v1",
    });
    expect(rt.queries.sessionPrompt(s(2)?.id ?? "")).toMatchObject({ resumes: null, forkOf: null });

    // Every move keeps the data the next state receives.
    const moves = rt.queries.moves(id) ?? [];
    expect(moves.map((m) => [m.from, m.to, m.visit])).toEqual([
      ["cheap", "strong", 1],
      ["strong", "pr", 2],
    ]);
    expect(moves[0]).toMatchObject({ reason: "cheap: reject", received: {}, sent: {} });
    expect(rt.queries.visits(id, "strong")?.[0]).toMatchObject({ enteredData: {}, leftData: {} });
  });

  it("survives a restart mid-loop without starting anything twice", async () => {
    const dataDir = tempDir();
    const { rt, runner, id } = start(dataDir);
    await act(rt, runner, id, 1, { summary: "added retries" });
    await act(rt, runner, id, 2, { verdict: "revise", summary: "needs backoff" }, "Use exponential backoff.");
    await until(() => runner.started.length >= 3, "maker r2");
    await rt.stop();

    // The agents (the runner) live on; the server comes back on the same database.
    const again = boot(runner, dataDir);
    await new Promise((r) => setTimeout(r, 200));
    expect(runner.started).toHaveLength(3);
    await act(again, runner, id, 3, { summary: "backoff added" });
    await act(again, runner, id, 4, { verdict: "approve", summary: "good now" }, "Approved.");
    await until(() => again.store.routines.get(id)?.status === "done", "done");
    expect(runner.started).toHaveLength(4);
    expect(again.store.documents.list(id, { prefix: "cheap/critique" }).map((d) => d.body)).toEqual(["Use exponential backoff.", "Approved."]);
  });

  it("nudges a turn that ended without its signal once, then stalls", async () => {
    const { rt, runner, id, get } = start();
    await until(() => runner.started.length >= 1, "maker");
    runner.end("s1"); // no signal
    await until(() => runner.started.length >= 2, "nudge");
    expect(runner.resumed(2)).toBe("s1");
    expect(runner.started[1]?.prompt).toContain("without running the signal command");
    // The nudge is the same agent: it keeps the maker's slot.
    const nudge = await until(() => rt.store.sessions.list({ routineId: id }).find((s) => s.description.endsWith("(nudge)")), "nudge recorded");
    expect(nudge.tags).toMatchObject({ slot: "maker", role: "maker", loop: "cheap" });
    runner.end("s2"); // still none
    await until(() => get()?.state === "ask", "ask");
    expect(JSON.parse(rt.store.documents.get(id, "cheap/record")?.body ?? "{}")).toMatchObject({ outcome: "stalled", stalled: "the maker did not signal in round 1" });
  });

  it("refuses a loop that does not route every outcome", () => {
    expect(() =>
      critiqueLoop({ name: "x", maxRounds: 1, maker: { profile: "p", prompt: () => "" }, checker: { profile: "p", prompt: () => "" }, on: { approve: "a", reject: "b" } as never }),
    ).toThrow(/on.stalled is missing/);
  });
});

describe("critiqueLoop with an output schema", () => {
  const Plan = z.object({ plan: z.string().min(1), repos: z.array(z.string()).min(1) });
  const PData = z.object({ plan: z.string().default(""), visits: z.number().default(0), records: z.array(z.number()).default([]) });
  type PData = z.infer<typeof PData>;
  const planning = defineWorkflow({
    name: "planning",
    input: Input,
    data: PData,
    initial: "plan",
    states: {
      plan: critiqueLoop<Input, PData>({
        name: "plan",
        maxRounds: 1,
        // A second visit forks the last visit's conversations: the originals stay as they were.
        maker: async (ctx) => {
          const prev = await loopRecord(ctx, "plan");
          return {
            profile: "claude",
            model: "sonnet",
            ...(prev?.maker ? { from: { fork: prev.maker } } : { cwd: ctx.input.repo, worktree: false }),
            output: { schema: Plan, format: '```json\n{"plan": "…", "repos": ["…"]}\n```', summary: (v: z.infer<typeof Plan>) => v.plan },
            prompt: () => (prev ? "The human reviewed it: rework" : "Plan it"),
          };
        },
        checker: async (ctx) => {
          const prev = await loopRecord(ctx, "plan");
          return { profile: "claude", model: "opus", ...(prev?.checker ? { from: { fork: prev.checker } } : {}), prompt: (t) => `Judge this plan:\n${t.summary ?? ""}` };
        },
        on: { approve: "review", reject: "review", stalled: "review" },
        roles: { maker: "planner", checker: "reviewer" },
        label: (ctx) => ctx.input.task,
        onFinish: async (ctx, r, ref) => {
          await ctx.patch({ plan: r.output ? Plan.parse(r.output).plan : "", visits: ctx.data.visits + 1, records: [...ctx.data.records, ref.version] });
        },
      }),
      review: {
        next: ["plan", "done"],
        run(ctx) {
          return Promise.resolve(ctx.data.visits < 2 ? "plan" : "done");
        },
      },
      done: { terminal: true },
    },
  });

  it("the maker sends the output the workflow asks for; the checker sees its summary; onFinish carries it into data; a revisit forks", async () => {
    const runner = new FakeRunner();
    runner.available = new Set(["sonnet", "opus"]);
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [planning] })], defaultRunner: "fake" }), {
      adapters: {
        runners: [runner],
        fs: {
          exists: (p) => Promise.resolve(files.has(p)),
          readText: (p) => (files.has(p) ? Promise.resolve(files.get(p) ?? "") : Promise.reject(new Error(`no ${p}`))),
          writeText: (p, t) => {
            files.set(p, t);
            return Promise.resolve();
          },
        },
      },
    });
    open.push(rt);
    rt.start();
    const { routine } = rt.engine.start("planning", { input: { repo: "/repo", task: "x" } }, "test");
    const get = () => rt.store.routines.get(routine.id);

    await until(() => runner.started.length >= 1, "maker");
    expect(runner.started[0]?.prompt).toContain('{"plan": "…", "repos": ["…"]}');
    expect(runner.started[0]?.description).toBe("x · plan: planner r1");
    expect(() => rt.engine.signal(routine.id, "plan-maker-1", { summary: "no plan" }, "test")).toThrow(/refused/);
    await act(rt, runner, routine.id, 1, { plan: "1. do it", repos: ["backend"] } as unknown as Record<string, string>);
    await until(() => runner.started.length >= 2, "checker");
    expect(runner.started[1]?.prompt).toContain("Judge this plan:\n1. do it");
    expect(runner.started[1]?.description).toBe("x · plan: reviewer r1");
    await act(rt, runner, routine.id, 2, { verdict: "approve", summary: "fine" });

    // The review sends it back: the maker and checker are forks of the first visit's.
    await until(() => runner.started.length >= 3, "second maker");
    expect(runner.forked(3)).toBe(runner.id(1));
    await act(rt, runner, routine.id, 3, { plan: "2. do it better", repos: ["backend"] } as unknown as Record<string, string>);
    await until(() => runner.started.length >= 4, "second checker");
    expect(runner.forked(4)).toBe(runner.id(2));
    await act(rt, runner, routine.id, 4, { verdict: "reject", summary: "still not" });
    await until(() => get()?.status === "done", "done");
    expect(get()?.data).toMatchObject({ plan: "2. do it better", visits: 2, records: [1, 2] });
    const rec = await loopRecord({ artifacts: { get: (n: string) => Promise.resolve(rt.store.documents.get(routine.id, n)) } } as never, "plan");
    expect(rec?.output).toEqual({ plan: "2. do it better", repos: ["backend"] });
  });
});
