// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { defineJob, defineModule, defineTopic, z, type JobContext } from "../../sdk/index.ts";
import { jira, type JiraAuth } from "./client.ts";

export * from "./client.ts";

/**
 * Jira issues as events. One `jira-issues` job per query polls the REST API
 * and publishes a `jira.issue` event for each change it sees: a new issue,
 * a status change, an edit, or an issue that dropped out of the query.
 */

export const jiraIssueEvent = z.object({
  site: z.string(),
  key: z.string(),
  url: z.string(),
  summary: z.string(),
  type: z.string(),
  status: z.string(),
  /** new, indeterminate or done: Jira's status categories, the same across projects. */
  statusCategory: z.string(),
  previousStatus: z.string().default(""),
  assignee: z.string(),
  labels: z.array(z.string()),
  updated: z.string(),
  /** appeared: first seen (not on the job's first poll). gone: no longer matches the query. */
  change: z.enum(["appeared", "status", "updated", "gone"]),
});
export type JiraIssueEvent = z.infer<typeof jiraIssueEvent>;

export const jiraIssueTopic = defineTopic({
  name: "jira.issue",
  description: "A Jira issue changed, as seen by a jira-issues job",
  schema: jiraIssueEvent,
});

const config = z.object({
  site: z.string().min(1),
  jql: z.string().min(1),
  limit: z.number().int().min(1).max(1000).default(100),
});

type Seen = Omit<JiraIssueEvent, "change" | "previousStatus" | "site">;
type State = { issues: Record<string, Seen> };

export const jiraIssues = defineJob({
  name: "jira-issues",
  description: "Poll a Jira query through the REST API and publish jira.issue events for new issues, status changes and edits",
  config,
  emits: [jiraIssueTopic.name],
  async run(ctx: JobContext<State>, c) {
    const auth: JiraAuth = { site: c.site };
    const found = await jira(auth).search(c.jql, c.limit);
    const before = ctx.state?.issues ?? {};
    const now: Record<string, Seen> = {};
    let count = 0;
    const emit = (e: JiraIssueEvent) => {
      count++;
      ctx.publish(jiraIssueTopic, e);
    };
    for (const i of found) {
      const seen: Seen = { key: i.key, url: i.url, summary: i.summary, type: i.type, status: i.status, statusCategory: i.statusCategory, assignee: i.assignee, labels: i.labels, updated: i.updated };
      now[i.key] = seen;
      // The first poll only learns what is there.
      if (ctx.state === undefined) continue;
      const b = before[i.key];
      const base = { ...seen, site: c.site, previousStatus: b?.status ?? "" };
      if (!b) emit({ ...base, change: "appeared" });
      else if (b.status !== seen.status) emit({ ...base, change: "status" });
      else if (b.updated !== seen.updated) emit({ ...base, change: "updated" });
    }
    if (ctx.state !== undefined) {
      for (const [key, b] of Object.entries(before)) if (!now[key]) emit({ ...b, site: c.site, previousStatus: b.status, change: "gone" });
    }
    ctx.setState({ issues: now });
    if (count) ctx.log(`${String(count)} Jira change(s)`);
  },
});

export default defineModule({ name: "jira", topics: [jiraIssueTopic], jobs: [jiraIssues] });
