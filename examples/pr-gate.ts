// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { blocks, defineWorkflow, RetryableError, z } from "../src/sdk/index.ts";

/**
 * A small flow that talks to the outside world, written to show how a workflow is tested (docs/testing.md):
 * it polls a pull request's checks with `gh`, lets an agent fix red CI at most `MAX_FIXES` times, asks a person
 * before merging, and merges.
 *
 *   checks ─green─► approval ─merge─► merge ─merged─► done
 *     │ red (fixes left)          │ drop      │ failed ▸ approval
 *     ▼                           ▼
 *    fix ─pushed─► checks       dropped
 *     │ gaveUp
 *     ▼
 *   stuck ─retry─► checks (fixes reset)
 *     └─drop─► dropped
 *
 * Every effect goes through `ctx.exec` inside `ctx.step`, so the explorer's fake commands see all of them.
 */

export const MAX_FIXES = 2;

export const PrView = z.object({
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  headRefOid: z.string(),
  // A running check has no conclusion yet: gh reports null or "".
  statusCheckRollup: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })),
});
export type PrView = z.infer<typeof PrView>;

export const Input = z.object({
  url: z.string().regex(/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/).meta({ examples: ["https://github.com/acme/shop/pull/7"] }),
});
export const Data = z.object({
  /** The head the checks are about: the PR's head when the flow started, then each head the fixer pushed. */
  head: z.string().default(""),
  fixes: z.number().int().default(0),
  failing: z.string().default(""),
  note: z.string().default(""),
});
export const FixOut = z.object({ outcome: z.enum(["pushed", "gave-up"]), head: z.string(), summary: z.string().min(1) });

type State = "checks" | "fix" | "stuck" | "approval" | "merge" | "done" | "dropped";
export const b = blocks<State, z.infer<typeof Input>, z.infer<typeof Data>>();
const hasFailing = z.object({ failing: z.string().min(1) });

/** The PR as `gh` sees it now. */
export async function view(ctx: { exec: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> }, url: string): Promise<PrView> {
  const r = await ctx.exec("gh", ["pr", "view", url, "--json", "state,headRefOid,statusCheckRollup"]);
  if (r.code !== 0) throw new RetryableError(`gh pr view failed: ${r.stderr.trim()}`);
  return PrView.parse(JSON.parse(r.stdout));
}

/** What checks declares (exported so a test can plant a bug in its code and keep its contract). */
export const checksContract = {
  reads: ["input.url", "data.head", "data.fixes"],
  writes: ["head", "failing"],
  exits: {
    merged: { to: "done", label: "merged on GitHub" },
    closed: { to: "dropped", label: "closed without merging" },
    green: { to: "approval", label: "every check passed on the head under review" },
    red: { to: "fix", label: "a check failed: the fixer tries", ensures: hasFailing },
    stillRed: { to: "stuck", label: `still red after ${String(MAX_FIXES)} fixes: you decide`, ensures: hasFailing },
    pending: { to: "checks", label: "checks still running, or about an older head: look again" },
  },
} as const;

export const states = {
  checks: b.state({
    title: "Checks",
    retry: { max: 3, backoff: "1m" },
    contract: checksContract,
    async run(ctx) {
      // Look again in a minute: a poller that loops back at once would spin.
      const pending = async (why: string) => {
        await ctx.wait.sleep("1m");
        return ctx.exit("pending", why);
      };
      const pr = await ctx.step("view", () => view(ctx, ctx.input.url));
      if (pr.state === "MERGED") return ctx.exit("merged");
      if (pr.state === "CLOSED") return ctx.exit("closed");
      const head = ctx.data.head || pr.headRefOid;
      if (!ctx.data.head) await ctx.patch({ head });
      // Checks on another head say nothing about the one under review.
      if (pr.headRefOid !== head) return pending(`GitHub still shows ${pr.headRefOid.slice(0, 7)}`);
      const failing = pr.statusCheckRollup.filter((c) => c.conclusion === "FAILURE").map((c) => c.name);
      if (failing.length) {
        await ctx.patch({ failing: failing.join(", ") });
        return ctx.exit(ctx.data.fixes >= MAX_FIXES ? "stillRed" : "red", failing.join(", "));
      }
      if (pr.statusCheckRollup.some((c) => !c.conclusion)) return pending("checks still running");
      return ctx.exit("green");
    },
  }),

  fix: b.agentStep({
    title: "Fix CI",
    role: "fixer",
    output: FixOut,
    retry: { max: 2, backoff: "5m" },
    contract: {
      reads: ["input.url", "data.failing", "data.fixes"],
      writes: ["head", "fixes", "note"],
      requires: hasFailing,
      exits: {
        pushed: { to: "checks", label: "the fixer pushed a commit", ensures: z.object({ head: z.string().min(1) }) },
        gaveUp: { to: "stuck", label: "the fixer gave up", ensures: z.object({ note: z.string().min(1) }) },
      },
    },
    agent: (ctx) => ({ profile: "claude", mode: "batch", prompt: `CI fails on ${ctx.input.url}: ${ctx.data.failing}. Fix it and push, without force.` }),
    then: (out, ctx) => {
      // No result: the agent died or forgot to signal. Running the step again may work; the explorer knows that.
      if (!out) throw new RetryableError("the fixer ended without its result");
      if (out.outcome === "gave-up") return { exit: "gaveUp", patch: { note: out.summary } };
      return { exit: "pushed", patch: { head: out.head, fixes: ctx.data.fixes + 1 } };
    },
  }),

  stuck: b.decision({
    title: "CI stays red",
    contract: { reads: ["data.failing", "data.note"], writes: ["fixes"] },
    reason: (ctx) => `Failing: ${ctx.data.failing || "(unknown)"}. ${ctx.data.note}`.trim(),
    options: {
      retry: { to: "checks", consequence: "Looks at the checks again, with the fixes counted from zero.", patch: () => ({ fixes: 0 }) },
      drop: { to: "dropped", consequence: "Stops; the PR stays as it is." },
    },
  }),

  approval: b.decision({
    title: "Merge?",
    reason: () => "Every check passed.",
    options: {
      merge: { to: "merge", consequence: "Merges the PR (merge commit)." },
      drop: { to: "dropped", consequence: "Stops without merging." },
    },
  }),

  merge: b.state({
    title: "Merge",
    contract: {
      reads: ["input.url"],
      writes: ["note"],
      exits: {
        merged: { to: "done", label: "merged" },
        failed: { to: "approval", label: "GitHub refused the merge: back to you", ensures: z.object({ note: z.string().min(1) }) },
      },
    },
    async run(ctx) {
      const r = await ctx.step("merge", async () => {
        const res = await ctx.exec("gh", ["pr", "merge", ctx.input.url, "--merge"]);
        return { code: res.code, stderr: res.stderr };
      });
      if (r.code !== 0) {
        await ctx.patch({ note: r.stderr.trim() || "gh pr merge failed" });
        return ctx.exit("failed");
      }
      return ctx.exit("merged");
    },
  }),

  done: { terminal: true },
  dropped: { terminal: true },
};

export const prGate = defineWorkflow({
  name: "pr-gate",
  title: "PR gate",
  description: "Waits for green CI (an agent fixes red at most twice), asks you, and merges.",
  input: Input,
  data: Data,
  initial: "checks",
  states,
});
