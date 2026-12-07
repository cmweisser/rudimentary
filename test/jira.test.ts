import { afterEach, describe, expect, it, vi } from "vitest";
import { jira, jiraIssues, markdownToWiki, renderIssue, type JiraIssueEvent } from "../src/modules/jira/index.ts";
import { newActivity, prActivity, repoOf, type PrEvent } from "../src/modules/github/index.ts";
import type { JobContext } from "../src/sdk/index.ts";

type Call = { method: string; url: string; body: unknown; auth: string };

function fakeFetch(respond: (c: Call) => unknown) {
  const calls: Call[] = [];
  const f = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const headers = init?.headers ?? {};
    const c: Call = { method: init?.method ?? "GET", url, body: init?.body ? (JSON.parse(init.body) as unknown) : undefined, auth: headers["Authorization"] ?? "" };
    calls.push(c);
    const out = respond(c);
    const status = out instanceof Error ? 400 : 200;
    return Promise.resolve(new Response(out instanceof Error ? out.message : JSON.stringify(out ?? null), { status }));
  };
  return { calls, fetch: f as unknown as typeof fetch };
}

const st = (name: string, key: string) => ({ name, statusCategory: { key } });
const issueJson = {
  key: "QT-7",
  fields: {
    summary: "Make it faster",
    status: st("Ready for work", "new"),
    issuetype: { name: "Story" },
    description: "h2. Goal\nFaster.",
    assignee: { displayName: "Me" },
    labels: ["perf"],
    components: [],
    updated: "2026-11-30T10:00:00.000+0000",
    parent: { key: "QT-1", fields: { summary: "Epic", status: st("In Progress", "indeterminate"), issuetype: { name: "Epic" } } },
    subtasks: [{ key: "QT-8", fields: { summary: "Sub", status: st("Done", "done"), issuetype: { name: "Sub-task" } } }],
    issuelinks: [
      { type: { inward: "is blocked by", outward: "blocks" }, inwardIssue: { key: "QT-5", fields: { summary: "Prereq", status: st("Done", "done"), issuetype: { name: "Task" } } } },
      { type: { inward: "is blocked by", outward: "blocks" }, outwardIssue: { key: "QT-9", fields: { summary: "Later", status: st("To Do", "new"), issuetype: { name: "Task" } } } },
    ],
    comment: { comments: [{ author: { displayName: "Ana" }, created: "2026-11-29", body: "after QT-5" }] },
  },
};

describe("jira client", () => {
  const auth = { site: "acme.atlassian.net", email: "me@x", token: "t0k" };

  it("reads an issue with its links from this issue's side", async () => {
    const f = fakeFetch(() => issueJson);
    const i = await jira({ ...auth, fetch: f.fetch }).issue("QT-7");
    expect(f.calls[0]?.url).toMatch(/^https:\/\/acme\.atlassian\.net\/rest\/api\/2\/issue\/QT-7\?fields=/);
    expect(f.calls[0]?.auth).toBe(`Basic ${Buffer.from("me@x:t0k").toString("base64")}`);
    expect(i).toMatchObject({ key: "QT-7", status: "Ready for work", statusCategory: "new", url: "https://acme.atlassian.net/browse/QT-7", parent: { key: "QT-1" } });
    expect(i.links.map((l) => `${l.relation} ${l.key} ${l.status}`)).toEqual(["is blocked by QT-5 Done", "blocks QT-9 To Do"]);
    const md = renderIssue(i);
    expect(md).toContain("- is blocked by QT-5 (Task, Done): Prereq");
    expect(md).toContain("### Ana, 2026-11-29");
  });

  it("pages through searches", async () => {
    const f = fakeFetch((c) => {
      const b = c.body as { nextPageToken?: string };
      const k = b.nextPageToken ? "QT-2" : "QT-1";
      return { issues: [{ key: k, fields: { summary: k, status: st("To Do", "new"), labels: [], updated: "u" } }], ...(b.nextPageToken ? {} : { nextPageToken: "p2" }) };
    });
    const found = await jira({ ...auth, fetch: f.fetch }).search("assignee = currentUser()", 10);
    expect(found.map((i) => i.key)).toEqual(["QT-1", "QT-2"]);
    expect(f.calls.map((c) => c.method)).toEqual(["POST", "POST"]);
  });

  it("returns each search hit's parent and links, with the linked issues' status", async () => {
    const f = fakeFetch(() => ({
      issues: [
        {
          key: "QT-3",
          fields: {
            summary: "child",
            status: st("To Do", "new"),
            parent: { key: "QT-1", fields: { summary: "epic", status: st("Backlog", "new"), issuetype: { name: "Epic" } } },
            issuelinks: [{ type: { inward: "is blocked by", outward: "blocks" }, inwardIssue: { key: "QT-2", fields: { summary: "blocker", status: st("Done", "done") } } }],
          },
        },
      ],
    }));
    const [hit] = await jira({ ...auth, fetch: f.fetch }).search("parent = QT-1");
    expect(hit).toMatchObject({ parent: { key: "QT-1", type: "Epic" }, links: [{ key: "QT-2", relation: "is blocked by", statusCategory: "done" }] });
    expect((f.calls[0]?.body as { fields: string[] }).fields).toEqual(expect.arrayContaining(["parent", "issuelinks"]));
  });

  it("transitions by name or target status, and says what exists otherwise", async () => {
    const f = fakeFetch((c) => (c.method === "GET" ? { transitions: [{ id: "31", name: "Start", to: st("In Progress", "indeterminate") }] } : null));
    const j = jira({ ...auth, fetch: f.fetch });
    expect(await j.transition("QT-7", "in progress")).toBe("In Progress");
    expect(f.calls[1]?.body).toEqual({ transition: { id: "31" } });
    await expect(j.transition("QT-7", "Done")).rejects.toThrow(/available: Start/);
  });

  it("adds and removes labels in one edit, and skips an empty one", async () => {
    const f = fakeFetch(() => null);
    const j = jira({ ...auth, fetch: f.fetch });
    await j.labels("QT-7", { add: ["auto", "repo:nubank/mstctl"], remove: ["later"] });
    expect(f.calls[0]?.method).toBe("PUT");
    expect(f.calls[0]?.url).toBe("https://acme.atlassian.net/rest/api/2/issue/QT-7");
    expect(f.calls[0]?.body).toEqual({ update: { labels: [{ add: "auto" }, { add: "repo:nubank/mstctl" }, { remove: "later" }] } });
    await j.labels("QT-7", {});
    expect(f.calls).toHaveLength(1);
  });

  it("fails with Jira's answer, and without credentials", async () => {
    const f = fakeFetch(() => new Error('{"errorMessages":["Issue does not exist"]}'));
    await expect(jira({ ...auth, fetch: f.fetch }).issue("NOPE-1")).rejects.toThrow(/400.*does not exist/);
    vi.stubEnv("JIRA_EMAIL", "");
    vi.stubEnv("JIRA_API_TOKEN", "");
    vi.stubEnv("JIRA_API_TOKEN_FILE", "");
    await expect(jira({ site: "acme.atlassian.net", fetch: f.fetch }).issue("QT-7")).rejects.toThrow(/credentials missing/);
    vi.unstubAllEnvs();
  });

  it("writes comments as wiki markup", async () => {
    const f = fakeFetch(() => ({}));
    await jira({ ...auth, fetch: f.fetch }).comment("QT-7", "## Done\n- see [PR](https://gh/1)\n- **fast** `now`");
    expect(f.calls[0]?.body).toEqual({ body: "h2. Done\n* see [PR|https://gh/1]\n* *fast* {{now}}" });
    expect(markdownToWiki("```\n- x\n```")).toBe("{code}\n- x\n{code}");
  });
});

describe("jira-issues job", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("learns on the first poll, then publishes status changes, new and gone issues", async () => {
    let issues = [{ key: "QT-1", status: "To Do" }];
    vi.stubEnv("JIRA_EMAIL", "me@x");
    vi.stubEnv("JIRA_API_TOKEN", "t");
    vi.stubGlobal("fetch", fakeFetch(() => ({ issues: issues.map((i) => ({ key: i.key, fields: { summary: i.key, status: st(i.status, i.status === "Done" ? "done" : "new"), updated: "u" } })) })).fetch);
    let state: { issues: Record<string, unknown> } | undefined;
    const published: JiraIssueEvent[] = [];
    const ctx = () =>
      ({
        get state() {
          return state;
        },
        setState: (s: typeof state) => (state = s),
        publish: (_t: string, e: JiraIssueEvent) => published.push(e),
        log: () => undefined,
      }) as unknown as JobContext<never>;
    const config = { site: "acme.atlassian.net", jql: "x", limit: 10 };
    await jiraIssues.run(ctx(), config);
    expect(published).toEqual([]);
    issues = [{ key: "QT-1", status: "Done" }, { key: "QT-2", status: "To Do" }];
    await jiraIssues.run(ctx(), config);
    expect(published.map((e) => `${e.key} ${e.change} ${e.previousStatus}->${e.status} ${e.statusCategory}`)).toEqual(["QT-1 status To Do->Done done", "QT-2 appeared ->To Do new"]);
    issues = [{ key: "QT-2", status: "To Do" }];
    await jiraIssues.run(ctx(), config);
    expect(published.at(-1)).toMatchObject({ key: "QT-1", change: "gone" });
    vi.unstubAllEnvs();
  });
});

describe("github.pr-activity wait", () => {
  const url = "https://github.com/o/r/pull/3";
  const pr = (extra: object) => JSON.stringify({ number: 3, url, title: "T", state: "OPEN", headRefOid: "abc", reviews: [], comments: [], statusCheckRollup: [], ...extra });

  it("resolves on feedback that is not the agent's own, and not before `after`", async () => {
    let body = pr({});
    const p = prActivity({ exec: () => Promise.resolve({ code: 0, stdout: body, stderr: "" }) });
    const seen = { state: "open" as const, reviews: [], comments: [], checks: "" };
    const spec = { url, seen, after: "2026-12-01T10:00:00Z" };
    expect((await p.check(spec)).done).toBe(false);
    body = pr({
      comments: [
        { id: "c1", author: { login: "me" }, body: "old", createdAt: "2026-12-01T09:00:00Z" },
        { id: "c2", author: { login: "me" }, body: "Fixed. <!-- rudimentary -->", createdAt: "2026-12-01T11:00:00Z" },
      ],
    });
    expect((await p.check(spec)).done).toBe(false);
    body = pr({ comments: [{ id: "c3", author: { login: "me" }, body: "rename it", createdAt: "2026-12-01T11:00:00Z" }] });
    const out = await p.check(spec);
    expect(out).toMatchObject({ done: true, result: { events: [{ change: "comment", body: "rename it" }], seen: { comments: ["c3"] } } });
  });

  it("keeps CI results and state changes", () => {
    const e = (change: PrEvent["change"]) => ({ change, body: "", at: "" }) as PrEvent;
    expect(newActivity({ url, seen: { state: "open", reviews: [], comments: [], checks: "" }, after: "" }, [e("appeared"), e("checks"), e("merged")]).map((x) => x.change)).toEqual(["checks", "merged"]);
    expect(repoOf(url)).toBe("o/r");
    expect(() => repoOf("https://x")).toThrow();
  });
});
