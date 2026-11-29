import { defineModule, defineWorkflow, z } from "../src/sdk/index.ts";

/**
 * A workflow with no agents, to see the engine and dashboard work:
 * draft → review (human approves or sends back) → done.
 */
export const demo = defineWorkflow({
  name: "demo",
  title: "Demo: draft and review",
  description: "Waits a little, then asks a human to approve a generated note.",
  input: z.object({ topic: z.string().min(1).describe("What the note is about"), delaySeconds: z.number().int().min(0).default(3) }),
  data: z.object({ rounds: z.number().default(0), comments: z.array(z.string()).default([]) }),
  initial: "draft",
  titleOf: (i) => `Demo: ${i.topic}`,
  states: {
    draft: {
      title: "Drafting",
      next: ["review"],
      async run(ctx) {
        await ctx.log(`drafting round ${ctx.data.rounds + 1}`);
        await ctx.wait.sleep(ctx.input.delaySeconds * 1000);
        await ctx.patch({ rounds: ctx.data.rounds + 1 });
        return "review";
      },
    },
    review: {
      title: "Waiting for review",
      next: ["done", "draft"],
      async run(ctx) {
        const notes = ctx.data.comments.map((c) => `- ${c}`).join("\n") || "_none yet_";
        const answer = await ctx.wait.approval({
          title: `Review the note on ${ctx.input.topic} (round ${ctx.data.rounds})`,
          body: `## ${ctx.input.topic}\n\nA generated note, round **${ctx.data.rounds}**.\n\n### Earlier comments\n\n${notes}`,
          options: ["approve", "rework"],
        });
        if (answer.comment) await ctx.patch({ comments: [...ctx.data.comments, answer.comment] });
        return answer.decision === "approve" ? ctx.go("done", "approved") : ctx.go("draft", "sent back");
      },
    },
    done: { terminal: true, title: "Done" },
  },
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
    key: z.string().optional(),
  }),
  data: z.object({
    planFile: z.string().optional(),
    plan: z.string().optional(),
    feedback: z.array(z.string()).default([]),
  }),
  initial: "plan",
  titleOf: (i) => i.task.slice(0, 80),
  retry: { max: 2, backoff: "30s" },
  states: {
    plan: {
      title: "Planning",
      next: ["review"],
      async run(ctx) {
        const planFile = `${ctx.input.repo}/.rudimentary/plan-${ctx.routine.id}-${ctx.routine.visit}.md`;
        const feedback = ctx.data.feedback.length ? `\n\nReviewer feedback on the previous plan:\n${ctx.data.feedback.map((f) => `- ${f}`).join("\n")}` : "";
        const result = await ctx.agent.run({
          profile: ctx.input.profile,
          mode: "batch",
          cwd: ctx.input.repo,
          worktree: false,
          description: `plan: ${ctx.input.task.slice(0, 60)}`,
          prompt: `Write an implementation plan for this task. Do not change any code.\n\nTask: ${ctx.input.task}${feedback}\n\nWrite the plan as Markdown to ${planFile}.`,
        });
        const exists = await ctx.step("plan exists", () => ctx.readFile(planFile).then(() => true, () => false));
        if (!exists) throw new Error(`planner ended (exit ${result.exitCode}) without writing ${planFile}`);
        const plan = await ctx.step("read plan", () => ctx.readFile(planFile));
        await ctx.patch({ planFile, plan });
        return "review";
      },
    },
    review: {
      title: "Plan review",
      next: ["implement", "plan"],
      async run(ctx) {
        const answer = await ctx.wait.approval({
          title: `Plan: ${ctx.input.task.slice(0, 80)}`,
          body: ctx.data.plan ?? "_no plan_",
          options: ["approve", "approve with comments", "rework"],
        });
        if (answer.comment) await ctx.patch({ feedback: [...ctx.data.feedback, answer.comment] });
        return answer.decision === "rework" ? ctx.go("plan", answer.comment) : ctx.go("implement", answer.decision);
      },
    },
    implement: {
      title: "Implementing (interactive)",
      next: ["done"],
      guard: (ctx) => (ctx.data.plan ? true : "there is no approved plan"),
      async run(ctx) {
        const notes = ctx.data.feedback.length ? `\n\nReviewer comments:\n${ctx.data.feedback.map((f) => `- ${f}`).join("\n")}` : "";
        const session = await ctx.agent.start({
          profile: ctx.input.profile,
          mode: "interactive",
          cwd: ctx.input.repo,
          worktree: true,
          description: `implement: ${ctx.input.task.slice(0, 60)}`,
          prompt: `Implement this approved plan.${notes}\n\n${ctx.data.plan ?? ""}\n\nWhen the work is committed, run: ${ctx.signalCommand("implemented")}`,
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

export default defineModule({ name: "examples", workflows: [demo, planImplement] });
