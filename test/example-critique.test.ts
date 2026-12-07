import { afterEach, describe, expect, it } from "vitest";
import { codeCritique } from "../examples/critique.ts";
import { defineConfig, defineModule } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

describe("example: code-critique", () => {
  it("cheap loop rejects, strong loop approves in the same worktree, PR, merge, three views on what to learn", async () => {
    const files = new Map<string, string>();
    const runner = new FakeRunner();
    const rt = runtime(defineConfig({ modules: [defineModule({ name: "ex", workflows: [codeCritique] })], defaultRunner: "fake" }), {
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
    const { routine } = rt.engine.start("code-critique", { input: { repo: "/repo", task: "add retries to the client" } }, "test");
    const id = routine.id;
    const get = () => rt.store.routines.get(id);

    /** Play session n: write the files its prompt names, send its signal, exit. */
    const act = async (n: number, data: Record<string, unknown>, text = "") => {
      await until(() => runner.started.length >= n, `session ${String(n)}`);
      const prompt = runner.started[n - 1]?.prompt ?? "";
      for (const m of prompt.matchAll(/(?:critique to|answer \(Markdown\) to) `([^`]+)`/g)) if (m[1]) files.set(m[1], text);
      const signal = /rudimentary signal \S+ (\S+)/.exec(prompt)?.[1] ?? "";
      rt.engine.signal(id, signal, data, "test");
      runner.end(runner.id(n));
    };

    // cheap: three rounds, rejected in the last.
    await act(1, { summary: "retries added" });
    await act(2, { verdict: "revise", summary: "no backoff" }, "Add backoff.");
    await act(3, { summary: "backoff" });
    await act(4, { verdict: "revise", summary: "still" }, "Retries hide a timeout bug.");
    await act(5, { summary: "tweaked" });
    await act(6, { verdict: "reject", summary: "not fixable this way" }, "The timeout bug is the real problem.");

    // strong: a new Claude session in the cheap maker's worktree, told the last critique.
    await until(() => runner.started.length >= 7, "strong maker");
    expect(runner.started[6]).toMatchObject({ profile: "claude", cwd: "/repo.wt/s1", worktree: false });
    expect(runner.started[6]?.prompt).toContain("The timeout bug is the real problem.");
    await act(7, { summary: "fixed the timeout bug" });
    expect(runner.started.length).toBeLessThanOrEqual(8);
    await act(8, { verdict: "approve", summary: "good" }, "Approved.");
    expect(runner.started[7]).toMatchObject({ profile: "pi", model: "gpt-6.2-sol", cwd: "/repo.wt/s1" });

    // pr: the strong maker opens it; you say it merged.
    await act(9, { url: "https://github.com/o/r/pull/1" });
    expect(runner.resumed(9)).toBe("s7");
    await until(() => rt.store.attention.list({ status: "open" }).some((a) => a.title === "Merged?"), "merged?");
    const item = rt.store.attention.list({ status: "open" }).find((a) => a.title === "Merged?");
    rt.engine.answer(item?.id ?? "", { decision: "merged" }, "test");

    // learn: the coder's forked conversation and two outside views, side by side.
    await until(() => runner.started.length >= 12, "learn x3");
    expect(runner.forked(10)).toBe("s7");
    expect(runner.started[10]?.prompt).toContain("Retries hide a timeout bug.");
    await act(12, { done: true }, "pi view");
    await act(10, { done: true }, "coder view");
    await act(11, { done: true }, "claude view");
    await until(() => get()?.status === "done", "done");
    expect(get()?.state).toBe("done");
    expect(["coder", "claude", "pi"].map((v) => rt.store.documents.get(id, `learn/${v}`)?.body)).toEqual(["coder view", "claude view", "pi view"]);
  });
});
