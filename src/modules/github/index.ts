// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { defineJob, defineModule, defineTopic, z, type JobContext } from "../../sdk/index.ts";
import { githubProject, ticketTopic } from "./project.ts";
import { githubPulls, prActivity, prTopic } from "./pulls.ts";

export * from "./project.ts";
export * from "./pulls.ts";

/**
 * GitHub issues as events. One job per repository and filter polls `gh` and
 * publishes a `github.issue` event for each change it sees, so routines and
 * triggers subscribe to the bus instead of each polling GitHub.
 */

export const issueEvent = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["open", "closed"]),
  labels: z.array(z.string()),
  /** appeared: first time this job saw the issue. gone: no longer matches the filter (or closed). */
  change: z.enum(["appeared", "updated", "labeled", "unlabeled", "closed", "reopened", "gone"]),
  added: z.array(z.string()),
  removed: z.array(z.string()),
  updatedAt: z.string(),
});
export type IssueEvent = z.infer<typeof issueEvent>;

export const issueTopic = defineTopic({
  name: "github.issue",
  description: "An issue changed, as seen by a github-issues job",
  schema: issueEvent,
});

const config = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name"),
  /** GitHub search qualifiers, e.g. "label:ready" or "assignee:@me". */
  search: z.string().default(""),
  state: z.enum(["open", "closed", "all"]).default("open"),
  limit: z.number().int().min(1).max(1000).default(200),
});

interface Seen {
  title: string;
  state: "open" | "closed";
  labels: string[];
  updatedAt: string;
  url: string;
}
type State = { issues: Record<string, Seen> };

const ghIssue = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string(),
  updatedAt: z.string(),
  labels: z.array(z.object({ name: z.string() })),
});

export const githubIssues = defineJob({
  name: "github-issues",
  description: "Poll a repository's issues with gh and publish github.issue events for changes",
  config,
  emits: [issueTopic.name],
  async run(ctx: JobContext<State>, c) {
    const args = ["issue", "list", "-R", c.repo, "--state", c.state, "--limit", String(c.limit), "--json", "number,title,url,state,updatedAt,labels"];
    if (c.search) args.push("--search", c.search);
    const res = await ctx.exec("gh", args);
    if (res.code !== 0) throw new Error(`gh issue list failed: ${res.stderr.trim()}`);
    const now = z.array(ghIssue).parse(JSON.parse(res.stdout));
    const prev = ctx.state?.issues ?? {};
    const next: Record<string, Seen> = {};
    for (const i of now) {
      const seen: Seen = {
        title: i.title,
        state: i.state.toLowerCase() === "closed" ? "closed" : "open",
        labels: i.labels.map((l) => l.name).sort(),
        updatedAt: i.updatedAt,
        url: i.url,
      };
      next[String(i.number)] = seen;
      const before = prev[String(i.number)];
      for (const ev of diff(c.repo, i.number, before, seen)) ctx.publish(issueTopic, ev);
    }
    for (const [num, before] of Object.entries(prev)) {
      if (next[num]) continue;
      ctx.publish(issueTopic, { ...base(c.repo, Number(num), before), change: "gone", added: [], removed: [] });
    }
    ctx.setState({ issues: next });
  },
});

function base(repo: string, number: number, s: Seen) {
  return { repo, number, title: s.title, url: s.url, state: s.state, labels: s.labels, updatedAt: s.updatedAt };
}

/** The events one observation produces, compared with the previous one. */
export function diff(repo: string, number: number, before: Seen | undefined, now: Seen): IssueEvent[] {
  const b = base(repo, number, now);
  if (!before) return [{ ...b, change: "appeared", added: now.labels, removed: [] }];
  const out: IssueEvent[] = [];
  const added = now.labels.filter((l) => !before.labels.includes(l));
  const removed = before.labels.filter((l) => !now.labels.includes(l));
  if (before.state !== now.state) out.push({ ...b, change: now.state === "closed" ? "closed" : "reopened", added: [], removed: [] });
  if (added.length) out.push({ ...b, change: "labeled", added, removed: [] });
  if (removed.length) out.push({ ...b, change: "unlabeled", added: [], removed });
  if (out.length === 0 && before.updatedAt !== now.updatedAt) out.push({ ...b, change: "updated", added: [], removed: [] });
  return out;
}

export default defineModule({ name: "github", topics: [issueTopic, ticketTopic, prTopic], jobs: [githubIssues, githubProject, githubPulls], waitProviders: [prActivity()] });
