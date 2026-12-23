import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyDatabase, replayCheck } from "../src/app/replaycheck.ts";
import { exploreState, formatReport } from "../src/app/explore.ts";
import { FakeExec } from "../src/app/testing.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import { change, changeWorkflow, type CheckResult } from "../src/modules/change/index.ts";
import { defineConfig } from "../src/sdk/index.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const opts = { checkout: "/repo/flows", repo: "owner/flows", checks: [{ name: "npm run check", command: "npm", args: ["run", "check"] }] };

function start(o: { failCheck?: boolean; noCommits?: boolean; prOpen?: boolean } = {}) {
  const runner = new FakeRunner();
  let head = 1;
  const exec = new FakeExec((command, args) => {
    const a = args.join(" ");
    if (command === "git" && a.endsWith("rev-parse HEAD")) return { stdout: `head${String(head)}\n` };
    if (command === "git" && a.includes("--abbrev-ref")) return { stdout: "change-allow-15\n" };
    if (command === "git" && a.includes("merge-base")) return { stdout: o.noCommits ? `head${String(head)}\n` : "base0\n" };
    if (command === "npm") return o.failCheck ? { code: 1, stdout: "error TS2322: nope" } : { stdout: "ok" };
    if (command === "gh" && args[1] === "list") return { stdout: o.prOpen ? "https://github.com/owner/flows/pull/11\n" : "" };
    if (command === "gh") return { stdout: "https://github.com/owner/flows/pull/12\n" };
    return undefined;
  });
  const rt = runtime(defineConfig({ modules: [change(opts)], defaultRunner: "fake" }), { adapters: { runners: [runner], exec }, inspectCommand: "INSPECT" });
  open.push(rt);
  rt.start();
  const { routine } = rt.engine.start("change", { input: { request: "Allow 15 ranked items per lane", context: { workflow: "purchase-research", state: "lanes" }, ask: "ask1" } }, "test");
  const get = () => rt.store.routines.get(routine.id);
  const data = () => get()?.data as { checks: CheckResult[]; pr: string | null; rounds: number; worktree: string | null; branch: string | null; base: string | null; head: string | null; feedback: string };
  const review = () => rt.store.attention.list({ status: "open" }).find((a) => a.routineId === routine.id);
  return { rt, runner, exec, id: routine.id, get, data, review, commit: () => void (head += 1) };
}

const draft = { summary: "Allow up to 15 ranked items per lane", description: "Raises the lane limit from 12 to 15.", states: [{ workflow: "purchase-research", state: "lanes" }] };

describe("the change workflow", () => {
  it("drafts in a worktree, checks, puts it up for review, and opens a PR on approval", async () => {
    const { rt, runner, exec, id, get, data, review } = start();
    await until(() => runner.started.length === 1, "the agent started");
    const spec = runner.started[0];
    expect(spec?.worktree).toBe(true);
    expect(spec?.cwd).toBe("/repo/flows");
    expect(spec?.prompt).toContain("Allow 15 ranked items per lane");
    expect(spec?.prompt).toContain("`INSPECT routine ask1`");
    expect(spec?.prompt).toContain("workflow `purchase-research`, state `lanes`");
    expect(spec?.prompt).toContain("--data-file change-1.json");
    expect(spec?.prompt).toContain("Do not push");
    rt.engine.signal(id, "turn", draft, "test");
    runner.end("s1", 0);
    const item = await until(review, "the review card");
    expect(item.kind).toBe("approval");
    expect(item.title).toBe("Change flows: Allow up to 15 ranked items per lane");
    expect(item.body).toContain("Raises the lane limit");
    expect(item.body).toContain("Checks passed: npm run check");
    expect(data()).toMatchObject({ worktree: "/repo/flows.wt/s1", branch: "change-allow-15", base: "base0", head: "head1", rounds: 1 });
    // The checks ran in the worktree, after linking the checkout's dependencies.
    expect(exec.calls.some((c) => c.command === "npm")).toBe(true);
    rt.engine.answer(item.id, { decision: "approve", comment: "" }, "test");
    await until(() => get()?.status === "done", "done");
    expect(data().pr).toBe("https://github.com/owner/flows/pull/12");
    const push = exec.calls.find((c) => c.command === "git" && c.args.includes("push"));
    expect(push?.args).toContain("HEAD:refs/heads/change-allow-15");
    const gh = exec.calls.find((c) => c.command === "gh" && c.args[1] === "create");
    expect(gh?.args).toEqual(expect.arrayContaining(["-R", "owner/flows", "--base", "main", "--head", "change-allow-15", "--title", draft.summary]));
    expect(gh?.input).toContain("## Checks");
    expect(gh?.input).toContain("`ask1`");
  });

  it("sends a change back with the comment, resuming the agent, and tells it which checks failed", async () => {
    const { rt, runner, id, data, review, commit } = start({ failCheck: true });
    await until(() => runner.started.length === 1, "first round");
    rt.engine.signal(id, "turn", draft, "test");
    runner.end("s1", 0);
    const first = await until(review, "first review");
    expect(first.body).toContain("**Checks failed:** npm run check");
    rt.engine.answer(first.id, { decision: "revise", comment: "Make it 14, not 15." }, "test");
    await until(() => runner.started.length === 2, "second round");
    expect(runner.resumed(2)).toBe("s1");
    const prompt = runner.started[1]?.prompt ?? "";
    expect(prompt).toContain("Make it 14, not 15.");
    expect(prompt).toContain("error TS2322");
    expect(prompt).toContain("change-2.json");
    commit();
    rt.engine.signal(id, "turn", { ...draft, summary: "Allow up to 14" }, "test");
    runner.end("s2", 0);
    const second = await until(() => review()?.id !== first.id && review(), "second review");
    expect(second.title).toBe("Change flows: Allow up to 14");
    // The base stays where the branch started; the head moves.
    expect(data()).toMatchObject({ rounds: 2, base: "base0", head: "head2", feedback: "Make it 14, not 15." });
  });

  it("takes the branch's open PR instead of opening a second one", async () => {
    const { rt, runner, exec, id, get, data, review } = start({ prOpen: true });
    await until(() => runner.started.length === 1, "the agent started");
    rt.engine.signal(id, "turn", draft, "test");
    runner.end("s1", 0);
    rt.engine.answer((await until(review, "review")).id, { decision: "approve", comment: "" }, "test");
    await until(() => get()?.status === "done", "done");
    expect(data().pr).toBe("https://github.com/owner/flows/pull/11");
    expect(exec.calls.some((c) => c.command === "gh" && c.args[1] === "create")).toBe(false);
  });

  it("discards without pushing anything", async () => {
    const { rt, runner, exec, id, get, review } = start();
    await until(() => runner.started.length === 1, "the agent started");
    rt.engine.signal(id, "turn", draft, "test");
    runner.end("s1", 0);
    const item = await until(review, "review");
    rt.engine.answer(item.id, { decision: "discard", comment: "not now" }, "test");
    await until(() => get()?.state === "discarded", "discarded");
    expect(exec.calls.some((c) => c.args.includes("push") || c.command === "gh")).toBe(false);
  });

  it("reviews what an agent that sent nothing committed", async () => {
    const { runner, review } = start();
    await until(() => runner.started.length === 1, "the agent started");
    runner.end("s1", 0);
    const item = await until(review, "review");
    expect(item.body).toContain("The agent sent no result, but committed something");
    expect(item.options).toContain("approve");
  });

  it("offers no approval when there are no commits, only another try", async () => {
    const { rt, runner, id, get, review } = start({ noCommits: true });
    await until(() => runner.started.length === 1, "the agent started");
    rt.engine.signal(id, "turn", draft, "test");
    runner.end("s1", 0);
    const item = await until(review, "the empty card");
    expect(get()?.state).toBe("empty");
    expect(item.options).not.toContain("approve");
    rt.engine.answer(item.id, { decision: "revise", comment: "Commit it this time." }, "test");
    await until(() => runner.started.length === 2, "another round");
    expect(runner.started[1]?.prompt).toContain("Commit it this time.");
  });
});

describe("change: a restart while it waits for review", () => {
  it("replays without running a command again", async () => {
    const dir = tempDir();
    const runner = new FakeRunner();
    const exec = new FakeExec((command, args) => (command === "git" ? { stdout: args.includes("merge-base") ? "base0\n" : "head1\n" } : undefined));
    const config = defineConfig({ modules: [change(opts)], defaultRunner: "fake" });
    const rt = runtime(config, { dataDir: dir, adapters: { runners: [runner], exec } });
    rt.start();
    const { routine } = rt.engine.start("change", { input: { request: "x" } }, "test");
    await until(() => runner.started.length === 1, "the agent started");
    rt.engine.signal(routine.id, "turn", draft, "test");
    runner.end("s1", 0);
    // Waiting for the review itself, not just the move: the visit must have run its commands before the restart.
    await until(() => rt.store.routines.get(routine.id)?.state === "review" && rt.store.attention.list({ routineId: routine.id, status: "open" }).length > 0, "the review waits for you");
    await rt.stop();
    const copy = copyDatabase(join(dir, "rudimentary.db"));
    const r = await replayCheck(config, copy, { settleMs: 300 });
    rmSync(copy, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    expect(r.routines.map((x) => [x.state, x.same])).toEqual([["review", true]]);
    expect(r.commands).toEqual([]);
  });
});

describe("change: the contract explorer", () => {
  for (const name of ["draft", "check", "review", "empty", "pr"]) {
    it(name, async () => {
      // The check state is entered both with a change to check and without one.
      const entries = { check: [{ data: {} }, { data: { worktree: "/wt/flows", branch: "change-x", base: "a1b2c3d", head: "e4f5a6b" } }] };
      const r = await exploreState(changeWorkflow(opts) as unknown as AnyWorkflow, name, {
        maxPaths: 40, entries,
        // A successful draft must leave an actual head in its fake worktree.
        // An agent ending with no result still takes `failed` without injecting long retry chains.
        ...(name === "draft" ? { strictExec: true, exec: (command, args) => {
          if (command !== "git") return undefined;
          if (args.includes("--abbrev-ref")) return { stdout: "change-test\n" };
          if (args.includes("merge-base")) return { stdout: "base0\n" };
          if (args.includes("rev-parse")) return { stdout: "head1\n" };
          return undefined;
        } } : {}),
      });
      expect(formatReport([r])).not.toContain("✗");
    }, 30_000);
  }
});
