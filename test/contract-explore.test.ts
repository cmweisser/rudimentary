import { describe, expect, it } from "vitest";
import { b, contractResearch, Data, hasCriteria, hasLanes, Input, researchLane, ScopeOut, states } from "../examples/contract-research.ts";
import { exploreState, exploreWorkflow, formatReport, type ExploreOptions, type StateReport } from "../src/app/explore.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import { agentTurn, blocks, defineWorkflow, z } from "../src/sdk/index.ts";

const wf = (w: unknown) => w as AnyWorkflow;
const opts: ExploreOptions = { children: [wf(researchLane)] };

/** The flow with some states replaced: one planted bug per mutant. */
function mutant(replace: Record<string, unknown>) {
  return wf(defineWorkflow({ name: "contract-research", input: Input, data: Data, initial: "intake", states: { ...states, ...replace } }));
}
const messages = (r: StateReport) => r.failures.map((f) => (f.outcome.kind === "violation" || f.outcome.kind === "error" ? f.outcome.message : f.outcome.kind)).join("\n");

// This is the whole of a generated suite: one test per state, nothing written by hand.
describe("contract-research: every state, every path", () => {
  for (const [name, st] of Object.entries(contractResearch.states)) {
    if (st.terminal) continue;
    it(name, async () => {
      const r = await exploreState(wf(contractResearch), name, opts);
      expect(formatReport([r])).not.toContain("✗");
    }, 30_000);
  }
  it("the lane child workflow too", async () => {
    const reports = await exploreWorkflow(wf(researchLane));
    expect(formatReport(reports)).not.toContain("✗");
  }, 30_000);
});

describe("faults: crashed agents and failed children still leave through declared exits", () => {
  it.each(["scope", "lanes"])("%s", async (name) => {
    const r = await exploreState(wf(contractResearch), name, { ...opts, faults: true, maxPaths: 40 });
    expect(r.failures.filter((f) => f.outcome.kind !== "truncated")).toEqual([]);
    expect(Object.keys(r.taken).length).toBeGreaterThan(0);
  }, 60_000);
});

describe("mutants: each planted bug is found", () => {
  it("an exit taken without what it promises (ready, with no criteria)", async () => {
    const m = mutant({
      scope: b.agentStep({
        role: "scoper",
        output: ScopeOut,
        contract: { writes: ["criteria", "scopeNote"], exits: { ready: { to: "lanes", label: "criteria", ensures: hasCriteria }, unclear: { to: "scopeDecision", label: "unclear" } } },
        agent: () => ({ profile: "claude", mode: "batch", prompt: "scope" }),
        then: (out) => (out?.verdict === "clear" ? { exit: "ready", patch: { criteria: out.criteria } } : { exit: "unclear", patch: { scopeNote: "n" } }),
      }),
    });
    const r = await exploreState(m, "scope", opts);
    expect(messages(r)).toContain("leaves through ready, which promises");
    // The failing path reads as a test case: what the agent sent.
    expect(r.failures[0]?.steps.join("\n")).toContain('"verdict":"clear","criteria":[]');
  }, 30_000);

  it("a write the contract does not declare", async () => {
    const m = mutant({
      intake: b.state({
        contract: { reads: ["input.question"], writes: ["slug"], exits: { named: { to: "scope", label: "named" } } },
        async run(ctx) {
          await ctx.patch({ slug: "s", criteria: [] });
          return ctx.exit("named");
        },
      }),
    });
    expect(messages(await exploreState(m, "intake", opts))).toContain("writes data.criteria");
  }, 30_000);

  it("a read the contract does not declare", async () => {
    const m = mutant({
      scopeDecision: b.decision({
        title: "Scope unclear",
        contract: { reads: ["data.scopeNote"], requires: z.object({ scopeNote: z.string().min(1) }) },
        reason: (ctx) => `${ctx.data.scopeNote} (${String(ctx.data.lanes.length)} lanes so far)`,
        options: { retry: { to: "scope", consequence: "again" }, drop: { to: "dropped", consequence: "stop" } },
      }),
    });
    expect(messages(await exploreState(m, "scopeDecision", opts))).toContain("reads data.lanes");
  }, 30_000);

  it("a declared exit no path can take", async () => {
    const m = mutant({
      scope: b.agentStep({
        role: "scoper",
        output: ScopeOut,
        contract: {
          writes: ["criteria", "scopeNote"],
          exits: { ready: { to: "lanes", label: "criteria" }, unclear: { to: "scopeDecision", label: "unclear" }, tooBroad: { to: "scopeDecision", label: "the question is too broad" } },
        },
        agent: () => ({ profile: "claude", mode: "batch", prompt: "scope" }),
        then: (out) => (out?.criteria.length ? { exit: "ready", patch: { criteria: out.criteria } } : { exit: "unclear", patch: { scopeNote: "n" } }),
      }),
    });
    expect((await exploreState(m, "scope", opts)).unreached).toEqual(["tooBroad"]);
  }, 30_000);

  it("a decision that can be raised with nothing to decide (the incident)", async () => {
    const m = mutant({
      laneDecision: b.decision({
        title: "Research lanes need a decision",
        contract: { reads: ["data.lanes"], requires: hasLanes }, // as first written: lanes exist, nothing more
        reason: (ctx) => ctx.data.lanes.filter((l) => l.verdict !== "approve").map((l) => l.summary).join("\n"),
        options: { retry: { to: "lanes", consequence: "again" }, continue: { to: "report", consequence: "on" } },
      }),
    });
    const all = messages(await exploreState(m, "laneDecision", opts));
    expect(all).toContain("the reason is empty");
    expect(all).toContain("guard of lanes refused"); // retry leads to a state whose requires is not met
  }, 30_000);

  it("a free-text gate written as plain code is reported as uncontracted", async () => {
    const m = mutant({
      laneDecision: {
        next: ["lanes", "report"],
        async run(ctx: { wait: { approval: (r: object) => Promise<{ decision: string }> }; go: (s: string) => unknown }) {
          const a = await ctx.wait.approval({ title: "Research lanes need a decision", body: "- Scope: reject", options: ["retry", "continue"] });
          return ctx.go(a.decision === "retry" ? "lanes" : "report");
        },
      },
    });
    const r = await exploreState(m, "laneDecision", opts);
    expect(r.contracted).toBe(false);
    expect(formatReport([r])).toContain("no contract");
  }, 30_000);

  it("a decision without a reason, or an option without a consequence, does not compile", () => {
    // @ts-expect-error reason is required
    b.decision({ title: "t", options: { ok: { to: "done", consequence: "c" } } });
    // @ts-expect-error every option says what happens
    b.decision({ title: "t", reason: () => "r", options: { ok: { to: "done" } } });
  });
});

describe("loop: a critique loop with a contract", () => {
  type S = "draft" | "done" | "ask";
  const LoopData = z.object({ note: z.string().default("") });
  const lb = blocks<S, { task: string }, z.infer<typeof LoopData>>();
  const flow = (onFinish: Parameters<typeof lb.loop>[0]["onFinish"]) =>
    wf(defineWorkflow({
      name: "loopy",
      input: z.object({ task: z.string() }),
      data: LoopData,
      initial: "draft",
      states: {
        draft: lb.loop({
          name: "draft",
          maxRounds: 1,
          contract: { reads: ["input.task"], writes: ["note"], exits: { approve: { to: "done", label: "approved" }, reject: { to: "ask", label: "rejected" }, stalled: { to: "ask", label: "stalled" } } },
          maker: (ctx) => ({ profile: "claude", prompt: () => `do ${ctx.input.task}` }),
          checker: () => ({ profile: "claude", prompt: () => "check" }),
          ...(onFinish ? { onFinish } : {}),
        }),
        done: { terminal: true },
        ask: { terminal: true },
      },
    }));

  it("every outcome is an exit, and the explorer reaches all three", async () => {
    const r = await exploreState(flow(async (ctx, rec) => ctx.patch({ note: rec.outcome })), "draft");
    expect(formatReport([r])).not.toContain("✗");
    expect(Object.keys(r.taken).sort()).toEqual(["approve", "reject", "stalled"]);
  }, 60_000);

  it("onFinish gets the checked context", async () => {
    const r = await exploreState(flow(async (ctx) => ctx.patch({ note: "x", other: 1 } as never)), "draft");
    expect(messages(r)).toContain("writes data.other");
  }, 60_000);
});

describe("explorer: where it starts, where it stops, what the world answers", () => {
  type S = "check" | "next" | "done";
  const Data2 = z.object({ branch: z.string().default(""), mode: z.enum(["quick", "full"]).default("quick") });
  const sb = blocks<S, { repo: string }, z.infer<typeof Data2>>();
  const make = (check: ReturnType<typeof sb.state>, retry = false) =>
    wf(defineWorkflow({
      name: "opts",
      input: z.object({ repo: z.string() }),
      data: Data2,
      initial: "check",
      ...(retry ? { retry: { max: 3, backoff: "1m" as const } } : {}),
      states: {
        check,
        // A next state that fails at once: none of the explored state's business.
        next: { next: ["done"], run: () => { throw new Error("next state failed"); } },
        done: { terminal: true },
      },
    }));

  it("stops where the explored state leaves; the next state's failure is not charged to it", async () => {
    const r = await exploreState(make(sb.state({ contract: { exits: { ok: { to: "next", label: "ok" } } }, run: (ctx) => ctx.exit("ok") })), "check");
    expect(r.failures).toEqual([]);
    expect(r.taken).toEqual({ ok: 1 });
  }, 30_000);

  it("a throw fails the path at once, even with a retry policy", async () => {
    const t = Date.now();
    const r = await exploreState(make(sb.state({ contract: { exits: { ok: { to: "next", label: "ok" } } }, run: () => { throw new Error("boom"); } }), true), "check");
    expect(messages(r)).toContain("boom");
    expect(Date.now() - t).toBeLessThan(5000);
  }, 30_000);

  it("exec answers what the test says, so code that branches on a command's output is reached", async () => {
    const st = sb.state({
      contract: { reads: ["input.repo"], writes: ["branch"], exits: { clean: { to: "next", label: "clean" }, dirty: { to: "next", label: "dirty" } } },
      async run(ctx) {
        const r = await ctx.exec("git", ["status", "--porcelain"], { cwd: ctx.input.repo });
        await ctx.patch({ branch: "main" });
        return ctx.exit(r.stdout.trim() ? "dirty" : "clean");
      },
    });
    const r = await exploreState(make(st), "check", { exec: (cmd) => (cmd === "git" ? { stdout: " M file.ts\n" } : undefined) });
    expect(r.taken).toEqual({ dirty: 1 });
  }, 30_000);

  it("entries replace sampled starting points; one the state's requires refuses is reported", async () => {
    const st = sb.state({
      contract: { reads: ["data.mode"], requires: z.object({ branch: z.string().min(1) }), exits: { quick: { to: "next", label: "quick" }, full: { to: "next", label: "full" } } },
      run: (ctx) => ctx.exit(ctx.data.mode),
    });
    const ok = await exploreState(make(st), "check", { entries: { check: [{ data: { branch: "b", mode: "quick" } }, { data: { branch: "b", mode: "full" } }] } });
    expect(ok.taken).toEqual({ quick: 1, full: 1 });
    const refused = await exploreState(make(st), "check", { entries: { check: [{ data: { branch: "" } }] } });
    expect(messages(refused)).toContain("refused by its requires");
  }, 30_000);

  it("each path names the agents it started, with what they may read: a case can pin a sandbox", async () => {
    const st = sb.state({
      contract: { reads: ["input.repo"], exits: { ok: { to: "next", label: "ok" } } },
      async run(ctx) {
        await agentTurn(ctx, { profile: "claude", mode: "batch", description: "fixer", cwd: "/work", read: ["/git/other"], prompt: "p", signal: "done", schema: z.object({}) });
        return ctx.exit("ok");
      },
    });
    const r = await exploreState(make(st), "check");
    expect(r.paths.length).toBeGreaterThan(0);
    for (const p of r.paths) expect(p.agents.map((a) => [a.description, a.cwd, a.read])).toEqual([["fixer", "/work", ["/git/other"]]]);
  }, 30_000);

  it("agentTurn takes a contracted context", () => {
    sb.state({
      contract: { exits: { ok: { to: "next", label: "ok" } } },
      async run(ctx) {
        await agentTurn(ctx, { profile: "claude", mode: "batch", description: "d", prompt: "p", schema: z.object({}) });
        return ctx.exit("ok");
      },
    });
  });
});

describe("decision: per-run titles and options that write", () => {
  type S = "ask" | "again" | "done";
  const DD = z.object({ subject: z.string().default("#12"), picked: z.string().default("") });
  const db = blocks<S, Record<string, never>, z.infer<typeof DD>>();
  const flow = wf(defineWorkflow({
    name: "asking",
    input: z.object({}),
    data: DD,
    initial: "ask",
    states: {
      ask: db.decision({
        title: (ctx) => `Merge ${ctx.data.subject}?`,
        manifestTitle: "Merge the PR?",
        contract: { reads: ["data.subject"], writes: ["picked"] },
        reason: (ctx) => `${ctx.data.subject} is green.`,
        options: {
          merge: { to: "done", consequence: "Merges it.", patch: () => ({ picked: "merge" }), ensures: z.object({ picked: z.literal("merge") }) },
          wait: { to: "again", consequence: "Asks again later." },
        },
      }),
      again: { next: ["ask"] },
      done: { terminal: true },
    },
  }));

  it("the card names the run's subject, the manifest a fixed title, and an option's patch lands before its exit", async () => {
    expect(flow.states["ask"]?.contract?.decision?.title).toBe("Merge the PR?");
    const r = await exploreState(flow, "ask");
    expect(formatReport([r])).not.toContain("✗");
    expect(r.taken).toEqual({ merge: 1, wait: 1 });
    expect(r.paths.map((p) => p.steps.join(" ")).join("\n")).toContain('you decide "Merge #12?"');
  }, 30_000);

  it("a path cut off at maxDepth is counted, not failed", async () => {
    const loopy = wf(defineWorkflow({
      name: "forever",
      input: z.object({}),
      data: DD,
      initial: "ask",
      states: {
        ask: db.state({
          contract: { exits: { ok: { to: "done", label: "ok" } } },
          async run(ctx) {
            for (;;) if ((await ctx.wait.approval({ title: "again?", options: ["again", "stop"] })).decision === "stop") return ctx.exit("ok");
          },
        }),
        again: { next: ["ask"] },
        done: { terminal: true },
      },
    }));
    const r = await exploreState(loopy, "ask", { maxDepth: 4 });
    expect(r.failures).toEqual([]);
    expect(r.truncated).toBeGreaterThan(0);
    expect(formatReport([r])).toContain("cut off at maxDepth");
  }, 30_000);
});
