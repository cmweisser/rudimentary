// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { defineModule, defineSignal, defineWorkflow, renderReview, threadRepliesSchema, z } from "../src/sdk/index.ts";
import { codeCritique } from "./critique.ts";
import { planIssue } from "./plan-issue.ts";
import { prGate } from "./pr-gate.ts";
import { refineTicket } from "./refine-ticket.ts";
import { reviewPanel } from "./review-panel.ts";

/**
 * A workflow with no agents, to see the engine and dashboard work:
 * ask (a form) → draft (holds a "demo" pool slot) → review (comments on
 * lines; approve or send back) → done.
 */
export const demo = defineWorkflow({
  name: "demo",
  title: "Demo: questions, draft, review",
  description: "Asks two questions, drafts a note (one at a time: pool \"demo\"), then asks for a line-by-line review.",
  input: z.object({ topic: z.string().min(1).describe("What the note is about"), delaySeconds: z.number().int().min(0).default(3) }),
  data: z.object({
    audience: z.string().default(""),
    points: z.array(z.string()).default([]),
    rounds: z.number().default(0),
    review: z.string().default(""),
  }),
  initial: "ask",
  titleOf: (i) => `Demo: ${i.topic}`,
  states: {
    ask: {
      title: "Questions",
      next: ["draft"],
      async run(ctx) {
        const a = await ctx.wait.input({
          title: `Two questions about the note on ${ctx.input.topic}`,
          body: "The draft will use your answers.",
          schema: z.object({
            audience: z.enum(["engineers", "managers", "everyone"]).describe("Who reads it?"),
            points: z.array(z.string()).min(1).describe("Points it must make (one per line)"),
          }),
        });
        await ctx.patch(a);
        return "draft";
      },
    },
    draft: {
      title: "Drafting",
      next: ["review"],
      uses: ["demo"],
      async run(ctx) {
        await ctx.log(`drafting round ${String(ctx.data.rounds + 1)}`);
        await ctx.wait.sleep(ctx.input.delaySeconds * 1000);
        await ctx.patch({ rounds: ctx.data.rounds + 1 });
        return "review";
      },
    },
    review: {
      title: "Waiting for review",
      next: ["done", "draft"],
      async run(ctx) {
        const body = [
          `# ${ctx.input.topic}`,
          "",
          `For ${ctx.data.audience}. Draft ${String(ctx.data.rounds)}.`,
          "",
          "## Points",
          "",
          ...ctx.data.points.map((p, i) => `${String(i + 1)}. ${p}`),
          "",
          "## Open questions",
          "",
          "- none yet",
        ].join("\n");
        const review = await ctx.wait.review({ title: `Review the note on ${ctx.input.topic}`, document: "note", body, options: ["approve", "rework"] });
        // What an agent would be handed for the next round:
        await ctx.patch({ review: renderReview(review) });
        return review.decision === "approve" ? ctx.go("done", "approved") : ctx.go("draft", "sent back");
      },
    },
    done: { terminal: true, title: "Done" },
  },
});

const planSignal = defineSignal({
  name: "plan",
  schema: z.object({ plan: z.string().min(1), replies: threadRepliesSchema.default([]) }),
});

/**
 * Plan, review, implement with agents in tmux (through ais).
 * The planner writes its plan to a file and exits; the plan shows up on the
 * dashboard for review; on approval an interactive session implements it and
 * signals when done.
 */
export const planImplement = defineWorkflow({
  name: "plan-implement",
  title: "Plan → review → implement",
  input: z.object({
    repo: z.string().describe("Local path of the repository"),
    task: z.string().describe("What to do, or an issue URL"),
    profile: z.string().default("claude"),
  }),
  data: z.object({
    plan: z.string().optional(),
    /** The last review, as Markdown for the agent. */
    review: z.string().default(""),
    replies: threadRepliesSchema.default([]),
  }),
  initial: "plan",
  titleOf: (i) => i.task.slice(0, 80),
  retry: { max: 2, backoff: "30s" },
  states: {
    plan: {
      title: "Planning",
      next: ["review"],
      uses: ["agents"],
      async run(ctx) {
        const dir = `${ctx.input.repo}/.rudimentary/${ctx.routine.id}`;
        const reviewFile = `${dir}/review.md`;
        if (ctx.data.review) await ctx.step("write review", () => ctx.writeFile(reviewFile, ctx.data.review));
        const rework = ctx.data.review
          ? `\n\nYour previous plan was reviewed; the comments are in ${reviewFile}. Revise the plan and answer every comment.`
          : "";
        const session = await ctx.agent.start({
          profile: ctx.input.profile,
          mode: "batch",
          cwd: ctx.input.repo,
          worktree: false,
          description: `plan: ${ctx.input.task.slice(0, 60)}`,
          prompt:
            `Write an implementation plan for this task. Do not change any code.\n\nTask: ${ctx.input.task}${rework}\n\n` +
            `When the plan is ready, write {"plan": "<the plan as Markdown>", "replies": [{"thread": "<id>", "status": "addressed|declined|question", "note": "…"}]} ` +
            `to ${dir}/plan.json and run: ${ctx.signalCommand(planSignal)} --data-file ${dir}/plan.json`,
        });
        // Register the signal wait before waiting for the session: a wait only sees signals sent after it exists.
        const sent = ctx.wait.signal(planSignal);
        const ended = ctx.wait.session(session);
        const first = await Promise.race([sent, ended.then(() => null)]);
        if (first === null || first.timedOut) throw new Error("the planner ended without sending its plan");
        const plan = first.value;
        await ctx.patch({ plan: plan.plan, replies: plan.replies });
        return "review";
      },
    },
    review: {
      title: "Plan review",
      next: ["implement", "plan"],
      async run(ctx) {
        const review = await ctx.wait.review({
          title: `Plan: ${ctx.input.task.slice(0, 80)}`,
          document: "plan",
          body: ctx.data.plan ?? "_no plan_",
          options: ["approve", "approve with comments", "rework"],
          replies: ctx.data.replies,
        });
        await ctx.patch({ review: renderReview(review) });
        return review.decision === "rework" ? ctx.go("plan", "rework") : ctx.go("implement", review.decision);
      },
    },
    implement: {
      title: "Implementing (interactive)",
      next: ["done"],
      uses: ["agents"],
      guard: (ctx) => (ctx.data.plan ? true : "there is no approved plan"),
      async run(ctx) {
        const session = await ctx.agent.start({
          profile: ctx.input.profile,
          mode: "interactive",
          cwd: ctx.input.repo,
          worktree: true,
          description: `implement: ${ctx.input.task.slice(0, 60)}`,
          prompt: `Implement this approved plan.\n\n${ctx.data.plan ?? ""}\n\n${ctx.data.review}\n\nWhen the work is committed, run: ${ctx.signalCommand("implemented")}`,
        });
        // Done when the agent signals, or when the session ends, whichever comes first.
        const done = await Promise.race([
          ctx.wait.signal("implemented").then(() => "signalled"),
          ctx.wait.session(session).then(() => "session ended"),
        ]);
        return ctx.go("done", done);
      },
    },
    done: { terminal: true, title: "Done" },
  },
});

export default defineModule({ name: "examples", workflows: [demo, planImplement, codeCritique, planIssue, prGate, refineTicket, reviewPanel] });
