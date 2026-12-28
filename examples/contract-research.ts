// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { blocks, defineWorkflow, z } from "../src/sdk/index.ts";

/**
 * A small research flow written only with the building blocks, so every
 * state declares its contract and the contract explorer can test it without
 * a hand-written test. A question is scoped, researched in parallel lanes, and reported:
 *
 *   intake ─► scope (agent) ─ready─► lanes (child routines) ─approved─► report (agent) ─► done
 *               │ unclear              │ shortfall                        │ missing
 *               ▼                      ▼                                  ▼
 *             scope decision         lane decision ─continue─► report   report decision
 *             retry ▸ scope          retry ▸ lanes                       retry ▸ report
 *             drop  ▸ dropped                                            drop  ▸ dropped
 */

/* ------------------------------------------------------------- one lane */

export const LaneInput = z.object({ criterion: z.string().min(1), feedback: z.string().default("") });
export const LaneOut = z.object({ verdict: z.enum(["approve", "reject"]), summary: z.string().min(1) });
type LaneState = "research" | "done";
type LaneData = { verdict: "approve" | "reject" | "none"; summary: string };
const lane = blocks<LaneState, z.infer<typeof LaneInput>, LaneData>();

export const researchLane = defineWorkflow({
  name: "contract-lane",
  title: "Research lane",
  input: LaneInput,
  data: z.object({ verdict: z.enum(["approve", "reject", "none"]).default("none"), summary: z.string().default("") }),
  result: LaneOut,
  initial: "research",
  states: {
    research: lane.agentStep({
      title: "Research and audit",
      role: "researcher",
      output: LaneOut,
      contract: {
        reads: ["input.criterion", "input.feedback"],
        writes: ["verdict", "summary"],
        exits: { finished: { to: "done", label: "the auditor gave a verdict", ensures: LaneOut } },
      },
      agent: (ctx) => ({ prompt: `Research "${ctx.input.criterion}" and have it audited.${ctx.input.feedback ? `\n\nFeedback: ${ctx.input.feedback}` : ""}`, profile: "claude", mode: "batch" }),
      then: (out) => ({ exit: "finished", patch: out ?? { verdict: "reject", summary: "the researcher ended without a result" } }),
    }),
    done: { terminal: true },
  },
});

/* ------------------------------------------------------------ the flow */

const LaneResult = z.object({
  id: z.string(),
  title: z.string(),
  routineId: z.string(),
  verdict: z.enum(["approve", "reject", "failed"]),
  summary: z.string().min(1),
});

export const Input = z.object({
  question: z.string().min(1),
  market: z.string().min(1),
  mode: z.enum(["plan-first", "autonomous"]).default("plan-first"),
});
export const Data = z.object({
  slug: z.string().default(""),
  criteria: z.array(z.string()).default([]),
  scopeNote: z.string().default(""),
  feedback: z.string().default(""),
  lanes: z.array(LaneResult).default([]),
  report: z.string().default(""),
});
export type State = "intake" | "scope" | "scopeDecision" | "lanes" | "laneDecision" | "report" | "reportDecision" | "done" | "dropped";
type I = z.infer<typeof Input>;
type D = z.infer<typeof Data>;
export const b = blocks<State, I, D>();

export const ScopeOut = z.object({ verdict: z.enum(["clear", "unclear"]), criteria: z.array(z.string().min(1)), note: z.string() });
export const hasCriteria = z.object({ criteria: z.array(z.string()).min(1) });
export const hasLanes = z.object({ lanes: z.array(LaneResult).min(1) });
/** What a lane decision needs: something to decide about, and the criteria a retry runs on. */
const shortfall = hasLanes.extend(hasCriteria.shape).refine((d) => d.lanes.some((l) => l.verdict !== "approve"), { error: "no lane falls short", path: ["lanes"] });

export const states = {
  intake: b.state({
    title: "Intake",
    contract: {
      reads: ["input.question", "input.market"],
      writes: ["slug"],
      exits: { named: { to: "scope", label: "the folder is named", ensures: z.object({ slug: z.string().min(1) }) } },
    },
    async run(ctx) {
      const slug = `${ctx.input.question} ${ctx.input.market}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "research";
      await ctx.patch({ slug });
      return ctx.exit("named");
    },
  }),

  scope: b.agentStep({
    title: "Scope",
    role: "scoper",
    output: ScopeOut,
    contract: {
      reads: ["input.question", "input.market", "data.feedback"],
      writes: ["criteria", "scopeNote"],
      exits: {
        ready: { to: "lanes", label: "criteria to research", ensures: hasCriteria },
        unclear: { to: "scopeDecision", label: "the scoper could not settle the criteria", ensures: z.object({ scopeNote: z.string().min(1) }) },
      },
    },
    agent: (ctx) => ({ prompt: `Settle the criteria for: ${ctx.input.question} (${ctx.input.market}).${ctx.data.feedback ? `\n\nFeedback: ${ctx.data.feedback}` : ""}`, profile: "claude", mode: "batch" }),
    then: (out) => {
      if (!out) return { exit: "unclear", patch: { scopeNote: "The scoper ended without sending a result." } };
      if (out.verdict === "clear" && out.criteria.length) return { exit: "ready", patch: { criteria: out.criteria } };
      return { exit: "unclear", patch: { scopeNote: out.note || "The scoper found no criteria to research." } };
    },
  }),

  scopeDecision: b.decision({
    title: "Scope unclear",
    contract: { reads: ["data.scopeNote"], requires: z.object({ scopeNote: z.string().min(1) }) },
    reason: (ctx) => ctx.data.scopeNote,
    options: {
      retry: { to: "scope", consequence: "The scoper runs again, with your comment as feedback." },
      drop: { to: "dropped", consequence: "The research stops here." },
    },
    commentTo: "feedback",
  }),

  lanes: b.fanOut({
    title: "Research lanes",
    workflow: researchLane,
    result: LaneOut,
    contract: {
      reads: ["data.criteria", "data.feedback"],
      writes: ["lanes"],
      requires: hasCriteria,
      exits: {
        approved: { to: "report", label: "every lane approved", ensures: hasLanes },
        shortfall: { to: "laneDecision", label: "a lane was rejected or failed", ensures: shortfall },
      },
    },
    items: (ctx) => ctx.data.criteria.map((c, i) => ({ id: `lane-${String(i + 1)}`, title: c, input: { criterion: c, feedback: ctx.data.feedback } })),
    then: (results) => {
      const lanes = results.map((r) => ({
        id: r.id,
        title: r.title,
        routineId: r.routineId,
        verdict: r.result?.verdict ?? ("failed" as const),
        summary: r.result?.summary ?? `The lane ${r.status === "done" ? "finished" : "was " + r.status} without a result.`,
      }));
      return { exit: lanes.every((l) => l.verdict === "approve") ? "approved" : "shortfall", patch: { lanes } };
    },
  }),

  // The incident's gate, as a block: the reason and each option's consequence are required.
  laneDecision: b.decision({
    title: "Research lanes need a decision",
    contract: { reads: ["data.lanes"], requires: shortfall },
    reason: (ctx) =>
      ctx.data.lanes
        .filter((l) => l.verdict !== "approve")
        .map((l) => `- **${l.title}** (${l.verdict}): ${l.summary}`)
        .join("\n"),
    evidence: (ctx) => ctx.data.lanes.map((l) => `lane routine ${l.routineId}`),
    options: {
      retry: { to: "lanes", consequence: "The lanes run again, with your comment as feedback." },
      continue: { to: "report", consequence: "The report is written now; the rejected lanes are marked unverified in it." },
    },
    commentTo: "feedback",
  }),

  report: b.agentStep({
    title: "Report",
    role: "writer",
    output: z.object({ report: z.string().min(1) }),
    contract: {
      reads: ["input.question", "data.lanes"],
      writes: ["report"],
      requires: hasLanes,
      exits: {
        written: { to: "done", label: "the report is written", ensures: z.object({ report: z.string().min(1) }) },
        missing: { to: "reportDecision", label: "the writer sent nothing" },
      },
    },
    agent: (ctx) => ({ prompt: `Write the report for ${ctx.input.question} from these lanes:\n${ctx.data.lanes.map((l) => `- ${l.title}: ${l.verdict}`).join("\n")}`, profile: "claude", mode: "batch" }),
    then: (out) => (out ? { exit: "written", patch: { report: out.report } } : { exit: "missing" }),
  }),

  reportDecision: b.decision({
    title: "Report not written",
    contract: { requires: hasLanes },
    reason: () => "The writer ended without sending the report.",
    options: {
      retry: { to: "report", consequence: "A new writer session starts." },
      drop: { to: "dropped", consequence: "The research stops here, without a report." },
    },
  }),

  done: { terminal: true },
  dropped: { terminal: true },
};

export const contractResearch = defineWorkflow({
  name: "contract-research",
  title: "Research (contracted)",
  description: "A research flow written only with building blocks: every state declares what it reads, writes and how it can leave.",
  input: Input,
  data: Data,
  initial: "intake",
  states,
});
