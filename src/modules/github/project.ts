// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { defineJob, defineTopic, z, type ExecResult, type JobContext } from "../../sdk/index.ts";

/**
 * GitHub Projects (v2) boards as events, and the few writes a workflow needs.
 *
 * The `github-project` job reads a whole board with one paginated GraphQL
 * query per poll and publishes a `github.ticket` event for every change it
 * sees: a ticket appeared, moved to another status, was edited, closed,
 * reopened, or left the board. Triggers and workflow handlers match on
 * those, so fifty routines watching tickets cost one poll.
 *
 * Writes go through `githubProject(config)`, whose methods take anything with
 * an `exec` (a state's `ctx`, a job's context). Wrap them in `ctx.step` so a
 * replay does not repeat them.
 */

export const ticketEvent = z.object({
  /** owner/number of the board. */
  project: z.string(),
  itemId: z.string(),
  url: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  status: z.string().nullable(),
  previousStatus: z.string().nullable(),
  labels: z.array(z.string()),
  parent: z.string().nullable(),
  subIssues: z.object({ total: z.number(), completed: z.number() }),
  /** Open issues blocking this one. */
  blockedBy: z.number(),
  /**
   * appeared: first seen on the board (open tickets only). status: moved to another status.
   * edited: title, body, labels or comments changed. gone: removed from the board.
   * present: nothing changed, but its status is one the job re-announces every
   * poll (`present` in its config), so triggers converge on the board as it is.
   */
  change: z.enum(["appeared", "status", "edited", "closed", "reopened", "gone", "present"]),
  updatedAt: z.string(),
});
export type TicketEvent = z.infer<typeof ticketEvent>;

export const ticketTopic = defineTopic({
  name: "github.ticket",
  description: "A ticket on a GitHub Projects board changed, as seen by a github-project job",
  schema: ticketEvent,
});

export const boardConfig = z.object({
  owner: z.string().min(1),
  number: z.number().int().positive(),
  ownerType: z.enum(["user", "organization"]).default("user"),
  /** The single-select field that holds the status. */
  statusField: z.string().default("Status"),
  maxItems: z.number().int().positive().default(2000),
  /**
   * Statuses whose open tickets are announced on every poll (change
   * "present") when nothing else changed: a level signal, so a routine missed
   * while triggers were off, or one that ended, is started again by its
   * trigger (deduplicated by key) without anyone moving the card.
   */
  present: z.array(z.string()).default([]),
});
export type BoardConfig = z.infer<typeof boardConfig>;
export type BoardConfigInput = z.input<typeof boardConfig>;

interface Runs {
  exec(command: string, args: string[], options?: { cwd?: string; input?: string }): Promise<ExecResult>;
}

async function gh(x: Runs, args: string[], input?: string): Promise<string> {
  const res = await x.exec("gh", args, input === undefined ? {} : { input });
  if (res.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${String(res.code)}): ${res.stderr.trim() || res.stdout.trim()}`);
  return res.stdout;
}

async function graphql(x: Runs, query: string, vars: Record<string, string | number | null>): Promise<unknown> {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) if (v !== null) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${String(v)}`);
  return JSON.parse(await gh(x, args)) as unknown;
}

const ITEMS_QUERY = (ownerType: string) => `
query($login: String!, $number: Int!, $field: String!, $cursor: String) {
  owner: ${ownerType}(login: $login) {
    projectV2(number: $number) {
      items(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
          content {
            __typename
            ... on Issue {
              number title url state updatedAt
              repository { nameWithOwner }
              labels(first: 30) { nodes { name } }
              parent { url }
              subIssuesSummary { total completed }
              issueDependenciesSummary { blockedBy }
            }
          }
        }
      }
    }
  }
}`;

const itemsResponse = z.object({
  data: z.object({
    owner: z.object({
      projectV2: z.object({
        items: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          nodes: z.array(
            z.object({
              id: z.string(),
              fieldValueByName: z.object({ name: z.string().optional() }).nullable(),
              content: z
                .object({
                  __typename: z.string(),
                  number: z.number().optional(),
                  title: z.string().optional(),
                  url: z.string().optional(),
                  state: z.string().optional(),
                  updatedAt: z.string().optional(),
                  repository: z.object({ nameWithOwner: z.string() }).optional(),
                  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }).optional(),
                  parent: z.object({ url: z.string() }).nullable().optional(),
                  subIssuesSummary: z.object({ total: z.number(), completed: z.number() }).optional(),
                  issueDependenciesSummary: z.object({ blockedBy: z.number() }).optional(),
                })
                .nullable(),
            }),
          ),
        }),
      }),
    }),
  }),
});

/** A ticket as the job stores it between polls. */
export type Ticket = Omit<TicketEvent, "change" | "previousStatus" | "project">;

export async function readBoard(x: Runs, c: BoardConfig): Promise<Ticket[]> {
  const out: Ticket[] = [];
  let cursor: string | null = null;
  for (;;) {
    const raw = await graphql(x, ITEMS_QUERY(c.ownerType), { login: c.owner, number: c.number, field: c.statusField, cursor });
    const page = itemsResponse.parse(raw).data.owner.projectV2.items;
    for (const n of page.nodes) {
      const i = n.content;
      if (i?.__typename !== "Issue" || i.number === undefined || !i.url || !i.repository) continue;
      out.push({
        itemId: n.id,
        url: i.url,
        repo: i.repository.nameWithOwner,
        number: i.number,
        title: i.title ?? "",
        state: i.state === "CLOSED" ? "closed" : "open",
        status: n.fieldValueByName?.name ?? null,
        labels: i.labels?.nodes.map((l) => l.name) ?? [],
        parent: i.parent?.url ?? null,
        subIssues: i.subIssuesSummary ?? { total: 0, completed: 0 },
        blockedBy: i.issueDependenciesSummary?.blockedBy ?? 0,
        updatedAt: i.updatedAt ?? "",
      });
    }
    if (!page.pageInfo.hasNextPage || out.length >= c.maxItems) return out;
    cursor = page.pageInfo.endCursor;
  }
}

/** What changed between two polls, as events (pure; exported for tests). */
export function diffBoard(project: string, before: Record<string, Ticket> | undefined, now: Ticket[], present: string[] = []): TicketEvent[] {
  const events: TicketEvent[] = [];
  const seen = new Set<string>();
  const ev = (t: Ticket, change: TicketEvent["change"], previousStatus: string | null): TicketEvent => ({ ...t, project, change, previousStatus });
  for (const t of now) {
    seen.add(t.url);
    const prev = before?.[t.url];
    if (!prev) {
      if (t.state === "open") events.push(ev(t, "appeared", null));
      continue;
    }
    if (prev.state !== t.state) events.push(ev(t, t.state === "closed" ? "closed" : "reopened", prev.status));
    else if (prev.status !== t.status) events.push(ev(t, "status", prev.status));
    else if (prev.updatedAt !== t.updatedAt || prev.title !== t.title || prev.blockedBy !== t.blockedBy || prev.subIssues.completed !== t.subIssues.completed) {
      events.push(ev(t, "edited", prev.status));
    } else if (t.state === "open" && t.status !== null && present.includes(t.status)) {
      events.push(ev(t, "present", prev.status));
    }
  }
  for (const [url, prev] of Object.entries(before ?? {})) if (!seen.has(url)) events.push(ev(prev, "gone", prev.status));
  return events;
}

type BoardState = { tickets: Record<string, Ticket> };

export const githubProject = defineJob({
  name: "github-project",
  description: "Poll a GitHub Projects board with gh and publish github.ticket events for changes",
  config: boardConfig,
  emits: [ticketTopic.name],
  async run(ctx: JobContext<BoardState>, c) {
    const tickets = await readBoard(ctx, c);
    const project = `${c.owner}/${String(c.number)}`;
    const events = diffBoard(project, ctx.state?.tickets, tickets, c.present);
    for (const e of events) ctx.publish(ticketTopic, e);
    ctx.setState({ tickets: Object.fromEntries(tickets.map((t) => [t.url, t])) });
    const changes = events.filter((e) => e.change !== "present").length;
    if (changes) ctx.log(`${project}: ${String(changes)} change(s)`);
  },
});

/* ------------------------------------------------------------------ writes */

const FIELD_QUERY = (ownerType: string) => `
query($login: String!, $number: Int!, $field: String!) {
  owner: ${ownerType}(login: $login) {
    projectV2(number: $number) {
      id
      field(name: $field) { ... on ProjectV2SingleSelectField { id options { id name } } }
    }
  }
}`;

const fieldResponse = z.object({
  data: z.object({
    owner: z.object({
      projectV2: z.object({
        id: z.string(),
        field: z.object({ id: z.string(), options: z.array(z.object({ id: z.string(), name: z.string() })) }).nullable(),
      }),
    }),
  }),
});

export interface TicketView {
  title: string;
  body: string;
  state: string;
  url: string;
  comments: { author: string; body: string; createdAt: string }[];
}

const ticketView = z.object({
  title: z.string(),
  body: z.string(),
  state: z.string(),
  url: z.string(),
  comments: z.array(z.object({ author: z.object({ login: z.string() }).nullable(), body: z.string(), createdAt: z.string() })),
});

const CHILDREN_QUERY = `
query($url: URI!, $field: String!) {
  resource(url: $url) {
    ... on Issue {
      id
      subIssues(first: 100) {
        nodes {
          id url title state
          labels(first: 30) { nodes { name } }
          subIssuesSummary { total completed }
          issueDependenciesSummary { blockedBy }
          projectItems(first: 20) {
            nodes {
              id
              project { id }
              fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
            }
          }
        }
      }
    }
  }
}`;

const childrenResponse = z.object({
  data: z.object({
    resource: z
      .object({
        id: z.string().optional(),
        subIssues: z
          .object({
            nodes: z.array(
              z.object({
                id: z.string(),
                url: z.string(),
                title: z.string(),
                state: z.string(),
                labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
                subIssuesSummary: z.object({ total: z.number(), completed: z.number() }),
                issueDependenciesSummary: z.object({ blockedBy: z.number() }),
                projectItems: z.object({
                  nodes: z.array(z.object({ id: z.string(), project: z.object({ id: z.string() }), fieldValueByName: z.object({ name: z.string().optional() }).nullable() })),
                }),
              }),
            ),
          })
          .optional(),
      })
      .nullable(),
  }),
});

/** A sub-issue as its parent's workflow sees it: live from GitHub, with its item on this board if it has one. */
export interface Child {
  /** GraphQL node id of the issue. */
  id: string;
  url: string;
  title: string;
  state: "open" | "closed";
  labels: string[];
  subIssues: { total: number; completed: number };
  blockedBy: number;
  /** Its item on this board, null when it is not on the board. */
  itemId: string | null;
  status: string | null;
}

const nodeId = (x: Runs, url: string) =>
  graphql(x, `query($url: URI!) { resource(url: $url) { ... on Issue { id } } }`, { url }).then((raw) => {
    const id = z.object({ data: z.object({ resource: z.object({ id: z.string() }).nullable() }) }).parse(raw).data.resource?.id;
    if (!id) throw new Error(`${url} is not an issue`);
    return id;
  });

/** The writes a workflow does on a board's tickets. Each call is one `gh` invocation (plus a cached id lookup). */
export function board(input: BoardConfigInput) {
  const config = boardConfig.parse(input);
  let ids: Promise<{ projectId: string; fieldId: string; options: Map<string, string> }> | undefined;
  const lookup = (x: Runs) => {
    ids ??= graphql(x, FIELD_QUERY(config.ownerType), { login: config.owner, number: config.number, field: config.statusField }).then((raw) => {
      const p = fieldResponse.parse(raw).data.owner.projectV2;
      if (!p.field) throw new Error(`board ${config.owner}/${String(config.number)} has no single-select field ${config.statusField}`);
      return { projectId: p.id, fieldId: p.field.id, options: new Map(p.field.options.map((o) => [o.name, o.id])) };
    });
    ids.catch(() => {
      ids = undefined;
    });
    return ids;
  };
  return {
    config,
    project: `${config.owner}/${String(config.number)}`,
    /** Move a ticket (by its board item id) to a status. */
    async setStatus(x: Runs, itemId: string, status: string): Promise<null> {
      const { projectId, fieldId, options } = await lookup(x);
      const option = options.get(status);
      if (!option) throw new Error(`status ${status} is not an option of ${config.statusField} (have: ${[...options.keys()].join(", ")})`);
      await gh(x, ["project", "item-edit", "--id", itemId, "--project-id", projectId, "--field-id", fieldId, "--single-select-option-id", option]);
      return null;
    },
    async comment(x: Runs, url: string, body: string): Promise<null> {
      await gh(x, ["issue", "comment", url, "--body-file", "-"], body);
      return null;
    },
    async setBody(x: Runs, url: string, body: string): Promise<null> {
      await gh(x, ["issue", "edit", url, "--body-file", "-"], body);
      return null;
    },
    /** An issue's sub-issues, read live (not from the last poll), with their status on this board. */
    async children(x: Runs, url: string): Promise<Child[]> {
      const { projectId } = await lookup(x);
      const raw = await graphql(x, CHILDREN_QUERY, { url, field: config.statusField });
      const nodes = childrenResponse.parse(raw).data.resource?.subIssues?.nodes ?? [];
      return nodes.map((n) => {
        const item = n.projectItems.nodes.find((i) => i.project.id === projectId);
        return {
          id: n.id,
          url: n.url,
          title: n.title,
          state: n.state === "OPEN" ? "open" : "closed",
          labels: n.labels.nodes.map((l) => l.name),
          subIssues: n.subIssuesSummary,
          blockedBy: n.issueDependenciesSummary.blockedBy,
          itemId: item?.id ?? null,
          status: item?.fieldValueByName?.name ?? null,
        };
      });
    },
    /** Put an issue (by its GraphQL node id) on this board; returns its item id. Adding one already there returns its item. */
    async add(x: Runs, contentId: string): Promise<string> {
      const { projectId } = await lookup(x);
      const raw = await graphql(x, `mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`, {
        project: projectId,
        content: contentId,
      });
      return z.object({ data: z.object({ addProjectV2ItemById: z.object({ item: z.object({ id: z.string() }) }) }) }).parse(raw).data.addProjectV2ItemById.item.id;
    },
    /** Create an issue in the parent's repo as its sub-issue; returns the new issue's URL. */
    async createSubIssue(x: Runs, parentUrl: string, issue: { title: string; body: string }): Promise<string> {
      const repo = /github\.com\/([^/]+\/[^/]+)\/issues\//.exec(parentUrl)?.[1];
      if (!repo) throw new Error(`not an issue URL: ${parentUrl}`);
      const url = (await gh(x, ["issue", "create", "--repo", repo, "--title", issue.title, "--body-file", "-"], issue.body)).trim().split("\n").pop() ?? "";
      const [parent, child] = [await nodeId(x, parentUrl), await nodeId(x, url)];
      await graphql(x, `mutation($parent: ID!, $child: ID!) { addSubIssue(input: { issueId: $parent, subIssueId: $child }) { issue { id } } }`, { parent, child });
      return url;
    },
    async read(x: Runs, url: string): Promise<TicketView> {
      const raw = JSON.parse(await gh(x, ["issue", "view", url, "--json", "title,body,state,url,comments"])) as unknown;
      const v = ticketView.parse(raw);
      return { ...v, comments: v.comments.map((c) => ({ author: c.author?.login ?? "", body: c.body, createdAt: c.createdAt })) };
    },
  };
}
export type Board = ReturnType<typeof board>;
