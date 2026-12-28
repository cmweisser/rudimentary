// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { blocks, defineModule, defineWorkflow, parseDuration, renderParts, z, type Duration, type Evidence, type ModelChoice } from "../../sdk/index.ts";

/**
 * Change: a change to this installation's flows, asked for from the
 * dashboard (usually from an Ask answer: "propose a change"), made by an
 * agent in its own worktree of the installation's checkout, checked by the
 * platform, reviewed by the person as the contracts before and after plus the
 * code diff, and opened as a pull request. Nothing is merged or restarted:
 * that stays the person's (see docs/design-ask.md, "Flow-change proposals").
 *
 *   draft (agent, worktree) ─drafted/failed─► check ─checked─► review
 *     ▲                                        └─empty─► empty ──┤ (no commits:
 *     └──────────────────────── revise ◄─────────────────────────┤  revise/discard)
 *                                       approve ─► pr ─opened─► done
 *                                       discard ─► discarded
 *
 * The checks run in the worktree: the installation's own (`npm run check` by
 * default) and `rudimentary replay-check` with the changed config, which
 * replays the parked routines of a read-only copy of the live database and
 * says whether each would still wait on the same thing.
 *
 * Enable it with `modules: [change({ checkout, repo })]` in the config.
 */

export const CHANGE_WORKFLOW = "change";

/** Where the change was asked from; the same fields as an ask's context. */
export const ChangeContext = z.object({
  routineId: z.string().min(1).optional(),
  visit: z.number().int().positive().optional(),
  workflow: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
});
export type ChangeContext = z.infer<typeof ChangeContext>;

export const ChangeInput = z.object({
  /** What should change, in the person's words. */
  request: z.string().min(1).max(8000),
  context: ChangeContext.default({}),
  /** The ask or chat routine whose conversation led here: the agent reads it first. */
  ask: z.string().min(1).optional(),
});

/** A state the agent says it changed (or added, or removed). */
export const ChangedState = z.object({ workflow: z.string().min(1), state: z.string().min(1) });

/** What the agent sends back after each round. */
export const ChangeDraft = z.object({
  summary: z
    .string()
    .min(1)
    .max(200)
    .meta({ examples: ["Allow up to 15 ranked items per research lane"] }),
  /** Markdown: what changed and why, what it means for running routines, what was checked. */
  description: z.string().min(1),
  states: z.array(ChangedState).default([]),
});
export type ChangeDraft = z.infer<typeof ChangeDraft>;

export const CheckResult = z.object({
  name: z.string(),
  ok: z.boolean(),
  /** The end of its output. */
  output: z.string(),
});
export type CheckResult = z.infer<typeof CheckResult>;

export const ChangeData = z.object({
  draft: ChangeDraft.nullable().default(null),
  /** The agent's last session: a revision resumes it. */
  session: z.string().nullable().default(null),
  /** The worktree the agent works in, its branch, the commit it started from and its last commit. */
  worktree: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  base: z.string().nullable().default(null),
  head: z.string().nullable().default(null),
  checks: z.array(CheckResult).default([]),
  rounds: z.number().int().default(0),
  /** The person's comment on the last review: what a revision has to address. */
  feedback: z.string().default(""),
  pr: z.string().nullable().default(null),
  /** The checkout's name for the server's source reader, for the dashboard's code diff. */
  source: z.string().nullable().default(null),
});
type D = z.infer<typeof ChangeData>;

/** What a change needs to be reviewed and pushed: a worktree, a branch, and commits on top of where it started. */
const Reviewable = z
  .object({
    worktree: z.string().meta({ examples: ["/home/me/wt/change-x/flows"] }),
    branch: z
      .string()
      .refine((b) => b !== "HEAD", "a branch, not a detached HEAD")
      .meta({ examples: ["change-x"] }),
    base: z.string().meta({ examples: ["a1b2c3d"] }),
    head: z.string().meta({ examples: ["e4f5a6b"] }),
  })
  .refine((d) => d.head !== d.base, "commits on top of the base");
type I = z.infer<typeof ChangeInput>;
type State = "draft" | "check" | "review" | "empty" | "pr" | "done" | "discarded";
const b = blocks<State, I, D>();

export interface ChangeCheck {
  name: string;
  command: string;
  args: string[];
  /** How long it may run. Default 15m. */
  timeout?: Duration;
}

export interface ChangeOptions {
  /** The installation's checkout: the agent's worktree is made from it. */
  checkout: string;
  /** Its GitHub repository, `owner/name`: where the PR goes. */
  repo: string;
  /** The branch a change starts from and the PR targets. Default "main". */
  base?: string;
  /** The checkout's name for the server's source reader (`/api/source/*`), for the dashboard's code diff. Default "flows". */
  source?: string;
  /** Checks run in the worktree after each round. Default `npm run check`, then the replay check. */
  checks?: ChangeCheck[];
  /** The agent harness profile (an ais profile). Default "claude". */
  profile?: string;
  model?: ModelChoice;
  /** Pools the agent's session takes a slot of. Default none. */
  pool?: string | string[];
  runner?: string;
  /** How long one round of the agent may take. Default 1h. */
  timeout?: Duration;
}

/** `rudimentary replay-check` with the worktree's config, on a copy of the live database. */
export function replayCheckCommand(config = "config.ts"): ChangeCheck {
  const cli = fileURLToPath(new URL("../../app/cli.ts", import.meta.url));
  return { name: "replay check", command: process.execPath, args: [cli, "replay-check", "--config", config] };
}

export function defaultChecks(): ChangeCheck[] {
  return [{ name: "npm run check", command: "npm", args: ["run", "check"] }, replayCheckCommand()];
}

const tail = (s: string, n = 4000) => (s.length > n ? `…${s.slice(-n)}` : s);

const FIRST = `You change the flows of a rudimentary installation, on request, in a git worktree of its repository ({{repo}}). The person reviews your change on the dashboard (the state contracts before and after, and the code diff) and decides whether it becomes a pull request. You do not push, open PRs, merge or restart anything.

## The request

{{request}}

{{context}}

## How to work

1. Read before you change. {{conversation}}\`{{inspect}}\` reads the running instance (routines, visits, transcripts, workflows and their contracts; \`{{inspect}} --help\`); it may only read. The repository's README and docs, and its \`AGENTS.md\` or \`CLAUDE.md\` if there is one, say how the flows are built; the platform's reference is \`node_modules/rudimentary/docs/api.md\` (State contracts) once dependencies are linked (step 2).
2. If the worktree has no \`node_modules\`, link the checkout's: \`ln -s {{checkout}}/node_modules node_modules\`.
3. Make the smallest change that does what was asked. Write states with the blocks (\`state\`, \`agentStep\`, \`decision\`, \`fanOut\`, \`loop\`) and declare their contracts; keep each contract true to what the code does.
4. Keep parked routines working. A routine waiting in a state replays that state's journal after a restart: a state that is waiting must make the same calls, in the same order, up to its wait. If you remove an operation a state made, list it in the state's \`retired\`. Do not rename states or exits that routines may sit in or have come through.
5. Run \`npm run check\` and fix what fails. The platform runs it again after you, with the replay check.
6. Commit on this branch with a message that says why. Do not push.

## When you are done

Write JSON to a new file, \`{{file}}\`, in the worktree's root, and do not commit it:

\`\`\`json
{ "summary": "<one line: what changes, for the PR title>", "description": "<Markdown: what changed and why, what it means for routines that are running, what you checked>", "states": [{ "workflow": "<name>", "state": "<state>" }] }
\`\`\`

\`states\`: every state you changed, added or removed. Then send it with \`{{signal}} --data-file {{file}}\`, once. If it is refused, fix what the error says and send it again. No \`ais notify\`: the dashboard shows your result.`;

const NEXT = `The person reviewed your change and sent it back:

{{feedback}}

{{checks}}

Change it accordingly, on the same branch (new commits; do not rewrite the earlier ones), run \`npm run check\`, then write a new file, \`{{file}}\`, with the same shape as before (summary, description, states: all states the change touches so far), and send it once with \`{{signal}} --data-file {{file}}\`. No \`ais notify\`.`;

function contextText(c: ChangeContext): string {
  const lines = [
    c.routineId && `- routine \`${c.routineId}\`${c.visit ? `, visit #${String(c.visit)}` : ""}`,
    c.workflow && `- workflow \`${c.workflow}\`${c.state ? `, state \`${c.state}\`` : ""}${c.field ? `, data field \`${c.field}\`` : ""}`,
  ].filter((l): l is string => typeof l === "string" && l !== "");
  return lines.length ? `They asked while looking at:\n${lines.join("\n")}` : "";
}

function checksText(checks: CheckResult[]): string {
  if (!checks.length) return "";
  const failed = checks.filter((c) => !c.ok);
  if (!failed.length) return `The platform's checks passed: ${checks.map((c) => c.name).join(", ")}.`;
  return `These checks failed after your last round:\n\n${failed.map((c) => `### ${c.name}\n\n\`\`\`\n${tail(c.output, 3000)}\n\`\`\``).join("\n\n")}`;
}

/** The `change` workflow. */
export function changeWorkflow(o: ChangeOptions) {
  const pools = o.pool === undefined ? [] : typeof o.pool === "string" ? [o.pool] : o.pool;
  const base = o.base ?? "main";
  const checks = o.checks ?? defaultChecks();
  return defineWorkflow({
    name: CHANGE_WORKFLOW,
    title: "Change flows",
    description: `A change to the flows in ${o.repo}: an agent makes it in a worktree, the platform checks it, you review the contracts and the code, and it becomes a PR`,
    input: ChangeInput,
    data: ChangeData,
    initial: "draft",
    titleOf: (input) => (input.request.length > 90 ? `${input.request.slice(0, 89)}…` : input.request),
    states: {
      draft: b.agentStep({
        title: "Draft",
        description: "An agent changes the flows in its own worktree and commits",
        role: "flow-changer",
        agents: [{ role: "flow-changer", profile: o.profile ?? "claude", ...(o.model === undefined ? {} : { model: o.model }), templates: ["change", "change: revision"], does: "changes the flows in its own worktree" }],
        output: ChangeDraft,
        timeout: o.timeout ?? "1h",
        contract: {
          reads: ["input.request", "input.context", "input.ask", "data.session", "data.feedback", "data.checks", "data.rounds", "data.base", "data.worktree", "data.branch"],
          writes: ["draft", "session", "worktree", "branch", "base", "head", "rounds", "source"],
          exits: {
            drafted: { to: "check", label: "the agent sent its change", ensures: z.object({ draft: ChangeDraft, worktree: z.string(), head: z.string() }) },
            failed: { to: "check", label: "the agent ended without sending one: whatever it committed is checked and reviewed" },
          },
        },
        agent(ctx) {
          const signal = ctx.signalCommand("turn");
          const file = `change-${String(ctx.data.rounds + 1)}.json`;
          if (ctx.data.session) {
            const prompt = renderParts("change: revision", NEXT, {
              feedback: { value: ctx.data.feedback || "(no comment)", source: "the person's review" },
              checks: checksText(ctx.data.checks),
              signal,
              file,
            });
            return { profile: o.profile ?? "claude", mode: "batch", prompt, resume: ctx.data.session, tags: { role: "flow-changer" }, ...(pools.length ? { uses: pools } : {}) };
          }
          const conversation = ctx.input.ask ? `This request comes from a conversation (an ask or a chat): read it first with \`${ctx.inspectCommand()} routine ${ctx.input.ask}\` and the transcript of its last session (\`${ctx.inspectCommand()} transcript SESSION\`). ` : "";
          const prompt = renderParts("change", FIRST, {
            request: { value: ctx.input.request, source: "the person's request" },
            context: contextText(ctx.input.context),
            conversation,
            inspect: ctx.inspectCommand(),
            repo: o.repo,
            checkout: o.checkout,
            signal,
            file,
          });
          return {
            profile: o.profile ?? "claude",
            mode: "batch",
            prompt,
            cwd: o.checkout,
            worktree: true,
            read: [join(o.checkout, "node_modules")],
            description: `change: ${ctx.input.request.slice(0, 40)}`,
            tags: { role: "flow-changer" },
            ...(o.model === undefined ? {} : { model: o.model }),
            ...(o.runner === undefined ? {} : { runner: o.runner }),
            ...(pools.length ? { uses: pools } : {}),
          };
        },
        async then(out, ctx, turn) {
          // Where the agent worked: its session's directory (its worktree), the branch and the commits there.
          const s = await ctx.sessions.get(turn.session);
          const dir = ctx.data.worktree ?? s?.cwd ?? null;
          const git = async (...args: string[]) => (dir ? (await ctx.exec("git", ["-C", dir, ...args])).stdout.trim() : "");
          // Once per visit: a replay must see the commits as they were, not as they are now.
          const at = await ctx.step("commits", async () => ({
            head: (await git("rev-parse", "HEAD")) || null,
            branch: (await git("rev-parse", "--abbrev-ref", "HEAD")) || null,
            base: (await git("merge-base", "HEAD", base)) || null,
          }));
          const head = at.head;
          const branch = ctx.data.branch ?? at.branch;
          const from = ctx.data.base ?? at.base;
          const patch = { session: turn.session, worktree: dir, branch, base: from, head, rounds: ctx.data.rounds + 1, source: o.source ?? "flows", ...(out ? { draft: out } : {}) };
          return out && dir && head ? { exit: "drafted", patch } : { exit: "failed", patch, reason: turn.timedOut ? "the agent ran out of time" : "the agent sent no result" };
        },
      }),
      check: b.state({
        title: "Check",
        description: "Runs the installation's checks and the replay check in the worktree; a round with no commits goes to its own card",
        contract: {
          reads: ["data.worktree", "data.branch", "data.head", "data.base"],
          writes: ["checks"],
          exits: {
            checked: { to: "review", label: "checks ran (passed or not)", ensures: Reviewable },
            empty: { to: "empty", label: "there is nothing to check: no worktree, no branch or no commits" },
          },
        },
        async run(ctx) {
          const dir = ctx.data.worktree;
          if (!Reviewable.safeParse(ctx.data).success || !dir) return ctx.exit("empty");
          // The checks need the checkout's dependencies; a link, as the agent was told.
          await ctx.step("link dependencies", async () => {
            await ctx.exec("sh", ["-c", `[ -e node_modules ] || ln -s "$1/node_modules" node_modules`, "link", o.checkout], { cwd: dir });
          });
          const results: CheckResult[] = [];
          for (const c of checks) {
            await ctx.progress({ label: c.name, phase: "checking" });
            // Each check once per visit: a restart mid-check does not run the finished ones again.
            const r = await ctx.step(`check: ${c.name}`, async () => {
              const x = await ctx.exec(c.command, c.args, { cwd: dir, timeoutMs: parseDuration(c.timeout ?? "15m") });
              return { code: x.code, output: tail(`${x.stdout}\n${x.stderr}`.trim()) };
            });
            results.push({ name: c.name, ok: r.code === 0, output: r.output });
          }
          await ctx.patch({ checks: results });
          return ctx.exit("checked");
        },
      }),
      empty: b.decision({
        title: "Change flows: the agent made no change",
        description: "The agent ended without commits on its branch: try again, or drop it",
        contract: { reads: ["input.request", "data.session", "data.draft", "data.rounds"] },
        reason: (ctx) =>
          `The agent ${ctx.data.draft ? "sent a result but" : "sent no result and"} left no commits on a branch to review (round ${String(ctx.data.rounds)}). ${ctx.data.draft ? `It said:\n\n${ctx.data.draft.description}` : "Its session may say why."}`,
        evidence: (ctx) => (ctx.data.session ? [{ label: "the agent's session", ref: { session: ctx.data.session } }] : []),
        commentTo: "feedback",
        options: {
          revise: { to: "draft", label: "Try again", consequence: "the agent tries again, with your comment as its instructions" },
          discard: { to: "discarded", label: "Discard", consequence: "nothing is pushed" },
        },
      }),
      review: b.decision({
        title: (ctx) => `Change flows: ${ctx.data.draft?.summary ?? ctx.input.request.slice(0, 80)}`,
        manifestTitle: "Review",
        description: "You review the change: the contracts before and after, the code diff and the checks",
        contract: { reads: ["input.request", "input.ask", "data.draft", "data.checks", "data.session", "data.head", "data.base", "data.rounds"], requires: Reviewable },
        reason: (ctx) => {
          const d = ctx.data.draft;
          const failed = ctx.data.checks.filter((c) => !c.ok).map((c) => c.name);
          const checksLine = failed.length ? `**Checks failed:** ${failed.join(", ")}.` : `Checks passed: ${ctx.data.checks.map((c) => c.name).join(", ") || "none ran"}.`;
          const what = d ? d.description : "The agent sent no result, but committed something: see the diff.";
          return `${what}\n\n${checksLine} Round ${String(ctx.data.rounds)}.`;
        },
        evidence: (ctx) => [
          { label: "the change: contracts before and after, and the code diff", ref: { routine: ctx.routine.id } },
          ...(ctx.data.session ? [{ label: "the agent's session", ref: { session: ctx.data.session } } satisfies Evidence] : []),
          ...(ctx.input.ask ? [{ label: "the conversation it came from", ref: { routine: ctx.input.ask } } satisfies Evidence] : []),
        ],
        commentTo: "feedback",
        options: {
          approve: {
            to: "pr",
            label: "Open the PR",
            consequence: `pushes the branch and opens a pull request in ${o.repo}; you merge it and restart the service`,
          },
          revise: { to: "draft", label: "Send back", consequence: "the agent changes it again, with your comment as its instructions" },
          discard: { to: "discarded", label: "Discard", consequence: "nothing is pushed; the branch stays in its worktree until that is pruned" },
        },
      }),
      pr: b.state({
        title: "Open the PR",
        description: "Pushes the branch and opens a pull request",
        contract: {
          reads: ["input.request", "input.ask", "data.draft", "data.checks", "data.worktree", "data.branch", "data.head", "data.base"],
          writes: ["pr"],
          requires: Reviewable,
          exits: { opened: { to: "done", label: "the PR is open", ensures: z.object({ pr: z.string() }) } },
        },
        async run(ctx) {
          const dir = ctx.data.worktree ?? "";
          const branch = ctx.data.branch ?? "";
          await ctx.step("push", async () => {
            const push = await ctx.exec("git", ["-C", dir, "push", "-u", "origin", `HEAD:refs/heads/${branch}`]);
            if (push.code !== 0) throw new Error(`git push failed: ${push.stderr.trim()}`);
          });
          const d = ctx.data.draft;
          const checksMd = ctx.data.checks.map((c) => `- ${c.ok ? "✅" : "❌"} ${c.name}`).join("\n");
          const body = [
            d?.description ?? ctx.input.request,
            `## Requested\n\n> ${ctx.input.request.replaceAll("\n", "\n> ")}`,
            `## Checks\n\n${checksMd || "none ran"}`,
            `## Going live\n\nMerge, then pull the service's checkout and restart it. Routines parked in changed states finish their current visit on the old code after the restart only if the replay check above passed.`,
            `Made by the \`change\` routine \`${ctx.routine.id}\`${ctx.input.ask ? `, from the ask \`${ctx.input.ask}\`` : ""}.`,
          ].join("\n\n");
          const title = d?.summary ?? ctx.input.request.slice(0, 70);
          const url = await ctx.step("open the PR", async () => {
            // A PR this branch already has (a restart after it was opened, before this step was recorded) is the PR.
            const open = await ctx.exec("gh", ["pr", "list", "-R", o.repo, "--head", branch, "--state", "open", "--json", "url", "-q", ".[0].url"], { cwd: dir });
            if (open.code === 0 && open.stdout.trim().startsWith("https://")) return open.stdout.trim();
            const r = await ctx.exec("gh", ["pr", "create", "-R", o.repo, "--base", base, "--head", branch, "--title", title, "--body-file", "-"], { cwd: dir, input: body });
            if (r.code !== 0) throw new Error(`gh pr create failed: ${r.stderr.trim()}`);
            return r.stdout.trim().split("\n").pop() ?? "";
          });
          await ctx.patch({ pr: url });
          return ctx.exit("opened");
        },
      }),
      done: { terminal: true, title: "PR open" },
      discarded: { terminal: true, title: "Discarded" },
    },
  });
}

/** The module: the `change` workflow for one installation repository. */
export function change(o: ChangeOptions) {
  return defineModule({ name: "change", workflows: [changeWorkflow(o)] });
}
