// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { OWN_MARKER, pulls } from "../src/modules/github/index.ts";
import { agentTurns, blocks, defineWorkflow, renderPrompt, RetryableError, z, type Evidence } from "../src/sdk/index.ts";

/**
 * Review someone else's pull request with a panel of agents, and post nothing without you.
 *
 *   look ─open─► summarize (agent) ─► review (3 reviewers side by side) ─► verify (agent) ─► decide (you)
 *    │ closed                                                                                │
 *    ▼                         ┌──── moved: new commits, review again ◄──── post ◄──────────┘ request changes / approve
 *   dropped                    ▼                                             │ posted
 *                          summarize                                         ▼
 *                                                                           done
 *   on: the PR is merged or closed ─► cancelled
 *
 * Each reviewer looks for one kind of problem and must show what it finds; the verifier reproduces each finding,
 * merges duplicates and rates it against a fixed bar. You get one card with the findings and three options. Before
 * anything is posted the PR is read again: if its head moved, the review is about old code and starts over.
 *
 * Shows: several agents at once (`agentTurns`, replay-safe), a `decision` card with evidence, a guard against
 * stale input, and GitHub through the github module's helpers, so the suite (test/example-review-panel.test.ts)
 * runs it against `githubWorld`.
 */

export const LENSES = {
  breaker: "Try to break it: inputs, concurrency, error paths. Show a failing test or command for each problem.",
  security: "Look for holes an attacker can reach: injection, authorisation, secrets. Show how each is reached.",
  tests: "Check that the tests would catch a regression in what the change does. Name the case each test misses.",
} as const;
export type Lens = keyof typeof LENSES;
const lensNames = Object.keys(LENSES) as Lens[];

export const severity = z.enum(["blocker", "comment", "follow-up"]);

/** What one reviewer sends. */
export const LensReport = z.object({
  summary: z.string().min(1),
  findings: z.array(z.object({ title: z.string().min(1), where: z.string().default(""), what: z.string().min(1), evidence: z.string().default("") })).default([]),
});

/** A finding the verifier kept. */
export const Finding = z.object({
  severity,
  title: z.string().min(1),
  where: z.string().default(""),
  what: z.string().min(1),
  reproduced: z.boolean(),
  lenses: z.array(z.string()).default([]),
});
export type Finding = z.infer<typeof Finding>;
export const Verified = z.object({ findings: z.array(Finding) });

export const Input = z.object({
  url: z.string().regex(/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/).meta({ examples: ["https://github.com/acme/shop/pull/7"] }),
  /** A checkout of the repository, for the agents to read and run tests in. */
  repo: z.string().default("."),
});
export const Data = z.object({
  /** The head the review is about. */
  head: z.string().default(""),
  summary: z.string().default(""),
  reports: z.array(LensReport.extend({ lens: z.string() })).default([]),
  findings: z.array(Finding).default([]),
  verdict: z.enum(["", "approve", "request-changes"]).default(""),
});

type State = "look" | "summarize" | "review" | "verify" | "decide" | "post" | "done" | "dropped";
type I = z.infer<typeof Input>;
type D = z.infer<typeof Data>;
const b = blocks<State, I, D>();

const hasHead = z.object({ head: z.string().min(1) });
const hasReports = z.object({ reports: z.array(LensReport.extend({ lens: z.string() })).min(1) });
const hasVerdict = z.object({ verdict: z.enum(["approve", "request-changes"]) });

/** The findings as Markdown, blockers first. Pure, for tests and for the card and the posted review alike. */
export function renderFindings(findings: readonly Finding[]): string {
  if (!findings.length) return "No findings: what the reviewers tried held up.";
  const order = severity.options;
  return [...findings]
    .sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity))
    .map((f, i) => `${String(i + 1)}. **${f.severity}**: ${f.title}${f.where ? ` (\`${f.where}\`)` : ""}${f.reproduced ? "" : " _(not reproduced)_"}\n   ${f.what}`)
    .join("\n");
}

export const states = {
  look: b.state({
    title: "Reading the PR",
    retry: { max: 3, backoff: "1m" },
    contract: {
      reads: ["input.url"],
      writes: ["head"],
      exits: {
        open: { to: "summarize", label: "open: review its head", ensures: hasHead },
        closed: { to: "dropped", label: "merged or closed already" },
      },
    },
    async run(ctx) {
      const pr = await ctx.step("view", () => pulls.view(ctx, ctx.input.url));
      if (pr.state !== "open") return ctx.exit("closed", pr.state);
      await ctx.patch({ head: pr.head });
      return ctx.exit("open");
    },
  }),

  summarize: b.agentStep({
    title: "Summarizing",
    role: "summarizer",
    output: z.object({ summary: z.string().min(1) }),
    retry: { max: 2, backoff: "5m" },
    contract: {
      reads: ["input.url", "input.repo"],
      writes: ["summary"],
      requires: hasHead,
      exits: { summarized: { to: "review", label: "what the code does, for the reviewers" } },
    },
    // A cheap model is enough: it reads the diff, never the description, so it says what the code does, not what it claims.
    agent: (ctx) => ({ profile: "claude", model: { id: "haiku", fallback: ["default"] }, mode: "batch", cwd: ctx.input.repo, prompt: `Read the diff of ${ctx.input.url} (\`gh pr diff\`), not its description, and say in a few paragraphs what the code does and how.` }),
    then: (out) => {
      if (!out) throw new RetryableError("the summarizer ended without its summary");
      return { exit: "summarized", patch: { summary: out.summary } };
    },
  }),

  review: b.state({
    title: "Reviewing",
    retry: { max: 2, backoff: "5m" },
    agents: lensNames.map((l) => ({ role: l, profile: "claude", does: LENSES[l] })),
    contract: {
      reads: ["input.url", "input.repo", "data.summary"],
      writes: ["reports"],
      requires: hasHead,
      exits: { reviewed: { to: "verify", label: "at least one reviewer reported", ensures: hasReports } },
    },
    async run(ctx) {
      // Side by side, each in its own session; the results come back in the order asked, whatever finishes first.
      const results = await agentTurns(
        ctx,
        lensNames.map((lens) => ({
          profile: "claude",
          mode: "batch" as const,
          cwd: ctx.input.repo,
          worktree: true,
          slot: lens,
          description: `review ${lens}`,
          signal: `lens-${lens}`,
          schema: LensReport,
          prompt: renderPrompt("Review {{url}}. What the code does: {{summary}}\n\n{{lens}}\n\nSend your report: {{signal}} --data '<json>'", {
            url: ctx.input.url,
            summary: ctx.data.summary,
            lens: LENSES[lens],
            signal: ctx.signalCommand(`lens-${lens}`),
          }),
        })),
      );
      const reports = results.flatMap((r, i) => (r.value ? [{ ...r.value, lens: lensNames[i] ?? "" }] : []));
      if (!reports.length) throw new RetryableError("no reviewer sent a report");
      await ctx.patch({ reports });
      return ctx.exit("reviewed", `${String(reports.length)} of ${String(lensNames.length)} reviewers reported`);
    },
  }),

  verify: b.agentStep({
    title: "Verifying",
    role: "verifier",
    output: Verified,
    retry: { max: 2, backoff: "5m" },
    contract: {
      reads: ["input.url", "input.repo", "data.reports"],
      writes: ["findings"],
      requires: hasReports.extend(hasHead.shape),
      exits: { verified: { to: "decide", label: "findings reproduced, merged and rated" } },
    },
    agent: (ctx) => ({
      profile: "claude",
      mode: "batch",
      cwd: ctx.input.repo,
      worktree: true,
      prompt: `Reviewers of ${ctx.input.url} reported:\n\n${JSON.stringify(ctx.data.reports, null, 2)}\n\nReproduce each finding, merge duplicates, and rate each: a blocker only for data loss in normal use, a reachable security hole, or a broken main branch.`,
    }),
    then: (out) => {
      if (!out) throw new RetryableError("the verifier ended without its findings");
      return { exit: "verified", patch: { findings: out.findings } };
    },
  }),

  decide: b.decision({
    title: "Review ready",
    // post checks the PR against the head the panel saw: the card can only come up with one.
    contract: { reads: ["input.url", "data.findings"], writes: ["verdict"], requires: hasHead },
    reason: (ctx) => renderFindings(ctx.data.findings),
    evidence: (ctx): Evidence[] => [{ label: "the pull request", ref: { url: ctx.input.url } }, { label: "the reviewers' reports", ref: { routine: ctx.routine.id } }],
    options: {
      requestChanges: { to: "post", label: "request changes", consequence: "posts the findings as a review that requests changes, if the PR has not moved", ensures: hasVerdict, patch: () => ({ verdict: "request-changes" as const }) },
      approve: { to: "post", consequence: "approves the PR with the findings as notes, if the PR has not moved", ensures: hasVerdict, patch: () => ({ verdict: "approve" as const }) },
      nothing: { to: "dropped", label: "post nothing", consequence: "ends without a word on GitHub" },
    },
  }),

  post: b.state({
    title: "Posting",
    retry: { max: 3, backoff: "1m" },
    contract: {
      reads: ["input.url", "data.head", "data.findings", "data.verdict"],
      writes: ["head", "verdict"],
      requires: hasVerdict.extend(hasHead.shape),
      exits: {
        posted: { to: "done", label: "the review is on GitHub" },
        moved: { to: "summarize", label: "new commits since the review: review them", ensures: hasHead },
        closed: { to: "dropped", label: "merged or closed meanwhile" },
      },
    },
    async run(ctx) {
      // What you decided on is the head the panel saw. New commits make the findings stale: never post them.
      const pr = await ctx.step("view", () => pulls.view(ctx, ctx.input.url));
      if (pr.state !== "open") return ctx.exit("closed", pr.state);
      if (pr.head !== ctx.data.head) {
        await ctx.patch({ head: pr.head, verdict: "" });
        return ctx.exit("moved", `head ${pr.head.slice(0, 7)}`);
      }
      const flag = ctx.data.verdict === "approve" ? "--approve" : "--request-changes";
      const body = `${renderFindings(ctx.data.findings)}\n\n${OWN_MARKER}`;
      await ctx.step("review", async () => {
        const r = await ctx.exec("gh", ["pr", "review", ctx.input.url, flag, "--body-file", "-"], { input: body });
        if (r.code !== 0) throw new RetryableError(`gh pr review failed: ${r.stderr.trim()}`);
        return null;
      });
      return ctx.exit("posted");
    },
  }),

  done: { terminal: true, title: "Posted" },
  dropped: { terminal: true, title: "Nothing posted" },
};

export const reviewPanel = defineWorkflow({
  name: "review-panel",
  title: "Review a PR with a panel",
  description: "A summarizer, three reviewers side by side and a verifier review a PR; you decide what is posted.",
  input: Input,
  data: Data,
  initial: "look",
  titleOf: (i) => `review ${i.url.replace("https://github.com/", "")}`,
  // The github-pulls job publishes these; a PR that is gone needs no review.
  on: [
    { event: "github.pr", where: (c) => ({ url: c.input.url, change: "merged" }), cancel: true, reason: "PR merged" },
    { event: "github.pr", where: (c) => ({ url: c.input.url, change: "closed" }), cancel: true, reason: "PR closed" },
  ],
  states,
});
