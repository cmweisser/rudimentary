import { describe, expect, it } from "vitest";
import { githubWorld } from "../src/modules/github/testing/index.ts";
import { exitCoverage } from "../src/app/coverage.ts";
import { FakeExec, FakeRunner, scenario, testRuntime } from "../src/app/testing.ts";
import { b, checksContract, FixOut, MAX_FIXES, prGate, states as prStates, Data as PrData, Input as PrInput, view } from "../examples/pr-gate.ts";
import { checkExpect, commands, json, suiteCoverage, workflowSuite, type Case, type SuiteSpec } from "../src/app/suite.ts";
import { exploreState } from "../src/app/explore.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import { defineModule, defineSignal, defineWorkflow, z } from "../src/sdk/index.ts";

const URL = "https://github.com/acme/shop/pull/7";
/** What `gh pr view` says about the PR: open, at head h1, one passing check, unless told otherwise. */
const pr = (over: Record<string, unknown> = {}) => json({ state: "OPEN", headRefOid: "h1", statusCheckRollup: [{ name: "tests", conclusion: "SUCCESS" }], ...over });
const red = { statusCheckRollup: [{ name: "tests", conclusion: "FAILURE" }] };
const github = (view: ReturnType<typeof pr>, merge = {}) => commands({ "gh pr view": view, "gh pr merge": merge });

// The reference suite: what docs/testing.md shows.
const spec: SuiteSpec = {
  cases: {
    checks: [
      { name: "green on the head under review", data: { head: "h1" }, exec: github(pr()), expect: "green" },
      { name: "the first look records the head", exec: github(pr()), expect: { exit: "green", patched: { head: "h1" } } },
      { name: "merged on GitHub", exec: github(pr({ state: "MERGED" })), expect: "merged" },
      { name: "closed without merging", exec: github(pr({ state: "CLOSED" })), expect: "closed" },
      { name: "green on an older head is not green", data: { head: "h2" }, exec: github(pr()), expect: "pending" },
      { name: "checks still running", exec: github(pr({ statusCheckRollup: [{ name: "tests", conclusion: null }] })), expect: "pending" },
      { name: "red with fixes left", data: { fixes: MAX_FIXES - 1 }, exec: github(pr(red)), expect: { exit: "red", patched: { failing: "tests" } } },
      { name: "red with the fixes used up", data: { fixes: MAX_FIXES }, exec: github(pr(red)), expect: "stillRed" },
      { name: "gh fails: run the state again", exec: github({ code: 1, stderr: "HTTP 502" }) },
    ],
    fix: [
      { name: "a pushed fix is counted", data: { failing: "tests", fixes: 1 }, answers: { turn: { outcome: "pushed", head: "h2", summary: "s" } }, expect: { exit: "pushed", patched: { head: "h2", fixes: 2 } } },
    ],
    merge: [
      { name: "merges with a merge commit", exec: github(pr(), {}), expect: { exit: "merged", runs: [`gh pr merge ${URL} --merge`] } },
      { name: "a refused merge goes back to you", exec: github(pr(), { code: 1, stderr: "branch protection" }), expect: { exit: "failed", patched: { note: "branch protection" } } },
    ],
  },
  // checks needs to know what GitHub says: its cases do; samples alone would run `gh` with no answer.
  sampled: { checks: "it polls GitHub: the cases say what GitHub answers", merge: "it calls GitHub: the cases say what GitHub answers" },
};

describe("pr-gate: the reference suite", () => {
  for (const t of workflowSuite(prGate, spec).tests()) {
    it.skipIf(t.skip !== undefined)(t.name, () => t.run(), 60_000);
  }
});

/** The same flow with one state replaced: a planted bug. */
const mutant = (replace: Record<string, unknown>) =>
  defineWorkflow({ name: "pr-gate", input: PrInput, data: PrData, initial: "checks", states: { ...prStates, ...replace } }) as unknown as AnyWorkflow;
const failure = async (w: AnyWorkflow, state: string, s: SuiteSpec = spec) => {
  const t = workflowSuite(w, s).tests().find((x) => x.name.endsWith(` · ${state}`));
  if (!t) throw new Error(`no test for ${state}`);
  return t.run().then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
};

describe("cases catch what exploration alone cannot", () => {
  it("an off-by-one limit fails the case at the limit", async () => {
    const off = mutant({
      checks: b.state({
        contract: checksContract,
        async run(ctx) {
          const v = await ctx.step("view", () => view(ctx, ctx.input.url));
          if (!v.statusCheckRollup.some((c) => c.conclusion === "FAILURE")) return ctx.exit("green");
          await ctx.patch({ failing: "tests" });
          // The planted bug: > instead of >=.
          return ctx.exit(ctx.data.fixes > MAX_FIXES ? "stillRed" : "red");
        },
      }),
    });
    expect(await failure(off, "checks")).toContain('case "red with the fixes used up": expected exit stillRed, got exit red');
  }, 60_000);

  it("a forbidden command is reported", () => {
    const lines = checkExpect({ exit: "merged", never: ["gh pr merge"] }, [
      { steps: [], outcome: { kind: "exit", exit: "merged", to: "done" }, transitions: [], calls: ["gh pr merge x --merge"], patched: {}, agents: [] },
    ]);
    expect(lines.join("\n")).toContain("which it must never");
  });
});

describe("exceptions are checked for staleness", () => {
  it("an unreachable exit that is taken", async () => {
    const t = workflowSuite(prGate, { ...spec, waive: { unreachable: { merge: { failed: "says so wrongly" } } } }).tests().find((x) => x.name.endsWith(" · merge"));
    await expect(t!.run()).rejects.toThrow(/stale exception: unreachable failed/);
  }, 60_000);

  it("a fails exception that matches nothing", async () => {
    const t = workflowSuite(prGate, { ...spec, waive: { fails: { merge: [{ match: /never happens/, why: "w" }] } } }).tests().find((x) => x.name.endsWith(" · merge"));
    await expect(t!.run()).rejects.toThrow(/stale exception: fails/);
  }, 60_000);

  it("an exit no case takes must be named", async () => {
    const few: Case[] = [{ name: "only merged", exec: github(pr(), {}), expect: "merged" }];
    expect(await failure(prGate as unknown as AnyWorkflow, "merge", { ...spec, cases: { ...spec.cases, merge: few } })).toContain("exit failed is never taken");
  }, 60_000);

  it("a case whose expectation no path reaches fails", async () => {
    // Every path is retried (gh keeps failing): "merged" would otherwise pass unchecked.
    const msg = await failure(prGate as unknown as AnyWorkflow, "checks", { ...spec, cases: { checks: [{ name: "gh down", exec: github({ code: 1, stderr: "HTTP 502" }), expect: "merged" }] }, waive: { unreachable: { checks: { merged: "w", closed: "w", green: "w", red: "w", stillRed: "w", pending: "w" } } } });
    expect(msg).toContain("no path reached what the expectation speaks about");
  }, 60_000);

  it("an answer the case pins that its schema refuses fails the case, not just the path", async () => {
    const bad: Case = { name: "a typo in the answer", data: { failing: "tests" }, answers: { turn: { outcome: "pushd", head: "h2", summary: "s" } }, expect: { exit: "gaveUp", patched: { fixes: 99 } } };
    expect(await failure(prGate as unknown as AnyWorkflow, "fix", { ...spec, cases: { fix: [bad] } })).toContain("the answer the case gives turn is refused by its schema");
  }, 60_000);

  it("an expectation that lists every exit and checks nothing else fails", async () => {
    const vague: Case = { name: "anything goes", exec: github(pr(), {}), expect: ["merged", "failed"] };
    expect(await failure(prGate as unknown as AnyWorkflow, "merge", { ...spec, cases: { merge: [...(spec.cases?.["merge"] ?? []), vague] } })).toContain("lists every exit of the state and checks nothing else");
  }, 60_000);

  it("a suite that names a state the workflow does not have", () => {
    expect(() => workflowSuite(prGate, { cases: { nope: [] } })).toThrow(/not a state with code/);
  });
});

describe("the explorer stops charging its own limits to the workflow", () => {
  it("a retryable error in a state with a retry policy ends the path as retried", async () => {
    const r = await exploreState(prGate as unknown as AnyWorkflow, "checks", { exec: github({ code: 1, stderr: "HTTP 502" }), strictExec: true });
    expect(r.failures).toEqual([]);
    expect(r.paths.map((p) => p.outcome.kind)).toEqual(["retried"]);
  }, 30_000);

  it("an agent that ends without its result in fix is retried, not a failure", async () => {
    const r = await exploreState(prGate as unknown as AnyWorkflow, "fix", {});
    expect(r.paths.some((p) => p.outcome.kind === "retried")).toBe(true);
    expect(r.failures).toEqual([]);
  }, 30_000);

  it("a sample the workflow's schema refuses is pruned", async () => {
    const r = await exploreState(prGate as unknown as AnyWorkflow, "fix", { answers: { turn: [{ outcome: "pushed", head: "h2", summary: "" }] } });
    expect(r.pruned).toBeGreaterThan(0);
    expect(r.failures).toEqual([]);
  }, 30_000);

  it("each path records the commands it ran and the data it changed", async () => {
    const r = await exploreState(prGate as unknown as AnyWorkflow, "merge", { exec: github(pr(), { code: 1, stderr: "no" }), strictExec: true });
    expect(r.paths[0]?.calls).toEqual([`gh pr merge ${URL} --merge`]);
    expect(r.paths[0]?.patched).toEqual({ note: "no" });
  }, 30_000);

  it("entries from predecessors: what the exits into a state guarantee", async () => {
    const r = await exploreState(prGate as unknown as AnyWorkflow, "fix", { entriesFrom: "predecessors" });
    expect(r.failures).toEqual([]);
    expect(r.paths.length).toBeGreaterThan(0);
  }, 30_000);
});

describe("suiteCoverage", () => {
  it("names installed workflows without a suite, and edges the suite's build lacks", () => {
    expect(suiteCoverage([prGate], [])).toEqual(["pr-gate: no suite"]);
    expect(suiteCoverage([prGate], [workflowSuite(prGate)])).toEqual([]);
  });
});

describe("a story: what only shows across states", () => {
  it("red CI is fixed, a refused merge comes back to you, the second merge goes through", async () => {
    const gh = githubWorld({ prs: [{ url: URL, head: "h1", checks: "failure" }], writes: "apply" });
    const runner = new FakeRunner();
    const rt = testRuntime({ modules: [defineModule({ name: "story", workflows: [prGate] })] }, { adapters: { runners: [runner], exec: new FakeExec(gh.exec, { strict: true }) } });
    rt.start();
    try {
      const run = scenario(rt, "red, fixed, refused, merged");
      const r = run.start(prGate, { url: URL });
      await run.transition(r.id, { from: "checks", exit: "red", to: "fix" });

      // The fixer pushes h2, and CI passes on it.
      const fixer = await run.agent(r.id, "fixer");
      gh.pr(URL).set({ head: "h2", checks: "success" });
      run.signal(r.id, defineSignal({ name: "turn", schema: FixOut }), { outcome: "pushed", head: "h2", summary: "fixed the test" });
      runner.end((fixer.ref as { id: string }).id);
      await run.transition(r.id, { from: "checks", exit: "green", to: "approval" });

      // GitHub refuses the first merge: the card comes back.
      gh.refuse("pr merge", "branch protection");
      run.answer(await run.attention(r.id, "approval"), { decision: "merge" });
      const refused = await run.transition(r.id, { from: "merge", exit: "failed", to: "approval" });
      gh.refuse("pr merge");
      run.answer(await run.attention(r.id, "approval"), { decision: "merge" });
      await run.transition(r.id, { from: "merge", exit: "merged", to: "done", after: refused.id });

      expect(gh.posted.merges).toEqual([{ url: URL, method: "merge" }]);
      // The story's moves count as exit witnesses, like explored paths.
      expect(exitCoverage(prGate, run.witnesses(r.id), { states: ["merge"] }).missing).toEqual([]);
    } finally {
      await rt.stop();
    }
  }, 30_000);
});

describe("the explorer in a plain process", () => {
  it("a wait the state raced and left behind does not end the process when the path stops", async () => {
    const raced = defineWorkflow({
      name: "raced",
      input: z.object({}),
      initial: "wait",
      states: {
        wait: {
          next: ["done"],
          async run(ctx) {
            // Two waits raced; the timer wins, the signal is left pending, never awaited again.
            const left = ctx.wait.signal(defineSignal({ name: "late", schema: z.object({}) }));
            await ctx.wait.sleep("1ms");
            void left;
            return ctx.go("done");
          },
        },
        done: { terminal: true },
      },
    });
    const unhandled: unknown[] = [];
    const listener = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", listener);
    try {
      const r = await exploreState(raced as unknown as AnyWorkflow, "wait");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(r.failures).toEqual([]);
      expect(unhandled.filter((e) => !(e instanceof Error && e.message === "visit cancelled"))).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  }, 30_000);
});
