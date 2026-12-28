// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { agentTurn, agentTurns, critiqueLoop, defineWorkflow, loopRecord, renderPrompt, z, type LoopRecord, type StateContext } from "../src/sdk/index.ts";

/**
 * Code, critique, escalate, learn.
 *
 *   cheap  (pi/terra codes ⇄ claude/sonnet checks, ≤3 rounds)
 *     ├─ approve ─────────────────────────────────────────► pr ─ merged ─► learn ─► done
 *     ├─ reject ─► strong (claude/opus codes in the same worktree ⇄ pi/sol checks, ≤2)
 *     │              ├─ approve ─► pr
 *     │              └─ reject / stalled ─► ask
 *     └─ stalled ─► ask (Needs you: the critiques; open the PR anyway, another strong round, or drop)
 *
 * The checker never sees the coder's transcript, only the work and its own
 * critiques. Each loop's critiques, summaries and record are artifacts; the
 * strong loop starts from what the cheap one left, and learn reads both.
 */

const Input = z.object({ repo: z.string(), task: z.string() });
const Data = z.object({ pr: z.string().default("") });
type Input = z.infer<typeof Input>;
type Data = z.infer<typeof Data>;
type Ctx = StateContext<string, Input, Data>;

const CODE = `You are implementing a change in this repository.

Task: {{task}}

Work in small commits. Run the tests. A reviewer with a different model will check your work and may send it back; their critique is the only thing that decides whether this ships, so meet the bar rather than arguing it.`;

const CHECK = `You review a change another agent made in this repository, for this task:

{{task}}

The author's summary: {{summary}}

Look at the work itself (\`git log\`, \`git diff\` against the main branch, the tests), not at what the summary claims. You are accountable for what you let through: approve only what you would merge yourself. Ask for changes that matter (correctness, tests, clarity), not for taste.`;

const RECHECK = `The author revised the work. Their summary: {{summary}}

Check whether each point of your last critique is addressed, and whether the revision broke anything else.`;

const STRONG = `A first attempt at this task did not satisfy its reviewer. You take over, in the same worktree.

Task: {{task}}

The reviewer's last critique:

{{critique}}

Decide for yourself what of the existing work to keep. Fix what the critique asks for, and anything else that stands between this and a merge.`;

const LEARN = `Look back at the work on this task, now merged: {{task}}

{{material}}

What went wrong or took longer than it should, and why? Answer with what would have prevented it: a tool, a check in CI, a convention, a line in the agent instructions, a better task description. Turn review feedback that will come up again into checks that run automatically. Be concrete; skip what went fine.

Write your answer (Markdown) to \`{{file}}\`, then run \`{{signal}} --data '{"done": true}'\`.`;

/** The records the loops left, in order (journaled reads: one after the other, never in Promise.all). */
async function records(ctx: Ctx): Promise<LoopRecord[]> {
  const out: LoopRecord[] = [];
  for (const name of ["cheap", "strong"]) {
    const r = await loopRecord(ctx, name);
    if (r) out.push(r);
  }
  return out;
}

/** The last critique a loop left, as text. */
async function lastCritique(ctx: Ctx, r: LoopRecord | null): Promise<string> {
  const ref = r?.rounds.findLast((x) => x.checker)?.checker?.critique;
  return ref ? ((await ctx.artifacts.get(ref.name, ref.version))?.body ?? "") : "";
}

export const codeCritique = defineWorkflow({
  name: "code-critique",
  title: "Code, critique, learn",
  input: Input,
  data: Data,
  initial: "cheap",
  titleOf: (i) => i.task.slice(0, 80),
  states: {
    cheap: critiqueLoop<Input, Data>({
      name: "cheap",
      title: "Cheap loop",
      maxRounds: 3,
      maker: (ctx) => ({
        profile: "pi",
        model: "gpt-6.1-terra", // strict: if it is not there, the routine fails and says so
        cwd: ctx.input.repo,
        worktree: true,
        prompt: (t) => renderPrompt(CODE, { task: t.ctx.input.task }),
      }),
      checker: {
        profile: "claude",
        model: { id: "sonnet", fallback: ["default"] },
        prompt: (t) => renderPrompt(CHECK, { task: t.ctx.input.task, summary: t.summary ?? "" }),
        next: (t) => renderPrompt(RECHECK, { summary: t.summary ?? "" }),
      },
      on: { approve: "pr", reject: "strong", stalled: "ask" },
    }),

    strong: critiqueLoop<Input, Data>({
      name: "strong",
      title: "Strong loop",
      maxRounds: 2,
      // A different harness cannot continue pi's conversation: a new Claude session in the same worktree, told what happened.
      maker: async (ctx) => {
        const cheap = await loopRecord(ctx, "cheap");
        const critique = await lastCritique(ctx, cheap);
        return {
          profile: "claude",
          model: { id: "opus", fallback: ["default"] },
          ...(cheap?.makerCwd ? { cwd: cheap.makerCwd, worktree: false } : { cwd: ctx.input.repo, worktree: true }),
          prompt: (t) => renderPrompt(STRONG, { task: t.ctx.input.task, critique }),
        };
      },
      checker: {
        profile: "pi",
        model: "gpt-6.2-sol",
        prompt: (t) => renderPrompt(CHECK, { task: t.ctx.input.task, summary: t.summary ?? "" }),
        next: (t) => renderPrompt(RECHECK, { summary: t.summary ?? "" }),
      },
      on: { approve: "pr", reject: "ask", stalled: "ask" },
    }),

    ask: {
      title: "Needs you",
      next: ["pr", "strong", "dropped"],
      async run(ctx) {
        let body = "";
        for (const r of await records(ctx)) body += `## ${r.name}: ${r.outcome}${r.stalled ? ` (${r.stalled})` : ""}\n\n${await lastCritique(ctx, r)}\n\n`;
        const a = await ctx.wait.approval({ title: "The reviewers are not satisfied", body, options: ["open the PR anyway", "another strong round", "drop"] });
        if (a.decision === "drop") return "dropped";
        return a.decision === "another strong round" ? "strong" : "pr";
      },
    },

    pr: {
      title: "Pull request",
      next: ["learn", "dropped"],
      async run(ctx) {
        const r = (await loopRecord(ctx, "strong")) ?? (await loopRecord(ctx, "cheap"));
        if (r?.maker) {
          const turn = await agentTurn(ctx, {
            profile: "", // a resume runs in the session's own profile
            mode: "batch",
            description: "open the PR",
            resume: r.maker,
            prompt: `Push your branch and open a pull request with \`gh pr create\`. Then run: ${ctx.signalCommand("pr")} --data '{"url": "<the PR URL>"}'`,
            signal: "pr",
            schema: z.object({ url: z.string() }),
          });
          if (turn.value) await ctx.patch({ pr: turn.value.url });
        }
        // In a real workflow: wait for the github.pr "merged" event (rudimentary/modules/github).
        const a = await ctx.wait.approval({ title: "Merged?", body: ctx.data.pr || "no PR URL reported", options: ["merged", "abandoned"] });
        return a.decision === "merged" ? "learn" : "dropped";
      },
    },

    learn: {
      title: "Learn",
      next: ["done"],
      async run(ctx) {
        const loops = await records(ctx);
        // What the loops said to each other: every summary and critique, in order.
        let material = "";
        for (const a of await ctx.artifacts.list()) {
          if (!a.name.endsWith("/critique") && !a.name.endsWith("/summary")) continue;
          material += `### ${a.name} v${String(a.version)} (round ${JSON.stringify(a.meta["round"])})\n\n${(await ctx.artifacts.get(a.name, a.version))?.body ?? ""}\n\n`;
        }
        const maker = loops.at(-1)?.maker;
        const file = (v: string) => `${ctx.workDir}/learn-${v}.md`;
        const ask = (v: string) => renderPrompt(LEARN, { task: ctx.input.task, material, file: file(v), signal: ctx.signalCommand(`learn-${v}`) });
        // Variety: the coder's own conversation, forked (so the original stays as it was), and two outside views from other models.
        const variants = [
          ...(maker ? [{ v: "coder", start: { profile: "", fork: maker, model: { id: "opus", fallback: ["default"] } } }] : []),
          { v: "claude", start: { profile: "claude", model: { id: "fable", fallback: ["opus", "default"] }, cwd: ctx.input.repo, worktree: false } },
          { v: "pi", start: { profile: "pi", model: "gpt-6.2-sol", cwd: ctx.input.repo, worktree: false } },
        ];
        await agentTurns(
          ctx,
          variants.map(({ v, start }) => ({
            ...start,
            mode: "batch" as const,
            description: `learn ${v}`,
            prompt: ask(v),
            tags: { role: "learn", variant: v },
            signal: `learn-${v}`,
            schema: z.object({ done: z.boolean() }),
          })),
        );
        for (const { v } of variants) {
          if (await ctx.step(`learn ${v} written`, () => ctx.readFile(file(v)).then(() => true, () => false))) await ctx.artifacts.putFile(`learn/${v}`, file(v), { variant: v });
        }
        return "done";
      },
    },

    done: { terminal: true },
    dropped: { terminal: true },
  },
});
