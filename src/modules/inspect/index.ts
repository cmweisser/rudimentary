// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { blocks, defineModule, defineSignal, defineWorkflow, evidenceRefSchema, renderParts, z, type Duration, type ModelChoice } from "../../sdk/index.ts";

/**
 * Ask: a question about this installation, answered by an agent from the real
 * data, read-only, with links to its sources. The question comes from the
 * dashboard (a routine's page, a workflow's state card or data flow, or the
 * Ask page) with what the person was looking at; the agent reads the
 * instance through `rudimentary inspect` (`ctx.inspectCommand()`, which
 * carries a read-only token) and the code through the server's source
 * reader or `git show`, and sends back Markdown plus sources as
 * `EvidenceRef`s. A follow-up continues the same routine and resumes the
 * agent's conversation.
 *
 *   answer (agent) ─answered/failed─► idle ─asked─► answer
 *                                       └─closed─► done
 *
 * Enable it with `modules: [ask()]` (or `ask({ profile, pool })`) in the
 * config. See docs/design-ask.md.
 */

export const ASK_WORKFLOW = "ask";

/** What the person was looking at when they asked; all optional. */
export const AskContext = z.object({
  routineId: z.string().min(1).optional(),
  visit: z.number().int().positive().optional(),
  workflow: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  space: z.string().min(1).optional(),
});
export type AskContext = z.infer<typeof AskContext>;

export const AskInput = z.object({
  question: z.string().min(1).max(4000),
  context: AskContext.default({}),
});

/** One source of an answer: a labelled link, the same shape as a decision card's evidence. */
export const AskSource = z.object({
  label: z.string().min(1),
  ref: evidenceRefSchema,
  note: z.string().optional(),
});
export type AskSource = z.infer<typeof AskSource>;

/** What the agent sends back. */
export const AskAnswer = z.object({
  answer: z
    .string()
    .min(1)
    .meta({ examples: ["The routine is stuck because the **lanes** visit raised a decision with no failing lane; see visit #4."] }),
  sources: z.array(AskSource).default([]),
});
export type AskAnswer = z.infer<typeof AskAnswer>;

/** A question and what came of it. `ok` false: the agent sent no answer, and `answer` says why. */
export const AskTurn = z.object({
  question: z.string(),
  context: AskContext,
  /** When it was asked (null for the first question: the routine's start). */
  askedAt: z.number().nullable(),
  answeredAt: z.number(),
  answer: z.string(),
  sources: z.array(AskSource),
  session: z.string().nullable(),
  ok: z.boolean(),
});
export type AskTurn = z.infer<typeof AskTurn>;

const Pending = z.object({ question: z.string().min(1), context: AskContext, askedAt: z.number() });

export const AskData = z.object({
  turns: z.array(AskTurn).default([]),
  /** A follow-up waiting for its answer. */
  pending: Pending.nullable().default(null),
  /** The agent's last session: the next turn resumes its conversation. */
  session: z.string().nullable().default(null),
});

/** A follow-up: `rudimentary signal <id> ask --data '{"question":"…"}'`, or the dashboard's follow-up box. */
export const followUp = defineSignal({
  name: "ask",
  description: "A follow-up question to the same conversation",
  schema: z.object({ question: z.string().min(1).max(4000), context: AskContext.default({}) }),
});

type State = "answer" | "idle" | "done";
type I = z.infer<typeof AskInput>;
type D = z.infer<typeof AskData>;
const b = blocks<State, I, D>();

const answeredTurn = z.object({ turns: z.array(AskTurn).min(1), pending: z.null() });

export interface AskOptions {
  /** The agent harness profile (an ais profile). Default "claude". */
  profile?: string;
  model?: ModelChoice;
  /** Pools the agent's session takes a slot of, e.g. "agents". Default none. */
  pool?: string | string[];
  /** The runner; the config's default otherwise. */
  runner?: string;
  /** How long one answer may take. Default 20m. */
  timeout?: Duration;
  /** How long the conversation stays open for a follow-up. Default 7d. */
  idle?: Duration;
}

/** The context as sentences for the prompt. */
export function contextText(c: AskContext): string {
  const lines = [
    c.routineId && `- routine \`${c.routineId}\`${c.visit ? `, visit #${String(c.visit)}` : ""} (start with \`inspect routine ${c.routineId}\`)`,
    c.workflow && `- workflow \`${c.workflow}\`${c.state ? `, state \`${c.state}\`` : ""}${c.field ? `, data field \`${c.field}\`` : ""}`,
    !c.workflow && c.state && `- state \`${c.state}\``,
    !c.workflow && c.field && `- data field \`${c.field}\``,
    c.space && `- space \`${c.space}\``,
  ].filter((l): l is string => typeof l === "string" && l !== "");
  return lines.length ? `They asked from the dashboard while looking at:\n${lines.join("\n")}` : "They asked from the dashboard, not from any page in particular.";
}

const FIRST = `You answer a question about a rudimentary installation: a durable workflow engine whose routines (runs of workflows) move through states, run agent sessions and wait for people. Answer from the real data, read-only, and link your sources.

## The question

{{question}}

{{context}}

## Your tools

\`{{inspect}}\` followed by a subcommand reads the running instance. Start with summaries and open details (a visit, a transcript, a file) only where the question needs them:

- \`{{inspect}} routine ID\`: where a routine is and why, what it waits on, what needs a person, its visits one line each, sessions, documents
- \`{{inspect}} visit ID N\`: one visit in full: how it came and left (which exit), data changed, history and errors, waits, agent sessions, decisions put to a person, the journal, and the commits it ran
- \`{{inspect}} transcript SESSION\` (\`--tail N\`, \`--full\`) and \`{{inspect}} prompt SESSION\`: what an agent was told and said
- \`{{inspect}} doc ROUTINE NAME\`: a document stored on a routine
- \`{{inspect}} routines --workflow W --status failed --since 7d --text T\`: find routines
- \`{{inspect}} workflow NAME\` (\`--state S\`, \`--field F\`): states and their contracts (reads, writes, exits and what each guarantees)
- \`{{inspect}} attention\`, \`{{inspect}} events --topic T\`, \`{{inspect}} about\`
- \`{{inspect}} source PATH --repo R --at SHA\` (\`--lines A-B\`), \`{{inspect}} source --grep TEXT --repo R --at SHA\`: the code, at the commit that ran (\`inspect visit\` names it; \`inspect about\` names the repos and their checkouts, where \`git -C <checkout> show SHA:PATH\` works too)

\`{{inspect}} --help\` lists everything.

## Read-only

You must not change anything. Do not send signals, answer decisions, start, retry, move or cancel routines, publish events, or call the API other than through \`{{inspect}}\` (its token may only read; the server refuses anything else). Do not edit, commit or push in any repository; read code with \`{{inspect}} source\` or \`git show\`/\`git log\`/\`git grep\` only. Write files only in your working directory (where you are). If the question asks for a change, say what you would change and why, and leave it to the person.

## Your answer

Lead with the direct answer in one to three sentences, then the evidence. Name every source in the text by its label. Say what you checked and what you infer. If you could not find out, say so and what you looked at. Keep it under about 400 words; Markdown.

Write it as JSON to a new file, \`{{file}}\`, in your working directory:

\`\`\`json
{ "answer": "<Markdown>", "sources": [{ "label": "visit #4: lanes", "ref": { "routine": "<id>", "visit": 4 }, "note": "the decision with no failing lane" }] }
\`\`\`

A source's \`ref\` is exactly one of:
- \`{ "routine": "<id>" }\`, or one visit: \`{ "routine": "<id>", "visit": <n> }\`
- \`{ "session": "<id>" }\` (its transcript)
- \`{ "document": "<name>", "routine": "<id>" }\` (optionally \`"version": <n>\`)
- \`{ "workflow": "<name>" }\`, optionally with \`"state": "<state>"\` or \`"field": "<field>"\`
- \`{ "repo": "<repo, e.g. flows>", "sha": "<commit, 7 to 40 hex>", "path": "<file>", "line": <n> }\`
- \`{ "url": "<https://…>" }\`

Then send it with \`{{signal}} --data-file {{file}}\` (that command, not \`--data\`), once. If it is refused, fix what the error says and send it again. Do not notify anyone (no \`ais notify\`): the dashboard shows your answer.`;

const NEXT = `A follow-up question in the same conversation:

{{question}}

{{context}}

The same rules hold: read-only, sources as refs. Write the new answer to a new file, \`{{file}}\` (not an earlier one), and send it once with \`{{signal}} --data-file {{file}}\`. No \`ais notify\`.`;

/** The `ask` workflow. */
export function askWorkflow(o: AskOptions = {}) {
  const pools = o.pool === undefined ? [] : typeof o.pool === "string" ? [o.pool] : o.pool;
  return defineWorkflow({
    name: ASK_WORKFLOW,
    title: "Ask",
    description: "A question about this installation, answered by an agent from the real data, read-only, with links to its sources",
    input: AskInput,
    data: AskData,
    initial: "answer",
    titleOf: (input) => (input.question.length > 90 ? `${input.question.slice(0, 89)}…` : input.question),
    states: {
      answer: b.agentStep({
        title: "Answer",
        description: "An agent reads the instance with the inspect tools and answers, with sources",
        role: "inspector",
        agents: [{ role: "inspector", profile: o.profile ?? "claude", ...(o.model === undefined ? {} : { model: o.model }), templates: ["ask", "ask: follow-up"], does: "answers from the instance's own data, read-only" }],
        output: AskAnswer,
        ...(o.timeout === undefined ? {} : { timeout: o.timeout }),
        contract: {
          reads: ["input.question", "input.context", "data.pending", "data.session", "data.turns"],
          writes: ["turns", "pending", "session"],
          exits: {
            answered: { to: "idle", label: "the agent answered", ensures: answeredTurn },
            failed: { to: "idle", label: "no answer: the agent crashed, ran out of time or ended without one", ensures: answeredTurn },
          },
        },
        async agent(ctx) {
          const q = ctx.data.pending ?? { question: ctx.input.question, context: ctx.input.context };
          const inspect = ctx.inspectCommand();
          const signal = ctx.signalCommand("turn");
          // A follow-up continues the last conversation, if it is there and has ended.
          const last = ctx.data.session;
          const prev = last === null ? null : await ctx.sessions.get(last);
          const resume = prev?.status === "ended" ? prev.id : undefined;
          // A new file per turn: an earlier answer left in place is never sent again by mistake.
          const file = `answer-${String(ctx.data.turns.length + 1)}.json`;
          const vars = { question: { value: q.question, source: "the person's question" }, context: { value: contextText(q.context), source: "the page they asked from" }, inspect, signal, file };
          const prompt = renderParts(resume ? "ask: follow-up" : "ask", resume ? NEXT : FIRST, vars);
          const cwd = `${ctx.workDir}/ask`;
          // The agent's working directory: made here, since the agent starts in it.
          await ctx.step("workdir", async () => {
            await ctx.writeFile(`${cwd}/README.md`, "The ask agent's working directory: its answer-N.json files and scratch files.\n");
          });
          return {
            profile: o.profile ?? "claude",
            mode: "batch",
            prompt,
            cwd,
            worktree: false,
            tags: { role: "inspector" },
            ...(resume ? { resume } : {}),
            ...(o.model === undefined ? {} : { model: o.model }),
            ...(o.runner === undefined || resume ? {} : { runner: o.runner }),
            ...(pools.length ? { uses: pools } : {}),
          };
        },
        async then(out, ctx, turn) {
          const q = ctx.data.pending ?? { question: ctx.input.question, context: ctx.input.context, askedAt: null };
          const why = turn.timedOut ? "it ran out of time" : turn.exitCode !== null && turn.exitCode !== 0 ? `its session ended with exit code ${String(turn.exitCode)}` : "it ended without sending one";
          const t: AskTurn = {
            question: q.question,
            context: q.context,
            askedAt: q.askedAt,
            answeredAt: await ctx.now(),
            answer: out?.answer ?? `_The agent sent no answer: ${why}. Its transcript may say why; ask again to retry._`,
            sources: out?.sources ?? [{ label: "the agent's session", ref: { session: turn.session } }],
            session: turn.session,
            ok: out !== null,
          };
          return { exit: out ? "answered" : "failed", patch: { turns: [...ctx.data.turns, t], pending: null, session: turn.session } };
        },
      }),
      idle: b.state({
        title: "Open for a follow-up",
        description: "Waits for a follow-up question; closes after a quiet while",
        contract: {
          writes: ["pending"],
          exits: {
            asked: { to: "answer", label: "a follow-up question", ensures: z.object({ pending: Pending }) },
            closed: { to: "done", label: "no follow-up for a while" },
          },
        },
        async run(ctx) {
          const r = await ctx.wait.signal(followUp, { timeout: o.idle ?? "7d" });
          if (r.timedOut) return ctx.exit("closed");
          await ctx.patch({ pending: { question: r.value.question, context: r.value.context, askedAt: await ctx.now() } });
          return ctx.exit("asked");
        },
      }),
      done: { terminal: true, title: "Closed" },
    },
  });
}

/** The module: the `ask` workflow, with the agent's profile, model and pools. */
export function ask(o: AskOptions = {}) {
  return defineModule({ name: "inspect", workflows: [askWorkflow(o)] });
}

export default ask();
