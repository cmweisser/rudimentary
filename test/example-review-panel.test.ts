// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { describe, expect, it } from "vitest";
import { renderFindings, reviewPanel, type Finding } from "../examples/review-panel.ts";
import { workflowSuite, type SuiteSpec } from "../src/app/suite.ts";
import { FakeExec, FakeRunner, scenario, testRuntime } from "../src/app/testing.ts";
import { githubWorld } from "../src/modules/github/testing/index.ts";
import { defineModule } from "../src/sdk/index.ts";

const URL = "https://github.com/acme/shop/pull/7";
const world = (over: { state?: "open" | "merged" | "closed"; head?: string } = {}) => githubWorld({ prs: [{ url: URL, title: "Add search", head: "h1", ...over }] });
const blocker: Finding = { severity: "blocker", title: "Search drops the last page", where: "search.ts:40", what: "An off-by-one in the pager.", reproduced: true, lenses: ["breaker"] };

const spec: SuiteSpec = {
  cases: {
    look: [
      { name: "an open PR: its head is what the panel reviews", exec: world().exec, expect: { exit: "open", patched: { head: "h1" } } },
      { name: "merged already: nothing to review", exec: world({ state: "merged" }).exec, expect: "closed" },
    ],
    review: [
      {
        name: "one reviewer is enough to go on",
        data: { head: "h1", summary: "adds a pager" },
        answers: { "lens-breaker": { summary: "broke it", findings: [] }, "lens-security": { summary: "fine" }, "lens-tests": { summary: "fine" } },
        expect: { exit: "reviewed" },
        // Three agents at once: each sends its report or ends without one, in any order.
        options: { maxPaths: 400 },
        // Every reviewer runs in a worktree of its own, never in the checkout itself.
        check: (paths) => paths.flatMap((p) => p.agents.filter((a) => !a.worktree).map((a) => `${a.description} ran without a worktree`)),
      },
    ],
    post: [
      { name: "request changes on the head you decided on", data: { head: "h1", verdict: "request-changes", findings: [blocker] }, exec: world().exec, expect: { exit: "posted", runs: [`gh pr review ${URL} --request-changes --body-file -`] } },
      { name: "approve", data: { head: "h1", verdict: "approve" }, exec: world().exec, expect: { exit: "posted", runs: [`gh pr review ${URL} --approve`] } },
      { name: "new commits: review again, post nothing", data: { head: "h1", verdict: "approve" }, exec: world({ head: "h2" }).exec, expect: { exit: "moved", never: ["gh pr review"], patched: { head: "h2" } } },
      { name: "closed meanwhile: post nothing", data: { head: "h1", verdict: "approve" }, exec: world({ state: "closed" }).exec, expect: { exit: "closed", never: ["gh pr review"] } },
    ],
  },
  sampled: {
    look: "it reads the PR: the cases say what GitHub answers",
    post: "it reads the PR and posts: the cases say what GitHub answers",
    review: "three reviewers at once multiply the samples past any useful budget: the case pins their answers",
  },
};

describe("review-panel: the suite", () => {
  for (const t of workflowSuite(reviewPanel, spec).tests()) {
    it.skipIf(t.skip !== undefined)(t.name, () => t.run(), 120_000);
  }
});

describe("review-panel: helpers", () => {
  it("blockers come first, and an empty panel says so", () => {
    const note: Finding = { ...blocker, severity: "comment", title: "Naming" };
    expect(renderFindings([note, blocker]).indexOf("blocker")).toBeLessThan(renderFindings([note, blocker]).indexOf("comment"));
    expect(renderFindings([])).toMatch(/No findings/);
  });
});

describe("review-panel: a story", () => {
  it("three reviewers at once, a verified blocker, and your request for changes posted once", async () => {
    const gh = githubWorld({ prs: [{ url: URL, title: "Add search", head: "h1" }], writes: "apply" });
    const runner = new FakeRunner();
    const rt = testRuntime({ modules: [defineModule({ name: "story", workflows: [reviewPanel] })] }, { adapters: { runners: [runner], exec: new FakeExec(gh.exec, { strict: true }) } });
    rt.start();
    const end = (s: { ref: unknown }) => runner.end((s.ref as { id: string }).id);
    try {
      const run = scenario(rt, "panel, blocker, request changes");
      const r = run.start(reviewPanel, { url: URL });

      const summarizer = await run.agent(r.id, "summarizer");
      run.signal(r.id, "turn", { summary: "Adds a pager to search." });
      end(summarizer);

      // All three run at once; they answer in any order.
      const reviewers = await Promise.all(["tests", "security", "breaker"].map((l) => run.agent(r.id, l)));
      for (const l of ["tests", "security", "breaker"]) run.signal(r.id, `lens-${l}`, { summary: `${l} done`, findings: l === "breaker" ? [{ title: blocker.title, what: blocker.what }] : [] });
      reviewers.forEach(end);
      await run.transition(r.id, { from: "review", exit: "reviewed", to: "verify" });

      const verifier = await run.agent(r.id, "verifier");
      run.signal(r.id, "turn", { findings: [blocker] });
      end(verifier);

      run.answer(await run.attention(r.id, "approval"), { decision: "requestChanges" });
      await run.transition(r.id, { from: "post", exit: "posted", to: "done" });
      expect(gh.posted.reviews).toHaveLength(1);
      expect(gh.posted.reviews[0]).toMatchObject({ url: URL, verdict: "request-changes" });
      expect(gh.posted.reviews[0]?.body).toContain(blocker.title);
    } finally {
      await rt.stop();
    }
  }, 30_000);
});
