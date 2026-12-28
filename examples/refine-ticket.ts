// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { agentQuestion, blocks, defineWorkflow, questionFields, renderPrompt, RetryableError, z } from "../src/sdk/index.ts";

/**
 * Refine a ticket before anyone plans it: an agent checks the issue against a readiness rubric; what it cannot
 * settle becomes a form for you (and a block in the issue, so the discussion stays on GitHub); your answers go
 * into the next assessment. At most `MAX_ROUNDS` rounds of questions, then it goes ahead, flagged.
 *
 *   assess (agent) ─clear─────────────► schedule ─► done
 *     │ unclear (questions, rounds left)  ▲
 *     ▼                                   │ roundsUsedUp (flagged)
 *   questions (you: a form) ─answered─► assess
 *
 *   on: the issue is closed ─► cancelled, whatever the state
 *
 * Shows: a typed agent result (`agentStep`), questions from an agent turned into a form (`agentQuestion`,
 * `questionFields`), a bounded loop between states, a workflow-wide event handler, and `gh` behind `ctx.exec`
 * so the suite (test/example-refine.test.ts) runs it against `githubWorld`.
 */

export const MAX_ROUNDS = 2;

export const Input = z.object({
  url: z.string().regex(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/).meta({ examples: ["https://github.com/acme/shop/issues/12"] }),
  title: z.string().default(""),
  /** Where the code lives, for the assessor to look at. */
  repo: z.string().default("."),
});

export const Assessment = z.object({
  verdict: z.enum(["clear", "unclear"]),
  summary: z.string().min(1),
  criteria: z.array(z.object({ id: z.string(), met: z.boolean(), evidence: z.string() })).default([]),
  questions: z.array(agentQuestion).default([]),
});
export type Assessment = z.infer<typeof Assessment>;

const Answer = z.object({ question: z.string(), answer: z.string() });

export const Data = z.object({
  round: z.number().int().default(0),
  assessment: Assessment.nullable().default(null),
  answers: z.array(Answer).default([]),
  /** Scheduled with questions still open: the rounds ran out. */
  flagged: z.boolean().default(false),
});

type State = "assess" | "questions" | "schedule" | "done";
type I = z.infer<typeof Input>;
type D = z.infer<typeof Data>;
const b = blocks<State, I, D>();

const hasAssessment = z.object({ assessment: Assessment });
const hasQuestions = z.object({ assessment: Assessment.extend({ questions: z.array(agentQuestion).min(1) }) });

const RUBRIC = `- goal: says what changes for whom, and why
- scope: says what is out of scope
- done: has acceptance criteria someone can check
- risks: names what could break`;

const ASSESS = `Assess whether this ticket is ready to be planned: {{url}} ({{title}}).

Read it with \`gh issue view {{url}} --comments\`, and the code in this directory where it helps.
Check it against the rubric, one criterion each:

{{rubric}}

Answers you already have, from earlier rounds:
{{answers}}

Verdict "clear" when a planner could start; else "unclear", with the questions only a person can answer
(each with an id in lower_snake_case, why it matters, and the options you see).`;

const BLOCK_START = "<!-- refinement -->";
const BLOCK_END = "<!-- /refinement -->";

/** The issue body with the refinement block replaced, or appended. Pure, for tests. */
export function withBlock(body: string, block: string): string {
  const fresh = `${BLOCK_START}\n${block.trim()}\n${BLOCK_END}`;
  const start = body.indexOf(BLOCK_START);
  const end = body.indexOf(BLOCK_END);
  if (start >= 0 && end > start) return body.slice(0, start) + fresh + body.slice(end + BLOCK_END.length);
  return `${body.trimEnd()}\n\n${fresh}\n`;
}

type Exec = (cmd: string, args: string[], o?: { input?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;

async function gh(exec: Exec, args: string[], input?: string): Promise<string> {
  const r = await exec("gh", args, input === undefined ? {} : { input });
  if (r.code !== 0) throw new RetryableError(`gh ${args.slice(0, 2).join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

export const states = {
  assess: b.agentStep({
    title: "Assessing",
    role: "assessor",
    output: Assessment,
    retry: { max: 1, backoff: "5m" },
    contract: {
      reads: ["input.url", "input.title", "input.repo", "data.round", "data.answers"],
      writes: ["assessment", "round", "flagged"],
      exits: {
        clear: { to: "schedule", label: "ready to plan", ensures: hasAssessment },
        unclear: { to: "questions", label: "questions for you, rounds left", ensures: hasQuestions },
        roundsUsedUp: { to: "schedule", label: `still unclear after ${String(MAX_ROUNDS)} rounds: goes ahead, flagged`, ensures: hasAssessment.extend({ flagged: z.literal(true) }) },
      },
    },
    agent: (ctx) => ({
      profile: "claude",
      mode: "batch",
      cwd: ctx.input.repo,
      prompt: renderPrompt(ASSESS, {
        url: ctx.input.url,
        title: ctx.input.title,
        rubric: RUBRIC,
        answers: ctx.data.answers.map((a) => `- ${a.question}: ${a.answer}`).join("\n") || "(none yet)",
      }),
    }),
    then: (a, ctx) => {
      // No result: the agent died or forgot to send it. Running the state again may work.
      if (!a) throw new RetryableError("the assessor ended without its assessment");
      const round = ctx.data.round + 1;
      if (a.verdict === "clear") return { exit: "clear", patch: { assessment: a, round } };
      if (round <= MAX_ROUNDS && a.questions.length > 0) return { exit: "unclear", patch: { assessment: a, round }, reason: `${String(a.questions.length)} question(s)` };
      return { exit: "roundsUsedUp", patch: { assessment: a, round, flagged: true } };
    },
  }),

  questions: b.state({
    title: "Waiting for your answers",
    contract: {
      reads: ["input.url", "input.title", "data.assessment", "data.round", "data.answers"],
      writes: ["answers"],
      requires: hasQuestions,
      exits: { answered: { to: "assess", label: "you answered: assess again" } },
    },
    async run(ctx) {
      const a = Assessment.parse(ctx.data.assessment);
      const block = [`## Refinement, round ${String(ctx.data.round)} of ${String(MAX_ROUNDS)}`, "", a.summary, "", ...a.questions.map((q) => `- **${q.question}** ${q.why}`)].join("\n");
      // The questions go into the issue too, so whoever reads it on GitHub sees what is open.
      await ctx.step("questions on the issue", async () => {
        const { body } = z.object({ body: z.string() }).parse(JSON.parse(await gh(ctx.exec, ["issue", "view", ctx.input.url, "--json", "body"])));
        await gh(ctx.exec, ["issue", "edit", ctx.input.url, "--body-file", "-"], withBlock(body, block));
        return null;
      });
      const values: Record<string, string> = await ctx.wait.input({
        title: `Questions on ${ctx.input.title || ctx.input.url}`,
        body: `[${ctx.input.url}](${ctx.input.url}) · round ${String(ctx.data.round)} of ${String(MAX_ROUNDS)}\n\n${a.summary}`,
        schema: z.object({ ...questionFields(a.questions), notes: z.string().default("").describe("Anything else the planner should know") }),
      });
      await ctx.patch({
        answers: [
          ...ctx.data.answers,
          ...a.questions.map((q) => ({ question: q.question, answer: values[q.id] ?? "" })),
          ...(values["notes"] ? [{ question: "Notes", answer: values["notes"] }] : []),
        ],
      });
      return ctx.exit("answered");
    },
  }),

  schedule: b.state({
    title: "Scheduling",
    contract: {
      reads: ["input.url", "data.assessment", "data.flagged"],
      requires: hasAssessment,
      exits: { scheduled: { to: "done", label: "the assessment is on the issue" } },
    },
    async run(ctx) {
      const a = Assessment.parse(ctx.data.assessment);
      const note = ctx.data.flagged ? " (the rounds ran out; questions are still open)" : "";
      await ctx.step("comment", () => gh(ctx.exec, ["issue", "comment", ctx.input.url, "--body-file", "-"], `Ready to plan${note}.\n\n${a.summary}`));
      return ctx.exit("scheduled");
    },
  }),

  done: { terminal: true, title: "Ready to plan" },
};

export const refineTicket = defineWorkflow({
  name: "refine-ticket",
  title: "Refine a ticket",
  description: "Checks an issue against a readiness rubric, asks you what is missing, and says when it is ready to plan.",
  input: Input,
  data: Data,
  initial: "assess",
  titleOf: (i) => `refine: ${i.title || i.url}`,
  // Whatever the routine is doing, a closed issue ends it (the github-issues job publishes these).
  on: [{ event: "github.issue", where: (c) => ({ url: c.input.url, change: "closed" }), cancel: true, reason: "issue closed" }],
  states,
});
