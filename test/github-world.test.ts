import { describe, expect, it } from "vitest";
import { MAX_FIXES, prGate } from "../examples/pr-gate.ts";
import { board, prActivity, prSnapshot, prTopic, pulls, readBoard, ticketTopic } from "../src/modules/github/index.ts";
import { FakeExec } from "../src/app/testing.ts";
import { commands, workflowSuite } from "../src/app/suite.ts";
// Through the package's export map, as an installation imports it.
import { githubWorld, type GithubWorld, type PrSpec } from "rudimentary/modules/github/testing";

const PR = "https://github.com/acme/shop/pull/7";
const EPIC = "https://github.com/acme/shop/issues/1";
const TASK = "https://github.com/acme/shop/issues/2";
const DONE = "https://github.com/acme/shop/issues/3";

/** What module helpers take: anything with `exec`. Strict, so an unanswered command throws. */
const runs = (gh: GithubWorld) => {
  const fake = new FakeExec(gh.exec, { strict: true });
  return { fake, x: { exec: (c: string, a: string[], o?: { input?: string }) => fake.run(c, a, o) } };
};

const boardWorld = () =>
  githubWorld({
    issues: [
      { url: EPIC, title: "Search", body: "the epic", subIssues: [TASK, DONE], comments: [{ author: "dev", body: "go", at: "2026-02-01T00:00:00Z" }] },
      { url: TASK, title: "Index", labels: ["ready"], blockedBy: 1 },
      { url: DONE, title: "Schema", state: "closed" },
    ],
    project: { owner: "acme", number: 4, statuses: ["Todo", "Doing", "Done"], items: [{ issue: EPIC, status: "Doing" }, { issue: TASK, status: "Todo" }] },
  });

describe("githubWorld answers the pulls helpers", () => {
  it("pulls.view reads state, head, checks and mergeable from the world, and .set moves it on", async () => {
    const gh = githubWorld({ prs: [{ url: PR, title: "Add search", head: "h1", checks: [{ name: "lint", result: "success" }, { name: "tests", result: "failure" }] }] });
    const { x } = runs(gh);
    expect(await pulls.view(x, PR)).toEqual({ url: PR, title: "Add search", head: "h1", state: "open", checks: "failure", failing: ["tests"], mergeable: "MERGEABLE" });
    gh.pr(PR).set({ head: "h2", checks: "pending" });
    expect(await pulls.view(x, PR)).toMatchObject({ head: "h2", checks: "pending", failing: [] });
    gh.pr(PR).set({ state: "merged", checks: "none" });
    expect(await pulls.view(x, PR)).toMatchObject({ state: "merged", checks: "none" });
  });

  it("pulls.merge is recorded; a refused or impossible merge fails with gh's stderr", async () => {
    const gh = githubWorld({ prs: [{ url: PR }, { url: "https://github.com/acme/shop/pull/8", mergeable: "CONFLICTING" }], refuse: {} });
    const { x } = runs(gh);
    await pulls.merge(x, PR, "squash");
    expect(gh.posted.merges).toEqual([{ url: PR, method: "squash" }]);
    // Recorded, not applied: the next read still sees the declared world.
    expect((await pulls.view(x, PR)).state).toBe("open");
    await expect(pulls.merge(x, "https://github.com/acme/shop/pull/8", "merge")).rejects.toThrow(/not mergeable/);
    gh.refuse("pr merge", "GraphQL: Base branch policy prohibits the merge");
    await expect(pulls.merge(x, PR, "merge")).rejects.toThrow(/Base branch policy/);
    gh.refuse("pr merge");
    await pulls.merge(x, PR, "merge");
    expect(gh.posted.merges).toHaveLength(2);
  });

  it("pulls.diff and pulls.comment", async () => {
    const diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b";
    const gh = githubWorld({ prs: [{ url: PR, diff }] });
    const { x } = runs(gh);
    expect(await pulls.diff(x, PR)).toEqual({ diff, files: 1, truncated: false });
    await pulls.comment(x, PR, "looks good");
    expect(gh.posted.comments).toEqual([{ url: PR, body: "looks good" }]);
  });

  it("prSnapshot and the pr-activity wait see reviews, comments and checks", async () => {
    const gh = githubWorld({ prs: [{ url: PR, checks: "pending", reviews: [{ author: "ana", state: "COMMENTED", body: "hm" }] }] });
    const { x } = runs(gh);
    const snap = await prSnapshot(x, PR);
    expect(snap).toEqual({ seen: { state: "open", reviews: ["review-1"], comments: [], checks: "" }, checks: "pending", state: "open" });
    const wait = prActivity(x);
    expect((await wait.check({ url: PR, seen: snap.seen })).done).toBe(false);
    gh.pr(PR).set({ checks: "success", reviews: [{ author: "ana", state: "COMMENTED", body: "hm" }, { author: "ana", state: "APPROVED", body: "ok" }] });
    const r = await wait.check({ url: PR, seen: snap.seen });
    if (!r.done) throw new Error("expected news");
    expect((r.result as { events: { change: string }[] }).events.map((e) => e.change).sort()).toEqual(["checks", "review"]);
  });

  it("gh pr list, as the github-pulls job and the change module ask it", () => {
    const gh = githubWorld({ prs: [{ url: PR, branch: "feat" }, { url: "https://github.com/acme/shop/pull/9", state: "merged", author: "ana" }, { url: "https://github.com/acme/other/pull/1" }] });
    const list = gh.exec("gh", ["pr", "list", "--repo", "acme/shop", "--state", "all", "--limit", "30", "--search", "sort:updated-desc", "--json", "number,url,title,state,headRefOid,reviews,comments,statusCheckRollup"]);
    expect((JSON.parse(list?.stdout ?? "") as { number: number; state: string }[]).map((p) => [p.number, p.state])).toEqual([[7, "OPEN"], [9, "MERGED"]]);
    const mine = gh.exec("gh", ["pr", "list", "--repo", "acme/shop", "--state", "all", "--search", "sort:updated-desc author:ana", "--json", "number"]);
    expect(JSON.parse(mine?.stdout ?? "")).toEqual([{ number: 9 }]);
    expect(gh.exec("gh", ["pr", "list", "-R", "acme/shop", "--head", "feat", "--state", "open", "--json", "url", "-q", ".[0].url"])?.stdout).toBe(`${PR}\n`);
    expect(gh.exec("gh", ["pr", "list", "-R", "acme/shop", "--head", "nope", "--state", "open", "--json", "url", "-q", ".[0].url"])?.stdout).toBe("");
    // A search qualifier it does not understand is not answered, rather than ignored.
    expect(gh.exec("gh", ["pr", "list", "--repo", "acme/shop", "--search", "review:required", "--json", "number"])).toBeUndefined();
  });

  it("gh pr create gives the same URL to the same branch, and refuses a second open PR for it", () => {
    const gh = githubWorld({ prs: [{ url: PR, branch: "feat" }], issues: [{ url: "https://github.com/acme/shop/issues/12" }] });
    const create = (branch: string) => gh.exec("gh", ["pr", "create", "-R", "acme/shop", "--base", "main", "--head", branch, "--title", "T", "--body-file", "-"], "B");
    expect(create("fix")?.stdout).toBe("https://github.com/acme/shop/pull/13\n");
    expect(create("fix")?.stdout).toBe("https://github.com/acme/shop/pull/13\n");
    expect(create("other")?.stdout).toBe("https://github.com/acme/shop/pull/14\n");
    expect(create("feat")?.code).toBe(1);
    expect(gh.posted.prs[0]).toEqual({ url: "https://github.com/acme/shop/pull/13", repo: "acme/shop", base: "main", branch: "fix", title: "T", body: "B" });
  });

  it("gh pr review records the verdict and body", () => {
    const gh = githubWorld({ prs: [{ url: PR }] });
    expect(gh.exec("gh", ["pr", "review", PR, "--request-changes", "--body-file", "-"], "fix the test")?.code).toBe(0);
    expect(gh.exec("gh", ["pr", "review", PR, "--approve"])?.code).toBe(0);
    expect(gh.exec("gh", ["pr", "review", PR, "--request-changes", "--body", ""])?.code).toBe(1);
    expect(gh.posted.reviews).toEqual([{ url: PR, verdict: "request-changes", body: "fix the test" }, { url: PR, verdict: "approve", body: "" }]);
  });
});

describe("githubWorld answers the board helpers", () => {
  const b = board({ owner: "acme", number: 4 });

  it("readBoard reads items, statuses, parents and sub-issue summaries", async () => {
    const { x } = runs(boardWorld());
    const tickets = await readBoard(x, b.config);
    expect(tickets).toEqual([
      { itemId: "PVTI_acme/shop#1", url: EPIC, repo: "acme/shop", number: 1, title: "Search", state: "open", status: "Doing", labels: [], parent: null, subIssues: { total: 2, completed: 1 }, blockedBy: 0, updatedAt: "2026-01-01T00:00:00Z" },
      { itemId: "PVTI_acme/shop#2", url: TASK, repo: "acme/shop", number: 2, title: "Index", state: "open", status: "Todo", labels: ["ready"], parent: EPIC, subIssues: { total: 0, completed: 0 }, blockedBy: 1, updatedAt: "2026-01-01T00:00:00Z" },
    ]);
    // Another board is not this one.
    await expect(readBoard(x, board({ owner: "acme", number: 5 }).config)).rejects.toThrow(/Could not resolve to a ProjectV2/);
  });

  it("setStatus looks up the field and edits the item; an unknown status is refused before gh", async () => {
    const gh = boardWorld();
    const { x, fake } = runs(gh);
    await b.setStatus(x, "PVTI_acme/shop#2", "Doing");
    expect(gh.posted.statuses).toEqual([{ url: TASK, itemId: "PVTI_acme/shop#2", status: "Doing" }]);
    expect(fake.calls.map((c) => c.args.slice(0, 2).join(" "))).toEqual(["api graphql", "project item-edit"]);
    await expect(b.setStatus(x, "PVTI_acme/shop#2", "Shipped")).rejects.toThrow(/not an option/);
    // Recorded only: the board still says Todo until the test moves it.
    expect(gh.issue(TASK).get().status).toBe("Todo");
    gh.issue(TASK).set({ status: "Done" });
    expect((await readBoard(x, b.config)).find((t) => t.url === TASK)?.status).toBe("Done");
  });

  it("comment, setBody and read", async () => {
    const gh = boardWorld();
    const { x } = runs(gh);
    await b.comment(x, TASK, "started");
    await b.setBody(x, TASK, "new body");
    expect(gh.posted.comments).toEqual([{ url: TASK, body: "started" }]);
    expect(gh.posted.bodies).toEqual([{ url: TASK, body: "new body" }]);
    expect(await b.read(x, EPIC)).toEqual({ title: "Search", body: "the epic", state: "OPEN", url: EPIC, comments: [{ author: "dev", body: "go", createdAt: "2026-02-01T00:00:00Z" }] });
    await expect(b.read(x, "https://github.com/acme/shop/issues/99")).rejects.toThrow(/Could not resolve/);
  });

  it("children reads sub-issues with their item on this board", async () => {
    const { x } = runs(boardWorld());
    expect(await b.children(x, EPIC)).toEqual([
      { id: "I_acme/shop#2", url: TASK, title: "Index", state: "open", labels: ["ready"], subIssues: { total: 0, completed: 0 }, blockedBy: 1, itemId: "PVTI_acme/shop#2", status: "Todo" },
      { id: "I_acme/shop#3", url: DONE, title: "Schema", state: "closed", labels: [], subIssues: { total: 0, completed: 0 }, blockedBy: 0, itemId: null, status: null },
    ]);
  });

  it("createSubIssue and add: a new issue, linked to its parent, put on the board", async () => {
    const gh = boardWorld();
    const { x } = runs(gh);
    const url = await b.createSubIssue(x, EPIC, { title: "Ranking", body: "rank results" });
    expect(url).toBe("https://github.com/acme/shop/issues/4");
    expect(gh.posted.issues).toEqual([{ url, repo: "acme/shop", title: "Ranking", body: "rank results" }]);
    expect(gh.posted.subIssues).toEqual([{ parent: EPIC, child: url }]);
    expect(await b.add(x, "I_acme/shop#4")).toBe("PVTI_acme/shop#4");
    // Adding one already on the board returns its item and posts nothing.
    expect(await b.add(x, "I_acme/shop#2")).toBe("PVTI_acme/shop#2");
    expect(gh.posted.added).toEqual([{ url, itemId: "PVTI_acme/shop#4" }]);
  });

  it("gh issue list, as the github-issues job asks it", () => {
    const gh = boardWorld();
    const out = gh.exec("gh", ["issue", "list", "-R", "acme/shop", "--state", "open", "--limit", "200", "--json", "number,title,url,state,updatedAt,labels", "--search", "label:ready"]);
    expect(JSON.parse(out?.stdout ?? "")).toEqual([{ number: 2, title: "Index", url: TASK, state: "OPEN", updatedAt: "2026-01-01T00:00:00Z", labels: [{ name: "ready" }] }]);
  });
});

describe("githubWorld's edges", () => {
  it("answers only what it knows: unknown commands go to the fallback or stay unanswered", () => {
    const gh = githubWorld({ prs: [{ url: PR }], fallback: commands({ "git push": {} }) });
    expect(gh.exec("gh", ["run", "rerun", "1"])).toBeUndefined();
    expect(gh.exec("git", ["push"])).toEqual({});
    expect(gh.exec("gh", ["pr", "view", PR, "--json", "url,nonsense"])).toMatchObject({ code: 1, stderr: 'Unknown JSON field: "nonsense"\n' });
    expect(gh.exec("gh", ["pr", "view", "https://github.com/acme/shop/pull/70", "--json", "url"])).toMatchObject({ code: 1 });
    expect(() => gh.pr("https://github.com/acme/shop/pull/70")).toThrow(/no PR/);
  });

  it("refuses an inconsistent declaration", () => {
    expect(() => githubWorld({ issues: [{ url: EPIC, subIssues: [TASK] }] })).toThrow(/not declared/);
    expect(() => githubWorld({ issues: [{ url: EPIC }], project: { owner: "acme", number: 1, statuses: ["Todo"], items: [{ issue: EPIC, status: "Doing" }] } })).toThrow(/not one of/);
  });

  it('writes: "apply" changes the world, for stories; fresh() starts over from the world as it is', async () => {
    const gh = githubWorld({ prs: [{ url: PR }], writes: "apply", viewer: "bot" });
    const { x } = runs(gh);
    await pulls.comment(x, PR, "merging");
    await pulls.merge(x, PR, "merge");
    expect((await pulls.view(x, PR)).state).toBe("merged");
    await expect(pulls.merge(x, PR, "merge")).rejects.toThrow(/already merged/);
    expect(gh.pr(PR).get().comments).toMatchObject([{ author: "bot", body: "merging" }]);
    const next = gh.fresh();
    expect(next.posted.merges).toEqual([]);
    expect(next.pr(PR).get().state).toBe("merged");
    next.pr(PR).set({ state: "open" });
    expect(gh.pr(PR).get().state).toBe("merged");
  });
});

describe("githubWorld from a checkout: the default repo, gh repo view, gh api, reruns", () => {
  it("commands without -R use the world's repo; without one they are not answered", () => {
    const gh = githubWorld({ repo: "acme/shop", prs: [{ url: PR, branch: "feat" }], issues: [{ url: TASK, labels: ["ready"] }] });
    expect(gh.exec("gh", ["pr", "list", "--head", "feat", "--state", "open", "--json", "url", "-q", ".[0].url"])?.stdout).toBe(`${PR}\n`);
    expect(JSON.parse(gh.exec("gh", ["issue", "list", "--label", "ready", "--json", "url"])?.stdout ?? "")).toEqual([{ url: TASK }]);
    expect(gh.exec("gh", ["pr", "create", "--base", "main", "--head", "fix", "--title", "T", "--body-file", "-"], "B")?.stdout).toBe("https://github.com/acme/shop/pull/8\n");
    expect(gh.exec("gh", ["issue", "create", "--title", "New", "--body-file", "-"], "b")?.stdout).toBe("https://github.com/acme/shop/issues/9\n");
    expect(githubWorld({ prs: [{ url: PR }] }).exec("gh", ["pr", "list", "--json", "url"])).toBeUndefined();
  });

  it("gh repo view answers the default branch and the name, for declared and derived repos", () => {
    const gh = githubWorld({ repo: "acme/shop", repos: { "acme/docs": { defaultBranch: "trunk" } }, prs: [{ url: "https://github.com/acme/api/pull/1" }] });
    expect(gh.exec("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])?.stdout).toBe("acme/shop\n");
    expect(gh.exec("gh", ["repo", "view", "acme/docs", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"])?.stdout).toBe("trunk\n");
    expect(JSON.parse(gh.exec("gh", ["repo", "view", "acme/api", "--json", "defaultBranchRef,nameWithOwner"])?.stdout ?? "")).toEqual({ defaultBranchRef: { name: "main" }, nameWithOwner: "acme/api" });
    expect(gh.exec("gh", ["repo", "view", "acme/nope", "--json", "nameWithOwner"])).toMatchObject({ code: 1 });
    expect(gh.exec("gh", ["repo", "view", "--json", "visibility"])).toMatchObject({ code: 1, stderr: 'Unknown JSON field: "visibility"\n' });
  });

  it("gh api: who is logged in, and whether a number is a PR", () => {
    const gh = githubWorld({ viewer: "bot", prs: [{ url: PR }], issues: [{ url: TASK }] });
    expect(gh.exec("gh", ["api", "user", "--jq", ".login"])?.stdout).toBe("bot\n");
    expect(gh.exec("gh", ["api", "repos/acme/shop/issues/7", "--jq", ".pull_request != null"])?.stdout).toBe("true\n");
    expect(gh.exec("gh", ["api", "repos/acme/shop/issues/2", "--jq", ".pull_request != null"])?.stdout).toBe("false\n");
    expect(gh.exec("gh", ["api", "repos/acme/shop/issues/99", "--jq", ".pull_request != null"])).toMatchObject({ code: 1 });
    expect(gh.exec("gh", ["api", "repos/acme/shop/pulls"])).toBeUndefined();
  });

  it("gh run rerun is recorded", () => {
    const gh = githubWorld({ prs: [{ url: PR }] });
    expect(gh.exec("gh", ["run", "rerun", "123", "--failed", "--repo", "acme/shop"])?.code).toBe(0);
    expect(gh.posted.reruns).toEqual([{ run: "123", repo: "acme/shop", failed: true }]);
    gh.refuse("run rerun", "run 124 cannot be rerun");
    expect(gh.exec("gh", ["run", "rerun", "124", "--repo", "acme/shop"])?.code).toBe(1);
    expect(gh.posted.reruns).toHaveLength(1);
  });
});

describe("githubWorld pushes", () => {
  it("a push moves the branch's open PR to the head, with the checks CI gives it", async () => {
    const gh = githubWorld({ prs: [{ url: PR, branch: "feat", head: "h1" }] });
    const { x } = runs(gh);
    expect(gh.push("feat", "h2")).toBe(PR);
    expect(await pulls.view(x, PR)).toMatchObject({ head: "h2", checks: "pending" });
    gh.push("feat", "h3", { checks: "failure", diff: "diff --git a/y b/y" });
    expect(await pulls.view(x, PR)).toMatchObject({ head: "h3", checks: "failure" });
    expect(gh.pr(PR).get().diff).toBe("diff --git a/y b/y");
    // A branch without a PR, and no repo to say where it went.
    expect(() => gh.push("other", "o1")).toThrow(/say which repository/);
    expect(gh.push("other", "o1", { repo: "acme/shop" })).toBeUndefined();
  });

  it("a PR opened after a push starts at the pushed head; one never pushed at <branch>-head, with the world's ci", () => {
    const gh = githubWorld({ repo: "acme/shop", writes: "apply", ci: "success" });
    const create = (branch: string) => gh.exec("gh", ["pr", "create", "--base", "main", "--head", branch, "--title", "T", "--body-file", "-"], "B")?.stdout?.trim() ?? "";
    gh.push("fix", "f1", { checks: "failure", diff: "d" });
    expect(gh.pr(create("fix")).get()).toMatchObject({ head: "f1", checks: "failure", diff: "d", author: "me" });
    expect(gh.pr(create("other")).get()).toMatchObject({ head: "other-head", checks: "success" });
  });

  it("with lag, reads of the head still show the one before, as many times as asked", async () => {
    const gh = githubWorld({ prs: [{ url: PR, branch: "feat", head: "h1", checks: "success" }] });
    const { x } = runs(gh);
    gh.push("feat", "h2", { lag: 2 });
    expect(gh.pr(PR).lag()).toBe(2);
    // A read that does not ask for the head does not count.
    expect(gh.exec("gh", ["pr", "view", PR, "--json", "title"])?.code).toBe(0);
    expect(await pulls.view(x, PR)).toMatchObject({ head: "h1", checks: "success" });
    expect(gh.exec("gh", ["pr", "list", "-R", "acme/shop", "--json", "headRefOid", "-q", ".[0].headRefOid"])?.stdout).toBe("h1\n");
    expect(gh.pr(PR).lag()).toBe(0);
    expect(await pulls.view(x, PR)).toMatchObject({ head: "h2", checks: "pending" });
    expect(gh.pr(PR).get().head).toBe("h2");
  });
});

describe("githubWorld builds the pollers' events", () => {
  it("ticketEvent: the board item as readBoard sees it", async () => {
    const gh = boardWorld();
    const ev = gh.ticketEvent(TASK, "status", { previousStatus: "Todo" });
    const { x } = runs(gh);
    const seen = (await readBoard(x, board({ owner: "acme", number: 4 }).config)).find((t) => t.url === TASK);
    expect(ev).toMatchObject({ ...seen, updatedAt: expect.any(String) as string, project: "acme/4", change: "status", previousStatus: "Todo" });
    expect(ticketTopic.schema.parse(ev)).toBeTruthy();
    expect(() => githubWorld({ issues: [{ url: TASK }] }).ticketEvent(TASK, "appeared")).toThrow(/no project/);
  });

  it("prEvent: the PR's state, and for checks its head and what failed", () => {
    const gh = githubWorld({ prs: [{ url: PR, title: "Add search", head: "h4", checks: [{ name: "lint", result: "success" }, { name: "tests", result: "failure" }] }] });
    expect(gh.prEvent(PR, "checks")).toMatchObject({ repo: "acme/shop", number: 7, title: "Add search", state: "open", change: "checks", checks: "failure", head: "h4", failing: ["tests"] });
    expect(gh.prEvent(PR, "comment", { author: "ana", body: "Nice." })).toMatchObject({ change: "comment", author: "ana", body: "Nice.", checks: "", head: "" });
    expect(gh.prEvent(PR, "merged").state).toBe("merged");
    expect(prTopic.schema.parse(gh.prEvent(PR, "review"))).toBeTruthy();
  });
});

describe("githubWorld in a workflow suite", () => {
  // pr-gate asks `gh pr view <url> --json state,headRefOid,statusCheckRollup` and runs `gh pr merge <url> --merge`.
  const URL = "https://github.com/acme/shop/pull/7";
  const world = (prs: PrSpec[] = [{ url: URL }], refuse: Record<string, string> = {}) => githubWorld({ prs, refuse }).exec;
  const suite = workflowSuite(prGate, {
    cases: {
      checks: [
        { name: "green on the head under review", data: { head: "h1" }, exec: world(), expect: "green" },
        { name: "the first look records the head", exec: world([{ url: URL, head: "h9" }]), expect: { exit: "green", patched: { head: "h9" } } },
        { name: "merged on GitHub", exec: world([{ url: URL, state: "merged" }]), expect: "merged" },
        { name: "closed without merging", exec: world([{ url: URL, state: "closed" }]), expect: "closed" },
        { name: "green on an older head is not green", data: { head: "h2" }, exec: world(), expect: "pending" },
        { name: "checks still running", exec: world([{ url: URL, checks: "pending" }]), expect: "pending" },
        { name: "red with fixes left", data: { fixes: MAX_FIXES - 1 }, exec: world([{ url: URL, checks: "failure" }]), expect: { exit: "red", patched: { failing: "ci" } } },
        { name: "red with the fixes used up", data: { fixes: MAX_FIXES }, exec: world([{ url: URL, checks: [{ name: "tests", result: "failure" }] }]), expect: "stillRed" },
        { name: "gh fails: run the state again", exec: world([{ url: URL }], { "pr view": "HTTP 502" }) },
      ],
      fix: [{ name: "a pushed fix is counted", data: { failing: "tests", fixes: 1 }, answers: { turn: { outcome: "pushed", head: "h2", summary: "s" } }, expect: { exit: "pushed", patched: { head: "h2", fixes: 2 } } }],
      merge: [
        { name: "merges with a merge commit", exec: world(), expect: { exit: "merged", runs: [`gh pr merge ${URL} --merge`] } },
        { name: "a refused merge goes back to you", exec: world([{ url: URL }], { "pr merge": "branch protection" }), expect: { exit: "failed", patched: { note: "branch protection" } } },
        { name: "a conflicting PR cannot be merged", exec: world([{ url: URL, mergeable: "CONFLICTING" }]), expect: "failed" },
      ],
    },
    sampled: { checks: "it polls GitHub: the cases say what GitHub answers", merge: "it calls GitHub: the cases say what GitHub answers" },
  });
  for (const t of suite.tests()) it.skipIf(t.skip !== undefined)(t.name, () => t.run(), 60_000);
});
