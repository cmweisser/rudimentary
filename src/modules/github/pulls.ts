// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { execFile } from "node:child_process";
import { defineJob, defineTopic, z, type ExecResult, type JobContext, type WaitProvider } from "../../sdk/index.ts";

/**
 * Pull requests as events. One `github-pulls` job per repository polls the
 * recently updated PRs with one `gh pr list` and publishes a `github.pr`
 * event for each new review, comment, CI result and state change it sees.
 * A routine waiting on its PR subscribes to the bus; GitHub sees one poll.
 */

export const prEvent = z.object({
  repo: z.string(),
  number: z.number(),
  url: z.string(),
  title: z.string(),
  /**
   * appeared: first time this job saw the PR (nothing before it is replayed).
   * review: a review was submitted. comment: a comment on the PR's conversation.
   * checks: the head commit's combined CI result became success or failure.
   */
  change: z.enum(["appeared", "review", "comment", "checks", "merged", "closed", "reopened"]),
  state: z.enum(["open", "closed", "merged"]),
  /** review and comment: who, what (cut at 4000 characters), when, and the review's state (COMMENTED, APPROVED, …). */
  author: z.string().default(""),
  body: z.string().default(""),
  at: z.string().default(""),
  reviewState: z.string().default(""),
  /** checks: the result, the head commit it is for, and the checks that failed. */
  checks: z.enum(["success", "failure", ""]).default(""),
  head: z.string().default(""),
  failing: z.array(z.string()).default([]),
});
export type PrEvent = z.infer<typeof prEvent>;

export const prTopic = defineTopic({
  name: "github.pr",
  description: "A pull request changed: review, comment, CI result, merged or closed; as seen by a github-pulls job",
  schema: prEvent,
});

const config = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name"),
  /** GitHub search qualifiers added to `sort:updated-desc`, e.g. "author:@me". */
  search: z.string().default(""),
  /** How many of the most recently updated PRs each poll looks at. */
  limit: z.number().int().min(1).max(100).default(30),
});

const author = z.object({ login: z.string() }).nullable().optional();
const ghPr = z.object({
  number: z.number(),
  url: z.string(),
  title: z.string(),
  state: z.string(),
  headRefOid: z.string().default(""),
  reviews: z.array(z.object({ id: z.string(), author, body: z.string().default(""), state: z.string().default(""), submittedAt: z.string().nullable().default("") })).default([]),
  comments: z.array(z.object({ id: z.string(), author, body: z.string().default(""), createdAt: z.string().default("") })).default([]),
  statusCheckRollup: z
    .array(
      z.object({
        name: z.string().optional(),
        context: z.string().optional(),
        status: z.string().optional(),
        conclusion: z.string().nullable().optional(),
        state: z.string().optional(),
      }),
    )
    .nullable()
    .default([]),
});
type GhPr = z.infer<typeof ghPr>;

/** What the job remembers of a PR between polls. */
export type SeenPr = {
  state: "open" | "closed" | "merged";
  reviews: string[];
  comments: string[];
  /** `<head>:<result>` of the last checks event. */
  checks: string;
};
const seenPr = z.object({ state: z.enum(["open", "closed", "merged"]), reviews: z.array(z.string()), comments: z.array(z.string()), checks: z.string() });
type PullsState = { prs: Record<string, SeenPr> };

const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);

/** The head commit's combined CI result: success, failure, pending, or none (no checks). */
export function checksResult(pr: Pick<GhPr, "statusCheckRollup">): { result: "success" | "failure" | "pending" | "none"; failing: string[] } {
  const checks = pr.statusCheckRollup ?? [];
  if (checks.length === 0) return { result: "none", failing: [] };
  const failing = checks.filter((c) => FAILED.has(c.conclusion ?? "") || FAILED.has(c.state ?? "")).map((c) => c.name ?? c.context ?? "?");
  if (failing.length) return { result: "failure", failing };
  // A check with a conclusion is over, whatever its status says: GitHub sometimes leaves a finished job IN_PROGRESS for good.
  const pending = checks.some((c) => (c.status !== undefined && c.status !== "COMPLETED" && !c.conclusion) || c.state === "PENDING" || c.state === "EXPECTED");
  return { result: pending ? "pending" : "success", failing: [] };
}

function stateOf(pr: GhPr): SeenPr["state"] {
  return pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open";
}

/** The events between what the job saw last time and now. Pure, for tests. */
export function diffPr(repo: string, before: SeenPr | undefined, pr: GhPr): { events: PrEvent[]; seen: SeenPr } {
  const state = stateOf(pr);
  const { result, failing } = checksResult(pr);
  const checks = result === "success" || result === "failure" ? `${pr.headRefOid}:${result}` : (before?.checks ?? "");
  const seen: SeenPr = { state, reviews: pr.reviews.map((r) => r.id), comments: pr.comments.map((c) => c.id), checks };
  const base = { repo, number: pr.number, url: pr.url, title: pr.title, state, author: "", body: "", at: "", reviewState: "", checks: "" as const, head: "", failing: [] };
  if (!before) return { events: [{ ...base, change: "appeared" }], seen };
  const events: PrEvent[] = [];
  for (const r of pr.reviews) {
    if (before.reviews.includes(r.id) || r.state === "PENDING") continue;
    events.push({ ...base, change: "review", author: r.author?.login ?? "", body: r.body.slice(0, 4000), at: r.submittedAt ?? "", reviewState: r.state });
  }
  for (const c of pr.comments) {
    if (before.comments.includes(c.id)) continue;
    events.push({ ...base, change: "comment", author: c.author?.login ?? "", body: c.body.slice(0, 4000), at: c.createdAt });
  }
  if (checks !== before.checks && (result === "success" || result === "failure")) {
    events.push({ ...base, change: "checks", checks: result, head: pr.headRefOid, failing });
  }
  if (state !== before.state) events.push({ ...base, change: state === "open" ? "reopened" : state });
  return { events, seen };
}

export const githubPulls = defineJob({
  name: "github-pulls",
  description: "Poll a repository's recently updated pull requests with gh and publish github.pr events for reviews, comments, CI results and merges",
  config,
  emits: [prTopic.name],
  async run(ctx: JobContext<PullsState>, c) {
    const fields = "number,url,title,state,headRefOid,reviews,comments,statusCheckRollup";
    const search = `sort:updated-desc ${c.search}`.trim();
    const res = await ctx.exec("gh", ["pr", "list", "--repo", c.repo, "--state", "all", "--limit", String(c.limit), "--search", search, "--json", fields]);
    if (res.code !== 0) throw new Error(`gh pr list failed (${String(res.code)}): ${res.stderr.trim()}`);
    const prs = z.array(ghPr).parse(JSON.parse(res.stdout));
    const before = ctx.state?.prs ?? {};
    const now = new Map<string, SeenPr>(Object.entries(before));
    let count = 0;
    for (const pr of prs) {
      const { events, seen } = diffPr(c.repo, before[pr.url], pr);
      // The first poll only learns what is there; it does not announce every open PR.
      if (ctx.state !== undefined) for (const e of events) ctx.publish(prTopic, e);
      count += ctx.state === undefined ? 0 : events.length;
      now.set(pr.url, seen);
    }
    // Forget PRs that are finished and dropped out of the window, so state stays small.
    const visible = new Set(prs.map((p) => p.url));
    for (const [url, s] of now) if (!visible.has(url) && s.state !== "open") now.delete(url);
    ctx.setState({ prs: Object.fromEntries(now) });
    if (count) ctx.log(`${c.repo}: ${String(count)} PR change(s)`);
  },
});

/* ------------------------------------------------------------------ writes */

interface Runs {
  exec(command: string, args: string[], options?: { cwd?: string; input?: string }): Promise<ExecResult>;
}

async function gh(x: Runs, args: string[], input?: string): Promise<string> {
  const res = await x.exec("gh", args, input === undefined ? {} : { input });
  if (res.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${String(res.code)}): ${res.stderr.trim() || res.stdout.trim()}`);
  return res.stdout;
}

/** A type, not an interface, so a step can return it (it is JSON). */
export type PrView = {
  url: string;
  title: string;
  /** The head commit. */
  head: string;
  state: "open" | "closed" | "merged";
  checks: "success" | "failure" | "pending" | "none";
  failing: string[];
  mergeable: string;
};

/** Reads and writes a workflow does on a PR. Each is one `gh` call; wrap them in `ctx.step`. */
export const pulls = {
  async view(x: Runs, url: string): Promise<PrView> {
    const raw = JSON.parse(await gh(x, ["pr", "view", url, "--json", "url,title,state,headRefOid,statusCheckRollup,mergeable"])) as unknown;
    const v = ghPr.pick({ url: true, title: true, state: true, headRefOid: true, statusCheckRollup: true }).extend({ mergeable: z.string().default("") }).parse(raw);
    const { result, failing } = checksResult(v);
    const state = v.state === "MERGED" ? "merged" : v.state === "CLOSED" ? "closed" : "open";
    return { url: v.url, title: v.title, head: v.headRefOid, state, checks: result, failing, mergeable: v.mergeable };
  },
  async merge(x: Runs, url: string, method: "merge" | "squash" | "rebase"): Promise<null> {
    await gh(x, ["pr", "merge", url, `--${method}`]);
    return null;
  },
  /**
   * The PR's changes as one unified diff (`gh pr diff`), for `ctx.wait.review({ format: "diff" })`.
   * `truncated` when it has more than `maxLines` lines; `diff` then stops at the last whole file that fits.
   */
  async diff(x: Runs, url: string, opts: { maxLines?: number } = {}): Promise<{ diff: string; files: number; truncated: boolean }> {
    const max = opts.maxLines ?? 6000;
    const text = (await gh(x, ["pr", "diff", url, "--color", "never"])).replace(/\n$/, "");
    const starts = [...text.matchAll(/^diff --git /gm)].map((m) => m.index);
    const lines = text.split("\n");
    if (lines.length <= max) return { diff: text, files: starts.length, truncated: false };
    // Cut at a file boundary, so no file is shown half.
    const cutAt = lines.slice(0, max).join("\n").length;
    const keep = starts.filter((i) => i <= cutAt);
    const end = keep.length > 1 ? (starts[keep.length - 1] ?? 0) : cutAt;
    return { diff: text.slice(0, end).replace(/\n$/, ""), files: Math.max(keep.length - 1, 1), truncated: true };
  },
  async comment(x: Runs, url: string, body: string): Promise<null> {
    await gh(x, ["pr", "comment", url, "--body-file", "-"], body);
    return null;
  },
};

/** What an agent writes on a PR carries this, so its own replies are not taken for feedback. */
export const OWN_MARKER = "<!-- rudimentary -->";

const PR_FIELDS = "number,url,title,state,headRefOid,reviews,comments,statusCheckRollup";

/** owner/name of a PR URL. */
export function repoOf(url: string): string {
  const m = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/.exec(url);
  if (!m?.[1]) throw new Error(`not a GitHub PR URL: ${url}`);
  return m[1];
}

async function readPr(x: Runs, url: string): Promise<GhPr> {
  return ghPr.parse(JSON.parse(await gh(x, ["pr", "view", url, "--json", PR_FIELDS])));
}

/** The PR as it is now, and what the `github.pr-activity` wait compares against. */
export async function prSnapshot(x: Runs, url: string): Promise<{ seen: SeenPr; checks: PrView["checks"]; state: SeenPr["state"] }> {
  const pr = await readPr(x, url);
  const { seen } = diffPr(repoOf(url), undefined, pr);
  return { seen, checks: checksResult(pr).result, state: seen.state };
}

export const prActivitySpec = z.object({
  url: z.string(),
  seen: seenPr,
  /** ISO time: reviews and comments from before it are not news (e.g. written during the agent's last turn). */
  after: z.string().default(""),
});
export type PrActivitySpec = z.infer<typeof prActivitySpec>;
export type PrActivity = { events: PrEvent[]; seen: SeenPr };

/** Reviews and comments that are not the agent's own and not older than `after`; CI results; state changes. Pure, for tests. */
export function newActivity(spec: PrActivitySpec, events: PrEvent[]): PrEvent[] {
  return events.filter((e) => {
    if (e.change === "appeared") return false;
    if (e.change === "review" || e.change === "comment") {
      if (e.body.includes(OWN_MARKER)) return false;
      if (spec.after && e.at && Date.parse(e.at) < Date.parse(spec.after)) return false;
    }
    return true;
  });
}

const nodeRuns: Runs = {
  exec: (command, args, options) =>
    new Promise((resolve) => {
      const child = execFile(command, args, { cwd: options?.cwd, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, stdout, stderr });
      });
      if (options?.input !== undefined) child.stdin?.end(options.input);
    }),
};

/**
 * `ctx.wait.custom("github.pr-activity", { url, seen, after })` resolves with a
 * `PrActivity` when the PR has news since `seen` (one `gh pr view` per poll):
 * a review or comment that is not the agent's, a CI result, merged or closed.
 * Get `seen` from `prSnapshot`. No poller job needed, so it works for any repo.
 */
export function prActivity(x: Runs = nodeRuns, intervalMs = 60_000): WaitProvider {
  return {
    kind: "github.pr-activity",
    intervalMs,
    async check(raw) {
      const spec = prActivitySpec.parse(raw);
      const pr = await readPr(x, spec.url);
      const { events, seen } = diffPr(repoOf(spec.url), spec.seen, pr);
      const news = newActivity(spec, events);
      if (news.length === 0) return { done: false, progress: { checks: checksResult(pr).result, state: seen.state } };
      const result: PrActivity = { events: news, seen };
      return { done: true, result };
    },
  };
}
