import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exploreState, formatReport } from "../src/app/explore.ts";
import type { AnyWorkflow, Config } from "../src/core/define.ts";
import { decisionMarkdown, decisionProblem, decisionSpec, type DecisionRequest } from "../src/core/decision.ts";
import { blocks, defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { decisionCard, evidenceItems, evidenceTarget } from "../ui/src/decisions.ts";
import { runtime, tempDir, until } from "./helpers.ts";

const config = (...workflows: unknown[]): Config => defineConfig({ modules: [defineModule({ name: "t", workflows: workflows as AnyWorkflow[] })] });
const wf = (w: unknown) => w as AnyWorkflow;

type S = "ask" | "again" | "done" | "dropped";
const Data = z.object({ note: z.string().default(""), picked: z.string().default("") });
const b = blocks<S, Record<string, never>, z.infer<typeof Data>>();

/** The card the tests put up: one lane fell short. */
const card = {
  title: "Lane audit failed",
  reason: "Lane **prices** did not pass its audit: no sources newer than 2025.",
  evidence: [
    { label: "lane prices", ref: { routine: "abc123" }, note: "outcome reject" },
    { label: "its report", ref: { document: "lanes/prices/attempt-1" } },
    { label: "the auditor's transcript", ref: { session: "s1" } },
    { label: "the board", ref: { url: "https://example.com/board" } },
    "Two other lanes passed.",
  ],
  options: {
    retry: { label: "retry the lane", consequence: "runs the lane again, with your comment" },
    continue: { consequence: "goes on without it: an explicit gap in the report" },
  },
};

describe("wait.decision", () => {
  it("puts up a structured card and returns the option, the comment and who answered", async () => {
    const flow = defineWorkflow({
      name: "decide", input: z.object({}), data: Data, initial: "ask",
      states: {
        ask: { next: ["done"], async run(ctx) {
          const a = await ctx.wait.decision(card);
          await ctx.patch({ picked: `${a.option}/${a.decision}/${a.comment}/${a.by}` });
          return ctx.go("done");
        } },
        again: { terminal: true }, dropped: { terminal: true }, done: { terminal: true },
      },
    });
    const rt = runtime(config(flow));
    try {
      rt.start();
      const id = rt.engine.start("decide", { input: {} }, "test").routine.id;
      const item = await until(() => rt.store.attention.list({ routineId: id, status: "open" })[0], "decision card");
      expect(item.kind).toBe("approval");
      expect(item.options).toEqual(["retry", "continue"]);
      expect(item.spec).toEqual({
        reason: card.reason,
        evidence: [
          { label: "lane prices", ref: { routine: "abc123" }, note: "outcome reject" },
          { label: "its report", ref: { document: "lanes/prices/attempt-1" }, note: "" },
          { label: "the auditor's transcript", ref: { session: "s1" }, note: "" },
          { label: "the board", ref: { url: "https://example.com/board" }, note: "" },
          { label: "Two other lanes passed.", ref: null, note: "" },
        ],
        options: [
          { name: "retry", label: "retry the lane", consequence: "runs the lane again, with your comment" },
          { name: "continue", label: "continue", consequence: "goes on without it: an explicit gap in the report" },
        ],
      });
      // The body is the same card as Markdown, for the CLI and anything that does not read the spec.
      expect(item.body).toBe(decisionMarkdown(decisionSpec(card)));
      expect(item.body).toContain("- [the board](https://example.com/board)");
      expect(item.body).toContain("- **retry the lane**: runs the lane again");
      rt.engine.answer(item.id, { decision: "continue", comment: "fine" }, "alice");
      await until(() => rt.store.routines.get(id)?.status === "done", "done");
      expect((rt.store.routines.get(id)?.data as { picked: string }).picked).toBe("continue/continue/fine/alice");
    } finally {
      await rt.stop();
    }
  });

  it("refuses a card without a reason or an option without a consequence; a contracted state calls it a contract breach", async () => {
    const plain = defineWorkflow({
      name: "plain", input: z.object({}), initial: "ask",
      states: { ask: { next: ["done"], async run(ctx) {
        await ctx.wait.decision({ ...card, reason: "  " });
        return ctx.go("done");
      } }, done: { terminal: true } },
    });
    const contracted = defineWorkflow({
      name: "contracted", input: z.object({}), data: Data, initial: "ask",
      states: {
        ask: b.state({
          contract: { exits: { ok: { to: "done", label: "ok" } } },
          async run(ctx) {
            await ctx.wait.decision({ ...card, options: { retry: { consequence: "" } } });
            return ctx.exit("ok");
          },
        }),
        again: { terminal: true }, dropped: { terminal: true }, done: { terminal: true },
      },
    });
    const rt = runtime(config(plain, contracted));
    try {
      rt.start();
      const a = rt.engine.start("plain", { input: {} }, "test").routine.id;
      const c = rt.engine.start("contracted", { input: {} }, "test").routine.id;
      await until(() => rt.store.routines.get(a)?.status === "failed" && rt.store.routines.get(c)?.status === "failed", "both fail");
      expect(rt.store.routines.get(a)?.error).toContain(`decision "Lane audit failed": the reason is empty`);
      expect(rt.store.routines.get(c)?.error).toMatch(/^contract: state ask: decision "Lane audit failed": option retry says nothing about what happens/);
      expect(rt.store.attention.list({}).filter((x) => x.kind === "approval")).toEqual([]);
    } finally {
      await rt.stop();
    }
  });

  it("resumes a routine parked on wait.approval with the same title, after a restart on code that uses wait.decision", async () => {
    const dataDir = tempDir();
    const version = (decide: boolean) =>
      defineWorkflow({
        name: "upgrade", input: z.object({}), data: Data, initial: "ask",
        states: {
          ask: { next: ["done"], async run(ctx) {
            await ctx.step("before", () => 1);
            if (!decide) {
              const a = await ctx.wait.approval({ title: card.title, body: "old body", options: ["retry", "continue"] });
              await ctx.patch({ picked: a.decision });
            } else {
              const a = await ctx.wait.decision(card);
              await ctx.patch({ picked: `${a.option}:${a.comment}:${a.by}` });
            }
            return ctx.go("done");
          } },
          done: { terminal: true },
        },
      });
    const old = runtime(config(version(false)), { dataDir });
    let id = "";
    try {
      old.start();
      id = old.engine.start("upgrade", { input: {} }, "test").routine.id;
      await until(() => old.store.attention.list({ routineId: id, status: "open" })[0], "the old approval");
    } finally {
      await old.stop();
    }
    const rt = runtime(config(version(true)), { dataDir });
    try {
      rt.start();
      await rt.engine.idle();
      const open = rt.store.attention.list({ routineId: id, status: "open" });
      // The same item: the new code re-attached to the old wait instead of putting up a second card.
      expect(open.map((a) => [a.title, a.body])).toEqual([[card.title, "old body"]]);
      expect(rt.store.routines.get(id)?.error ?? null).toBeNull();
      rt.engine.answer(open[0]?.id ?? "", { decision: "retry", comment: "again" }, "alice");
      await until(() => rt.store.routines.get(id)?.status === "done", "done on the new code");
      expect((rt.store.routines.get(id)?.data as { picked: string }).picked).toBe("retry:again:alice");
    } finally {
      await rt.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("options offered only when they apply", () => {
  it("leaves out an option without a value, and types a card whose options depend on the data", () => {
    const imported = Math.random() < 2;
    const req: DecisionRequest<"retry" | "stop" | "drop"> = {
      title: "t",
      reason: "r",
      options: imported ? { retry: { consequence: "again" }, stop: { consequence: "stops" } } : { retry: { consequence: "again" }, drop: { consequence: "drops" } },
    };
    expect(decisionSpec(req).options.map((o) => o.name)).toEqual(["retry", "stop"]);
    expect(decisionSpec({ title: "t", reason: "r", options: { a: { consequence: "x" }, b: undefined } }).options.map((o) => o.name)).toEqual(["a"]);
    expect(decisionProblem({ title: "t", reason: "r", options: { b: undefined } })).toBe('decision "t": no options');
  });
});

describe("StateDef.retired", () => {
  /** v1 raced a signal against the approval; v2 dropped the signal. */
  const version = (v: 1 | 2, retired?: string[]) =>
    defineWorkflow({
      name: "retire", input: z.object({}), data: Data, initial: "ask",
      states: {
        ask: { next: ["done"], ...(retired ? { retired } : {}), async run(ctx) {
          if (v === 1) {
            const took = ctx.wait.signal("turn");
            const a = ctx.wait.approval({ title: card.title, options: ["retry", "continue"] });
            const first = await Promise.race([a.then((x) => x.decision), took.then(() => "signal")]);
            await ctx.patch({ picked: first });
          } else {
            const a = await ctx.wait.decision(card);
            await ctx.patch({ picked: a.option });
          }
          await ctx.step("after", () => 1);
          return ctx.go("done");
        } },
        done: { terminal: true },
      },
    });

  async function parkThenUpgrade(retired: string[] | undefined) {
    const dataDir = tempDir();
    const old = runtime(config(version(1)), { dataDir });
    let id = "";
    try {
      old.start();
      id = old.engine.start("retire", { input: {} }, "test").routine.id;
      await until(() => old.store.attention.list({ routineId: id, status: "open" })[0], "the approval");
    } finally {
      await old.stop();
    }
    const rt = runtime(config(version(2, retired)), { dataDir });
    return { rt, id, cleanup: async () => { await rt.stop(); rmSync(dataDir, { recursive: true, force: true }); } };
  }

  it("lets a visit recorded on older code pass over an operation the state no longer makes", async () => {
    const { rt, id, cleanup } = await parkThenUpgrade(["wait:signal:turn"]);
    try {
      rt.start();
      const item = await until(() => rt.store.attention.list({ routineId: id, status: "open" })[0], "the approval");
      rt.engine.answer(item.id, { decision: "continue", comment: "" }, "alice");
      await until(() => rt.store.routines.get(id)?.status === "done", "done");
      expect((rt.store.routines.get(id)?.data as { picked: string }).picked).toBe("continue");
      // The operations after the retired one keep the positions they would have had: nothing else shifted.
      expect(rt.store.journal.all(id).map((j) => j.key).filter((k) => /^run\//.test(k)).sort()).toEqual(["run/1:wait:Lane audit failed", "run/2:step:patch", "run/3:step:after"]);
    } finally {
      await cleanup();
    }
  });

  it("without it, the same change fails the visit as a non-deterministic replay", async () => {
    const { rt, id, cleanup } = await parkThenUpgrade(undefined);
    try {
      rt.start();
      await until(() => rt.store.routines.get(id)?.status === "failed", "failed");
      expect(rt.store.routines.get(id)?.error).toContain("non-deterministic replay at step run/0: expected wait:signal:turn, got wait:Lane audit failed");
    } finally {
      await cleanup();
    }
  });
});

describe("decisions in contracts and the explorer", () => {
  const options = { retry: { consequence: "again" }, drop: { consequence: "dropped" } };
  const flow = (declared: boolean) =>
    defineWorkflow({
      name: "explore-decide", input: z.object({}), data: Data, initial: "ask",
      states: {
        ask: b.state({
          contract: {
            writes: ["note"],
            exits: { again: { to: "again", label: "again" }, dropped: { to: "dropped", label: "dropped" } },
            ...(declared ? { decides: [{ title: "Lane audit failed", options }] } : { decides: [{ title: "something else", options: { yes: { consequence: "y" } } }] }),
          },
          async run(ctx) {
            const a = await ctx.wait.decision({ title: "Lane audit failed", reason: "it failed", options });
            await ctx.patch({ note: a.comment });
            return a.option === "retry" ? ctx.exit("again") : ctx.exit("dropped");
          },
        }),
        again: { terminal: true }, done: { terminal: true }, dropped: { terminal: true },
      },
    });

  it("lists declared decisions in the manifest, a decision block's own one too", () => {
    expect(flow(true).states.ask.contract?.decides).toEqual([{ title: "Lane audit failed", options: [{ name: "retry", label: "retry", consequence: "again" }, { name: "drop", label: "drop", consequence: "dropped" }] }]);
    const block = b.decision({ title: "Go?", reason: () => "r", options: { go: { to: "done", label: "go on", consequence: "goes on" } } });
    expect(block.contract?.decides).toEqual([{ title: "Go?", options: [{ name: "go", label: "go on", consequence: "goes on" }] }]);
  });

  it("explores every option of a decision as a branch", async () => {
    const r = await exploreState(wf(flow(true)), "ask");
    expect(formatReport([r])).not.toContain("✗");
    expect(r.taken).toEqual({ again: 1, dropped: 1 });
    expect(r.paths.map((p) => p.steps.at(-1))).toEqual(['ask · you decide "Lane audit failed" → retry', 'ask · you decide "Lane audit failed" → drop']);
  }, 30_000);

  it("reports a decision the contract's decides does not declare", async () => {
    const r = await exploreState(wf(flow(false)), "ask");
    expect(r.failures[0]?.outcome).toMatchObject({ kind: "violation", message: expect.stringContaining('puts up decision "Lane audit failed" with options retry, drop, which its contract\'s decides does not declare') as unknown });
  }, 30_000);
});

describe("the dashboard's card", () => {
  it("reads the card from an approval's spec, and nothing from a plain approval", () => {
    const spec = decisionSpec(card);
    expect(decisionCard(JSON.parse(JSON.stringify(spec)))).toEqual(spec);
    expect(decisionCard(null)).toBeNull();
    expect(decisionCard({ document: "plan" })).toBeNull();
  });

  it("links each kind of evidence: routines to their page, URLs out, documents and transcripts in place", () => {
    expect(evidenceTarget({ routine: "abc" }, "me")).toEqual({ page: "/routines/abc" });
    expect(evidenceTarget({ url: "https://x" }, "me")).toEqual({ href: "https://x" });
    expect(evidenceTarget({ session: "s1" }, "me")).toEqual({ session: "s1" });
    expect(evidenceTarget({ document: "plan" }, "me")).toEqual({ document: "plan", routine: "me", version: null });
    expect(evidenceTarget({ document: "plan", routine: "child", version: 2 }, "me")).toEqual({ document: "plan", routine: "child", version: 2 });
    expect(evidenceTarget({ document: "plan" }, null)).toBeNull();
  });

  it("links visits into the story, workflows to a state's card or a field's flow, and opens source files in place", () => {
    expect(evidenceTarget({ routine: "abc", visit: 4 }, null)).toEqual({ page: "/routines/abc?visit=4" });
    expect(evidenceTarget({ workflow: "research", state: "lanes" }, null)).toEqual({ page: "/workflows/research?state=lanes" });
    expect(evidenceTarget({ workflow: "research", field: "criteria" }, null)).toEqual({ page: "/workflows/research?field=criteria" });
    expect(evidenceTarget({ repo: "flows", sha: "abc1234", path: "workflows/x.ts", line: 9 }, null)).toEqual({ file: { repo: "flows", sha: "abc1234", path: "workflows/x.ts", line: 9 } });
    // From JSON (an ask's sources): the visit is kept, unknown shapes are plain text.
    expect(evidenceItems([{ label: "v", ref: { routine: "a", visit: 2 } }, { label: "x", ref: { nope: 1 } }])).toEqual([
      { label: "v", ref: { routine: "a", visit: 2 }, note: "" },
      { label: "x", ref: null, note: "" },
    ]);
  });
});
