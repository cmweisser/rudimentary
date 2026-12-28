// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { readFileSync } from "node:fs";
import { z } from "../../sdk/index.ts";

/**
 * Jira Cloud over its REST API (v2: descriptions and comments are wiki
 * markup strings, not ADF). Basic auth with an API token. Every call is one
 * HTTP request; in a workflow, wrap them in `ctx.step`.
 */

export type JiraAuth = {
  /** "nubank.atlassian.net" or "https://nubank.atlassian.net". */
  site: string;
  /** Default: $JIRA_EMAIL. */
  email?: string;
  /** Default: $JIRA_API_TOKEN, else the file named by $JIRA_API_TOKEN_FILE. */
  token?: string;
  /** For tests. Default: the global fetch. */
  fetch?: typeof fetch;
};

export type JiraRef = { key: string; summary: string; status: string; statusCategory: string; type: string };
/** `relation` reads from this issue's side: "is blocked by", "blocks", "relates to", … */
export type JiraLink = JiraRef & { relation: string };
export type JiraComment = { author: string; created: string; body: string };
export type JiraIssue = JiraRef & {
  url: string;
  assignee: string;
  labels: string[];
  components: string[];
  description: string;
  updated: string;
  parent: JiraRef | null;
  subtasks: JiraRef[];
  links: JiraLink[];
  comments: JiraComment[];
};
/** What `search` returns per issue. */
export type JiraFound = JiraRef & { url: string; assignee: string; labels: string[]; updated: string; parent: JiraRef | null; links: JiraLink[] };
export type JiraTransition = { id: string; name: string; to: string; toCategory: string };

const status = z.object({ name: z.string(), statusCategory: z.object({ key: z.string() }).optional() });
const refFields = z.object({
  summary: z.string().default(""),
  status: status.optional(),
  issuetype: z.object({ name: z.string() }).optional(),
});
const ref = z.object({ key: z.string(), fields: refFields.default({ summary: "" }) });
const issueSchema = z.object({
  key: z.string(),
  fields: refFields.extend({
    description: z.string().nullable().default(null),
    assignee: z.object({ displayName: z.string() }).nullable().optional(),
    labels: z.array(z.string()).default([]),
    components: z.array(z.object({ name: z.string() })).default([]),
    updated: z.string().default(""),
    parent: ref.nullable().optional(),
    subtasks: z.array(ref).default([]),
    issuelinks: z
      .array(
        z.object({
          type: z.object({ inward: z.string(), outward: z.string() }),
          inwardIssue: ref.optional(),
          outwardIssue: ref.optional(),
        }),
      )
      .default([]),
    comment: z
      .object({ comments: z.array(z.object({ author: z.object({ displayName: z.string() }).optional(), created: z.string(), body: z.string().default("") })) })
      .optional(),
  }),
});

const FIELDS = "summary,status,issuetype,description,assignee,labels,components,updated,parent,subtasks,issuelinks,comment";

function toRef(r: z.infer<typeof ref>): JiraRef {
  return {
    key: r.key,
    summary: r.fields.summary,
    status: r.fields.status?.name ?? "",
    statusCategory: r.fields.status?.statusCategory?.key ?? "",
    type: r.fields.issuetype?.name ?? "",
  };
}

function linksOf(issuelinks: z.infer<typeof issueSchema>["fields"]["issuelinks"]): JiraLink[] {
  return issuelinks.flatMap((l) => {
    if (l.outwardIssue) return [{ ...toRef(l.outwardIssue), relation: l.type.outward }];
    if (l.inwardIssue) return [{ ...toRef(l.inwardIssue), relation: l.type.inward }];
    return [];
  });
}

export function baseUrl(site: string): string {
  return (site.startsWith("http") ? site : `https://${site}`).replace(/\/+$/, "");
}

function credentials(auth: JiraAuth): { email: string; token: string } {
  const env = process.env;
  const email = auth.email ?? env["JIRA_EMAIL"];
  let token = auth.token ?? env["JIRA_API_TOKEN"];
  const file = env["JIRA_API_TOKEN_FILE"];
  if (!token && file) token = readFileSync(file, "utf8").trim();
  if (!email || !token) throw new Error("Jira credentials missing: set JIRA_EMAIL and JIRA_API_TOKEN (or JIRA_API_TOKEN_FILE)");
  return { email, token };
}

export function jira(auth: JiraAuth) {
  const base = baseUrl(auth.site);

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const { email, token } = credentials(auth);
    const f = auth.fetch ?? fetch;
    const headers: Record<string, string> = { Accept: "application/json", Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await f(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Jira ${method} ${path.split("?")[0] ?? path} failed (${String(res.status)}): ${text.slice(0, 500)}`);
    return text ? (JSON.parse(text) as unknown) : null;
  }

  const client = {
    url: (key: string) => `${base}/browse/${key}`,

    /** The issue with what a reader needs to judge it: description, parent, subtasks, links with their status, comments. */
    async issue(key: string): Promise<JiraIssue> {
      const raw = issueSchema.parse(await call("GET", `/rest/api/2/issue/${encodeURIComponent(key)}?fields=${FIELDS}`));
      const f = raw.fields;
      const links = linksOf(f.issuelinks);
      return {
        ...toRef({ key: raw.key, fields: f }),
        url: client.url(raw.key),
        assignee: f.assignee?.displayName ?? "",
        labels: f.labels,
        components: f.components.map((c) => c.name),
        description: f.description ?? "",
        updated: f.updated,
        parent: f.parent ? toRef(f.parent) : null,
        subtasks: f.subtasks.map(toRef),
        links,
        comments: (f.comment?.comments ?? []).map((c) => ({ author: c.author?.displayName ?? "", created: c.created, body: c.body })),
      };
    },

    /** Issues matching `jql`, up to `limit`, with the fields a poller compares, their parent and their links (with the linked issues' status). */
    async search(jql: string, limit = 50): Promise<JiraFound[]> {
      const out: JiraFound[] = [];
      const page = z.object({
        issues: z.array(
          issueSchema.pick({ key: true }).extend({
            fields: issueSchema.shape.fields.pick({ summary: true, status: true, issuetype: true, assignee: true, labels: true, updated: true, parent: true, issuelinks: true }),
          }),
        ),
        nextPageToken: z.string().optional(),
      });
      let token: string | undefined;
      do {
        const body = {
          jql,
          fields: ["summary", "status", "issuetype", "assignee", "labels", "updated", "parent", "issuelinks"],
          maxResults: Math.min(100, limit - out.length),
          ...(token ? { nextPageToken: token } : {}),
        };
        const p = page.parse(await call("POST", "/rest/api/2/search/jql", body));
        for (const i of p.issues) {
          out.push({
            ...toRef(i),
            url: client.url(i.key),
            assignee: i.fields.assignee?.displayName ?? "",
            labels: i.fields.labels,
            updated: i.fields.updated,
            parent: i.fields.parent ? toRef(i.fields.parent) : null,
            links: linksOf(i.fields.issuelinks),
          });
        }
        token = p.nextPageToken;
      } while (token && out.length < limit);
      return out;
    },

    /** Add a comment. `body` is Markdown; it is converted to Jira's wiki markup. */
    async comment(key: string, body: string): Promise<null> {
      await call("POST", `/rest/api/2/issue/${encodeURIComponent(key)}/comment`, { body: markdownToWiki(body) });
      return null;
    },

    async transitions(key: string): Promise<JiraTransition[]> {
      const raw = z
        .object({ transitions: z.array(z.object({ id: z.string(), name: z.string(), to: status })) })
        .parse(await call("GET", `/rest/api/2/issue/${encodeURIComponent(key)}/transitions`));
      return raw.transitions.map((t) => ({ id: t.id, name: t.name, to: t.to.name, toCategory: t.to.statusCategory?.key ?? "" }));
    },

    /** Move the issue by a transition's name or its target status (case-insensitive). Returns the new status. */
    async transition(key: string, to: string): Promise<string> {
      const all = await client.transitions(key);
      const want = to.toLowerCase();
      const t = all.find((x) => x.name.toLowerCase() === want) ?? all.find((x) => x.to.toLowerCase() === want);
      if (!t) throw new Error(`${key} has no transition "${to}"; available: ${all.map((x) => x.name).join(", ")}`);
      await call("POST", `/rest/api/2/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: t.id } });
      return t.to;
    },

    /** Create an issue. `description` is Markdown. Returns its key. */
    async create(issue: { project: string; type: string; summary: string; description?: string; parent?: string; labels?: string[] }): Promise<string> {
      const fields: Record<string, unknown> = { project: { key: issue.project }, issuetype: { name: issue.type }, summary: issue.summary };
      if (issue.description) fields["description"] = markdownToWiki(issue.description);
      if (issue.parent) fields["parent"] = { key: issue.parent };
      if (issue.labels?.length) fields["labels"] = issue.labels;
      const res = z.object({ key: z.string() }).parse(await call("POST", "/rest/api/2/issue", { fields }));
      return res.key;
    },

    /** Add and remove labels in one edit; the others stay. Jira treats adding a label it has, or removing one it lacks, as a no-op. */
    async labels(key: string, change: { add?: string[]; remove?: string[] }): Promise<null> {
      const ops = [...(change.add ?? []).map((l) => ({ add: l })), ...(change.remove ?? []).map((l) => ({ remove: l }))];
      if (ops.length === 0) return null;
      await call("PUT", `/rest/api/2/issue/${encodeURIComponent(key)}`, { update: { labels: ops } });
      return null;
    },

    /** Link two issues with a link type's name ("Relates", "Blocks", …): `from` is the outward side ("from blocks to"). */
    async link(type: string, from: string, to: string): Promise<null> {
      await call("POST", "/rest/api/2/issueLink", { type: { name: type }, outwardIssue: { key: from }, inwardIssue: { key: to } });
      return null;
    },
  };
  return client;
}

export type Jira = ReturnType<typeof jira>;

/** Enough Markdown → Jira wiki markup for comments an agent writes: headings, bullets, bold, code, links. */
export function markdownToWiki(md: string): string {
  const lines: string[] = [];
  let fence = false;
  for (const line of md.split("\n")) {
    if (/^```/.test(line)) {
      lines.push("{code}");
      fence = !fence;
      continue;
    }
    if (fence) {
      lines.push(line);
      continue;
    }
    let l = line
      .replace(/^(#{1,6})\s+/, (_m, h: string) => `h${String(h.length)}. `)
      .replace(/^(\s*)[-*]\s+/, (_m, ind: string) => `${"*".repeat(Math.floor(ind.length / 2) + 1)} `)
      .replace(/^(\s*)\d+\.\s+/, (_m, ind: string) => `${"#".repeat(Math.floor(ind.length / 2) + 1)} `);
    l = l
      .replace(/`([^`]+)`/g, "{{$1}}")
      .replace(/\*\*([^*]+)\*\*/g, "*$1*")
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "[$1|$2]");
    lines.push(l);
  }
  return lines.join("\n");
}

/** The issue as Markdown, for an agent's prompt. */
export function renderIssue(i: JiraIssue): string {
  const r = (x: JiraRef) => `${x.key} (${x.type}, ${x.status}): ${x.summary}`;
  const out = [`# ${i.key}: ${i.summary}`, "", `${i.type} · ${i.status} · assignee: ${i.assignee || "nobody"} · ${i.url}`];
  if (i.labels.length) out.push(`labels: ${i.labels.join(", ")}`);
  if (i.components.length) out.push(`components: ${i.components.join(", ")}`);
  out.push("", "## Description (Jira wiki markup)", "", i.description.trim() || "_none_");
  out.push("", "## Parent", "", i.parent ? r(i.parent) : "_none_");
  out.push("", "## Subtasks", "", ...(i.subtasks.length ? i.subtasks.map((s) => `- ${r(s)}`) : ["_none_"]));
  out.push("", "## Links", "", ...(i.links.length ? i.links.map((l) => `- ${l.relation} ${r(l)}`) : ["_none_"]));
  out.push("", "## Comments", "");
  if (i.comments.length === 0) out.push("_none_");
  for (const c of i.comments) out.push(`### ${c.author}, ${c.created}`, "", c.body.trim(), "");
  return out.join("\n").trimEnd() + "\n";
}
