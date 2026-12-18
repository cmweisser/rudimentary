import { describe, expect, it } from "vitest";
import { b, contractResearch, Data, hasCriteria, hasLanes, Input, researchLane, ScopeOut, states } from "../examples/contract-research.ts";
import { exploreState, exploreWorkflow, formatReport, type ExploreOptions, type StateReport } from "../src/app/explore.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import { blocks, defineWorkflow, z } from "../src/sdk/index.ts";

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
