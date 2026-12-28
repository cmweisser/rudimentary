// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { ExecResult } from "../../../sdk/index.ts";
import type { TicketEvent } from "../project.ts";
import type { PrEvent } from "../pulls.ts";

/**
 * A declarative fake of GitHub for tests (`rudimentary/modules/github/testing`).
 *
 * Declare the pull requests, issues and board a test needs; `githubWorld` answers every `gh` command the
 * github module issues (and the few common ones around it) from that world, and records what was written.
 *
 *     import { githubWorld } from "rudimentary/modules/github/testing";
 *
 *     const gh = githubWorld({
 *       prs: [{ url: "https://github.com/acme/shop/pull/7", head: "h1", checks: "failure" }],
 *       issues: [{ url: "https://github.com/acme/shop/issues/3", title: "Add search", subIssues: [] }],
 *       project: { owner: "acme", number: 1, statuses: ["Todo", "Doing", "Done"], items: [{ issue: "https://github.com/acme/shop/issues/3", status: "Todo" }] },
 *       refuse: { "pr merge": "GraphQL: Base branch policy prohibits the merge" },
 *     });
 *
 *     // A workflow suite case, or the explorer:   { name: "red CI", exec: gh.exec, expect: "red" }
 *     // A runtime test:                           testRuntime(config, { adapters: { exec: new FakeExec(gh.exec, { strict: true }) } })
 *     gh.posted.merges;                            // [{ url, method: "merge" }]
 *     gh.pr(url).set({ head: "h2", checks: "success" });   // the world moves on between steps
 *
 * Only `url` is required on a PR or an issue; the rest has plain defaults (an open PR at head `h1` from branch
 * `feature` into `main`, one passing check named `ci`, mergeable, by `dev`).
 *
 * **Answered** (anything else is `undefined`, so `strictExec` names it; then `fallback` is asked):
 *
 * - `gh pr view <url> --json <fields> [-q <path>]`: the requested fields, computed from the world. An unknown
 *   field fails like gh does (`Unknown JSON field`), so a fake never invents data the real command lacks.
 * - `gh pr list [(-R|--repo) <repo>] [--state s] [--head b] [--limit n] [--search q] --json <fields> [-q <path>]`;
 *   `--search` understands `sort:…` (ignored: declaration order is kept) and `author:<login>`.
 * - `gh pr merge <url> --merge|--squash|--rebase`: fails when the PR is not open or `mergeable` is `CONFLICTING`.
 * - `gh pr diff <url> [--color never]`, `gh pr comment <url> --body-file -|--body <text>`.
 * - `gh pr review <url> --approve|--request-changes|--comment [--body-file -|--body <text>]`.
 * - `gh pr create [(-R|--repo) <repo>] --base <b> --head <branch> --title <t> --body-file -|--body <text>`.
 * - `gh issue view <url> --json <fields>`, `gh issue list [(-R|--repo) <repo>] [--state s] [--limit n]
 *   [--label l] [--search q] --json <fields>` (`--search` understands `sort:…` and `label:<name>`).
 * - `gh issue comment <url> --body-file -`, `gh issue edit <url> --body-file -`, `gh issue create [--repo <r>]
 *   --title <t> --body-file -`.
 * - `gh repo view [<repo>] --json <fields> [-q <path>]` (`nameWithOwner`, `name`, `owner`, `url`,
 *   `defaultBranchRef`), for a repo in `repos`, the default `repo`, or one a declared PR or issue is in.
 * - `gh api user [--jq .login]` (the `viewer`), `gh api repos/<owner>/<repo>/issues/<n> [--jq <path>]` (a
 *   declared issue or PR; `--jq ".pull_request != null"` says which), `gh run rerun <id> [--failed] [--repo r]`
 *   (recorded in `posted.reruns`).
 * - `gh project item-edit --id … --project-id … --field-id … --single-select-option-id …` (`board().setStatus`).
 * - `gh api graphql` for the queries `board()` and `readBoard` send: the board's items, its status field, an
 *   issue's sub-issues, an issue's node id, `addProjectV2ItemById` and `addSubIssue`.
 *
 * Without `-R`/`--repo`, gh takes the repository from the working directory, which a fake does not see: give
 * it as `repo`, and commands without one use it (without `repo` they are not answered).
 *
 * **Pushes**: `push(branch, head, { checks })` is a push to GitHub, as a story's git fake makes it: the branch's
 * open PR moves to `head` with those checks (default `ci`, itself "pending"), and a PR that `gh pr create` opens
 * from the branch later starts there. With `lag: n`, the next n reads of the PR that ask for `headRefOid`
 * (`gh pr view`, `gh pr list`) still show the head and checks before the push: GitHub catching up.
 * A PR `gh pr create` opens from a branch never pushed starts at head `<branch>-head` with `ci` checks.
 *
 * **Ids**: an issue's node id is `I_<owner>/<repo>#<n>` and its board item `PVTI_<owner>/<repo>#<n>` (what
 * `readBoard` reports as `itemId`); the board is `PVT_<owner>_<number>`. `ticketEvent(url, change)` and
 * `prEvent(url, change)` build the events the github module's pollers publish, from the world as it is now.
 *
 * A PR or issue URL the world does not hold fails as gh does ("Could not resolve …"): the command is known, the
 * object is not. `refuse` makes a command fail on purpose, keyed by the gh words it starts with (`"pr merge"`,
 * `"issue comment"`, `"project item-edit"`, `"api graphql"`), with the stderr to print.
 *
 * **Writes are recorded, not applied** (the default, `writes: "record"`). The contract explorer runs every path
 * of a state, one after the other, with the same exec function; if a merge on one path made the PR merged, the
 * next path would start in a different world and the paths would depend on their order. So reads always answer
 * the world as declared (and as changed by `.set`), and writes only land in `posted`. Created issues and PRs get
 * a URL derived from what they are (repo and title, repo and branch), so every path that creates the same thing
 * sees the same URL. For a story where one step must see an earlier step's write (merged, then viewed), pass
 * `writes: "apply"`; use it with one runtime, not with the explorer. `posted` grows across explorer paths: there,
 * say what a path must run with a case's `runs` and `never`, and use `posted` in runtime tests. `fresh()` gives a
 * copy of the world as it is now with nothing posted, for the next test.
 */

/** What answers commands: `ExploreOptions["exec"]`, a suite case's `exec`, or `new FakeExec(respond)`. */
export type ExecFake = (command: string, args: string[], input?: string) => Partial<ExecResult> | undefined;

export type CheckResult = "success" | "failure" | "pending" | "skipped" | "cancelled" | "timed_out";
export interface CheckRun {
  name: string;
  result: CheckResult;
}
/** The head commit's checks: one check named `ci` with that result, none at all, or these. */
export type Checks = "success" | "failure" | "pending" | "none" | CheckRun[];

export interface Review {
  author: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "PENDING" | "DISMISSED";
  body?: string;
  at?: string;
}
export interface Comment {
  author: string;
  body: string;
  at?: string;
}

export interface PrSpec {
  url: string;
  state?: "open" | "merged" | "closed";
  /** The head commit. */
  head?: string;
  base?: string;
  /** The head branch. */
  branch?: string;
  title?: string;
  body?: string;
  author?: string;
  checks?: Checks;
  /** From a fork: `isCrossRepository`, and the head repository is the author's. */
  fork?: boolean;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  draft?: boolean;
  /** Issue URLs it closes when merged (`closingIssuesReferences`). */
  closes?: string[];
  labels?: string[];
  reviews?: Review[];
  comments?: Comment[];
  /** What `gh pr diff` prints. */
  diff?: string;
  updatedAt?: string;
}

export interface IssueSpec {
  url: string;
  title?: string;
  body?: string;
  state?: "open" | "closed";
  author?: string;
  comments?: Comment[];
  labels?: string[];
  /** URLs of its sub-issues; each must be declared too. */
  subIssues?: string[];
  /** How many open issues block it. */
  blockedBy?: number;
  updatedAt?: string;
}

export interface ProjectSpec {
  owner: string;
  number: number;
  /** The single-select field that holds the status (`board({ statusField })`). */
  statusField?: string;
  statuses: string[];
  /** Issues on the board (each declared in `issues`), with their status. */
  items: { issue: string; status: string | null }[];
}

export interface WorldSpec {
  /** The repository gh infers from the working directory: commands without `-R`/`--repo` use it. */
  repo?: string;
  /** Repositories `gh repo view` knows (and their default branch); those of `repo`, the PRs and issues are known too, on "main". */
  repos?: Record<string, { defaultBranch?: string }>;
  /** What CI reports on a pushed head, and on a PR `gh pr create` opens, unless the push says. Default "pending". */
  ci?: Checks;
  prs?: PrSpec[];
  issues?: IssueSpec[];
  project?: ProjectSpec;
  /** gh words a command starts with → the stderr it fails with. */
  refuse?: Record<string, string>;
  /** "record" (default): writes land in `posted` only. "apply": they also change the world (stories). */
  writes?: "record" | "apply";
  /** Who `gh` is logged in as: the author of what an applied write adds. Default `me`. */
  viewer?: string;
  /** Asked for every command the world does not answer (git, other tools, gh commands it does not know). */
  fallback?: ExecFake;
}

/** What was written, in order per kind. Failed and refused writes are not recorded. */
export interface Posted {
  /** On PRs and issues alike. */
  comments: { url: string; body: string }[];
  reviews: { url: string; verdict: "approve" | "request-changes" | "comment"; body: string }[];
  merges: { url: string; method: "merge" | "squash" | "rebase" }[];
  /** Board moves: the issue, its item, the new status. */
  statuses: { url: string; itemId: string; status: string }[];
  bodies: { url: string; body: string }[];
  issues: { url: string; repo: string; title: string; body: string }[];
  subIssues: { parent: string; child: string }[];
  /** Issues put on the board. */
  added: { url: string; itemId: string }[];
  prs: { url: string; repo: string; base: string; branch: string; title: string; body: string }[];
  /** `gh run rerun`: the run, its repo, whether only the failed jobs. */
  reruns: { run: string; repo: string; failed: boolean }[];
}

export interface PushOptions {
  /** The repository; default the world's `repo`, else the one repo with an open PR from the branch. */
  repo?: string;
  /** What CI says about the pushed head. Default the world's `ci` ("pending"). */
  checks?: Checks;
  /** What `gh pr diff` shows from now on. */
  diff?: string;
  /** How many reads of the PR (asking for `headRefOid`) still show the head before this push. */
  lag?: number;
}

export type Pr = Required<PrSpec>;
export type Issue = Required<IssueSpec>;

export interface GithubWorld {
  exec: ExecFake;
  posted: Posted;
  /** A declared PR (throws for an unknown URL): read it, or change it between steps; `lag()` is the stale reads left after a push. */
  pr(url: string): { get(): Pr; set(patch: Partial<Omit<PrSpec, "url">>): void; lag(): number };
  /** A declared issue; `status` moves its board item (null takes it off the board). */
  issue(url: string): { get(): Issue & { status: string | null }; set(patch: Partial<Omit<IssueSpec, "url">> & { status?: string | null }): void };
  /** Make commands starting with these gh words fail with `stderr`, or succeed again (no stderr). */
  refuse(words: string, stderr?: string): void;
  /** A push of `head` to `branch`: its open PR moves there (see the module comment). Returns that PR's URL, if any. */
  push(branch: string, head: string, options?: PushOptions): string | undefined;
  /** What the `github-project` job publishes about a board issue, from the world as it is now (`updatedAt` now). */
  ticketEvent(url: string, change: TicketEvent["change"], over?: Partial<TicketEvent>): TicketEvent;
  /** What the `github-pulls` job publishes about a PR, from the world as it is now (`at` now; author `viewer`). */
  prEvent(url: string, change: PrEvent["change"], over?: Partial<PrEvent>): PrEvent;
  /** A copy of the world as it is now, with nothing posted. */
  fresh(): GithubWorld;
}

const T0 = "2026-01-01T00:00:00Z";
const URL_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)$/;

function parseUrl(url: string): { url: string; repo: string; owner: string; name: string; kind: "pull" | "issues"; number: number } | undefined {
  const m = URL_RE.exec(url);
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) return undefined;
  return { url, repo: `${m[1]}/${m[2]}`, owner: m[1], name: m[2], kind: m[3] === "pull" ? "pull" : "issues", number: Number(m[4]) };
}

function must(url: string, kind: "pull" | "issues") {
  const u = parseUrl(url);
  if (u?.kind !== kind) throw new Error(`githubWorld: ${url} is not a GitHub ${kind === "pull" ? "PR" : "issue"} URL`);
  return u;
}

const prDefaults = (s: PrSpec): Pr => ({
  state: "open", head: "h1", base: "main", branch: "feature", title: "", body: "", author: "dev", checks: "success", fork: false,
  mergeable: "MERGEABLE", draft: false, closes: [], labels: [], reviews: [], comments: [], diff: "", updatedAt: T0, ...s,
});
const issueDefaults = (s: IssueSpec): Issue => ({ title: "", body: "", state: "open", author: "dev", comments: [], labels: [], subIssues: [], blockedBy: 0, updatedAt: T0, ...s });
const copy = <T>(v: T): T => structuredClone(v);

const ok = (stdout = ""): Partial<ExecResult> => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): Partial<ExecResult> => ({ code: 1, stdout: "", stderr: `${stderr}\n` });
const json = (v: unknown) => ok(`${JSON.stringify(v)}\n`);

/** The value after a flag (any of its spellings), or undefined. */
function flag(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length - 1; i++) if (names.includes(args[i] ?? "")) return args[i + 1];
  return undefined;
}

/** A body from `--body-file -` (stdin) or `--body`/`-b`; undefined when it comes from a file the fake cannot read. */
function bodyOf(args: string[], input: string | undefined): string | undefined {
  const file = flag(args, "--body-file", "-F");
  if (file !== undefined) return file === "-" ? (input ?? "") : undefined;
  return flag(args, "--body", "-b") ?? "";
}

const CONCLUSION: Record<CheckResult, string | null> = { success: "SUCCESS", failure: "FAILURE", pending: null, skipped: "SKIPPED", cancelled: "CANCELLED", timed_out: "TIMED_OUT" };

function rollup(checks: Checks) {
  const runs: CheckRun[] = checks === "none" ? [] : typeof checks === "string" ? [{ name: "ci", result: checks }] : checks;
  return runs.map((c) => ({ __typename: "CheckRun", name: c.name, status: c.result === "pending" ? "IN_PROGRESS" : "COMPLETED", conclusion: CONCLUSION[c.result] }));
}

/** `-q`/`--jq` paths like `.[0].url` or `.author.login`; anything richer is not answered. */
function jq(value: unknown, expr: string): { out: string } | undefined {
  if (expr === ".") return { out: JSON.stringify(value) };
  // `<path> != null` and `<path> == null`: whether the value is there.
  const cmp = /^(.+?)\s*(!=|==)\s*null$/.exec(expr);
  if (cmp?.[1] && cmp[2]) {
    const r = jq(value, cmp[1]);
    return r && { out: String((r.out !== "") === (cmp[2] === "!=")) };
  }
  const parts = [...expr.matchAll(/\.([A-Za-z_]\w*)|\.?\[(\d+)\]/gy)];
  if (parts.map((p) => p[0]).join("") !== expr) return undefined;
  let v: unknown = value;
  for (const p of parts) {
    if (v === null || typeof v !== "object") return { out: "" };
    v = p[1] !== undefined ? (v as Record<string, unknown>)[p[1]] : (v as unknown[])[Number(p[2])];
  }
  // gh prints strings raw; nothing for a missing value.
  return { out: v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v) };
}

/** `--json a,b,c` (and `-q`): the requested fields of each object, or gh's error for an unknown one. */
function select(args: string[], value: Record<string, unknown> | Record<string, unknown>[]): Partial<ExecResult> | undefined {
  const fields = flag(args, "--json")?.split(",").filter(Boolean);
  if (!fields) return undefined;
  const one = (o: Record<string, unknown>) => Object.fromEntries(fields.map((f) => [f, o[f]]));
  const sample = Array.isArray(value) ? value[0] : value;
  const unknown = sample ? fields.find((f) => !(f in sample)) : undefined;
  if (unknown !== undefined) return fail(`Unknown JSON field: "${unknown}"`);
  const picked = Array.isArray(value) ? value.map(one) : one(value);
  const q = flag(args, "-q", "--jq");
  if (q === undefined) return json(picked);
  const r = jq(picked, q);
  return r && ok(r.out ? `${r.out}\n` : "");
}

/** The GraphQL variables of `gh api graphql -f k=v -F k=n`. */
function graphqlVars(args: string[]): Record<string, string> {
  const vars: Record<string, string> = {};
  for (let i = 2; i < args.length - 1; i++) {
    if (args[i] !== "-f" && args[i] !== "-F" && args[i] !== "--raw-field" && args[i] !== "--field") continue;
    const kv = args[i + 1] ?? "";
    const eq = kv.indexOf("=");
    if (eq > 0) vars[kv.slice(0, eq)] = kv.slice(eq + 1);
    i++;
  }
  return vars;
}

interface State {
  prs: Map<string, Pr>;
  issues: Map<string, Issue>;
  project: (Omit<ProjectSpec, "statusField" | "items"> & { statusField: string; items: Map<string, string | null> }) | undefined;
  refuse: Map<string, string>;
  /** The last push per `repo:branch`: where a PR opened from it starts. */
  pushed: Map<string, { head: string; checks: Checks; diff: string | undefined }>;
  /** Per PR: what reads still show after a lagging push, and how many reads that is. */
  stale: Map<string, { head: string; checks: Checks; reads: number }>;
}

/** A world of pull requests, issues and one board that answers `gh`. See the module comment. */
export function githubWorld(spec: WorldSpec = {}): GithubWorld {
  const state: State = {
    prs: new Map((spec.prs ?? []).map((p) => [must(p.url, "pull").url, prDefaults(copy(p))])),
    issues: new Map((spec.issues ?? []).map((i) => [must(i.url, "issues").url, issueDefaults(copy(i))])),
    project: spec.project && { ...copy(spec.project), statusField: spec.project.statusField ?? "Status", items: new Map(spec.project.items.map((i) => [i.issue, i.status])) },
    refuse: new Map(Object.entries(spec.refuse ?? {})),
    pushed: new Map(),
    stale: new Map(),
  };
  for (const i of state.issues.values()) for (const c of i.subIssues) if (!state.issues.has(c)) throw new Error(`githubWorld: sub-issue ${c} of ${i.url} is not declared in issues`);
  for (const [url, status] of state.project?.items ?? []) {
    if (!state.issues.has(url)) throw new Error(`githubWorld: board item ${url} is not declared in issues`);
    if (status !== null && !state.project?.statuses.includes(status)) throw new Error(`githubWorld: board item ${url} has status ${status}, not one of the board's statuses`);
  }
  return build(state, spec);
}

function build(state: State, spec: WorldSpec): GithubWorld {
  const apply = spec.writes === "apply";
  const viewer = spec.viewer ?? "me";
  const posted: Posted = { comments: [], reviews: [], merges: [], statuses: [], bodies: [], issues: [], subIssues: [], added: [], prs: [], reruns: [] };
  const ci = spec.ci ?? "pending";
  // Created things get a number from what they are, so every explored path that creates the same thing sees the same URL.
  const allocated = new Map<string, number>();
  const createdIssues = new Map<string, Issue>();

  const now = () => new Date().toISOString();
  const issueId = (url: string) => {
    const u = parseUrl(url);
    return u ? `I_${u.repo}#${String(u.number)}` : url;
  };
  const itemId = (url: string) => `PVTI_${issueId(url).slice(2)}`;
  const projectId = () => (state.project ? `PVT_${state.project.owner}_${String(state.project.number)}` : "");
  const fieldId = () => `PVTSSF_${state.project?.statusField ?? ""}`;
  const optionId = (status: string) => `OPT_${status}`;
  const anyIssue = (url: string) => state.issues.get(url) ?? createdIssues.get(url);
  const urlOfId = (id: string) => [...state.issues.keys(), ...createdIssues.keys()].find((u) => issueId(u) === id);

  function nextNumber(repo: string, key: string): number {
    const had = allocated.get(key);
    if (had !== undefined) return had;
    const taken = [...state.prs.keys(), ...state.issues.keys()].map(parseUrl).filter((u) => u?.repo === repo).map((u) => u?.number ?? 0);
    const mine = [...allocated].filter(([k]) => k.startsWith(`${repo}:`)).map(([, n]) => n);
    const n = Math.max(0, ...taken, ...mine) + 1;
    allocated.set(key, n);
    return n;
  }

  /* -------------------------------------------------------------- views */

  function prJson(p: Pr) {
    const u = must(p.url, "pull");
    return {
      number: u.number, url: p.url, title: p.title, body: p.body, state: p.state.toUpperCase(), isDraft: p.draft, closed: p.state !== "open",
      mergedAt: p.state === "merged" ? p.updatedAt : null, updatedAt: p.updatedAt, createdAt: T0,
      headRefOid: p.head, headRefName: p.branch, baseRefName: p.base, author: { login: p.author }, isCrossRepository: p.fork,
      headRepositoryOwner: { login: p.fork ? p.author : u.owner }, headRepository: { name: u.name }, mergeable: p.mergeable,
      statusCheckRollup: rollup(p.checks), labels: p.labels.map((name) => ({ name })),
      reviews: p.reviews.map((r, i) => ({ id: `review-${String(i + 1)}`, author: { login: r.author }, body: r.body ?? "", state: r.state, submittedAt: r.at ?? T0 })),
      comments: p.comments.map((c, i) => ({ id: `comment-${String(i + 1)}`, author: { login: c.author }, body: c.body, createdAt: c.at ?? T0 })),
      closingIssuesReferences: p.closes.map((url) => {
        const i = must(url, "issues");
        return { number: i.number, url, repository: { name: i.name, owner: { login: i.owner } } };
      }),
    };
  }

  function issueJson(i: Issue) {
    const u = must(i.url, "issues");
    return {
      number: u.number, url: i.url, title: i.title, body: i.body, state: i.state.toUpperCase(), updatedAt: i.updatedAt, createdAt: T0, closed: i.state === "closed",
      author: { login: i.author }, labels: i.labels.map((name) => ({ name })),
      comments: i.comments.map((c, n) => ({ id: `issue-comment-${String(n + 1)}`, author: { login: c.author }, body: c.body, createdAt: c.at ?? T0 })),
    };
  }

  const parentOf = (url: string) => [...state.issues.values()].find((i) => i.subIssues.includes(url))?.url ?? null;
  const summary = (i: Issue) => ({ total: i.subIssues.length, completed: i.subIssues.filter((c) => state.issues.get(c)?.state === "closed").length });
  const statusValue = (url: string) => {
    const s = state.project?.items.get(url);
    return s ? { name: s } : null;
  };

  /** The PR as a read asking for `fields` sees it: while a push lags, a read of its head still sees the head before. */
  const seen = (p: Pr, args: string[]): Pr => {
    const s = state.stale.get(p.url);
    if (!s || !(flag(args, "--json") ?? "").split(",").includes("headRefOid")) return p;
    if (--s.reads <= 0) state.stale.delete(p.url);
    return { ...p, head: s.head, checks: s.checks };
  };

  /** Repositories `gh repo view` knows, with their default branch. */
  const repos = () => {
    const known = new Map<string, string>();
    for (const u of [...state.prs.keys(), ...state.issues.keys()].map(parseUrl)) if (u) known.set(u.repo, "main");
    if (spec.repo !== undefined) known.set(spec.repo, "main");
    for (const [r, o] of Object.entries(spec.repos ?? {})) known.set(r, o.defaultBranch ?? "main");
    return known;
  };

  /* -------------------------------------------------------------- writes */

  function comment(url: string, args: string[], input: string | undefined, on: { comments: Comment[] } | undefined): Partial<ExecResult> | undefined {
    if (!on) return fail(`GraphQL: Could not resolve to an issue or pull request (${url})`);
    const body = bodyOf(args, input);
    if (body === undefined) return undefined;
    posted.comments.push({ url, body });
    if (apply) on.comments.push({ author: viewer, body, at: now() });
    return ok(`${url}#issuecomment-${String(posted.comments.length)}\n`);
  }

  /* -------------------------------------------------------------- gh pr */

  function pr(args: string[], input: string | undefined): Partial<ExecResult> | undefined {
    const [, verb, target = ""] = args;
    const repo = flag(args, "-R", "--repo") ?? spec.repo;
    if (verb === "list") {
      if (!repo) return undefined;
      const want = flag(args, "--state", "-s") ?? "open";
      const head = flag(args, "--head", "-H");
      let author: string | undefined;
      for (const word of (flag(args, "--search", "-S") ?? "").split(/\s+/).filter(Boolean)) {
        if (word.startsWith("sort:")) continue;
        if (word.startsWith("author:")) author = word.slice(7);
        else return undefined;
      }
      const limit = Number(flag(args, "--limit", "-L") ?? 30);
      const list = [...state.prs.values()]
        .filter((p) => parseUrl(p.url)?.repo === repo && (want === "all" || p.state === want) && (head === undefined || p.branch === head) && (author === undefined || p.author === author))
        .slice(0, limit)
        .map((p) => prJson(seen(p, args)));
      return select(args, list);
    }
    if (verb === "create") {
      const [base, branch, title, body] = [flag(args, "--base", "-B") ?? "main", flag(args, "--head", "-H"), flag(args, "--title", "-t"), bodyOf(args, input)];
      if (!repo || !branch || title === undefined || body === undefined) return undefined;
      const dup = [...state.prs.values()].find((p) => parseUrl(p.url)?.repo === repo && p.branch === branch && p.state === "open");
      if (dup) return fail(`a pull request for branch "${branch}" into branch "${dup.base}" already exists:\n${dup.url}`);
      const url = `https://github.com/${repo}/pull/${String(nextNumber(repo, `${repo}:pr:${branch}`))}`;
      posted.prs.push({ url, repo, base, branch, title, body });
      const pushed = state.pushed.get(`${repo}:${branch}`);
      if (apply) {
        state.prs.set(url, prDefaults({
          url, base, branch, title, body, author: viewer, head: pushed?.head ?? `${branch}-head`, checks: pushed?.checks ?? ci, diff: pushed?.diff ?? "", updatedAt: now(),
        }));
      }
      return ok(`${url}\n`);
    }
    if (!["view", "merge", "diff", "comment", "review"].includes(verb ?? "")) return undefined;
    const p = state.prs.get(target);
    if (!p) return parseUrl(target)?.kind === "pull" ? fail(`GraphQL: Could not resolve to a PullRequest with the number of ${String(parseUrl(target)?.number)}. (repository.pullRequest)`) : undefined;
    switch (verb) {
      case "view":
        return select(args, prJson(seen(p, args)));
      case "diff":
        return ok(p.diff ? `${p.diff.replace(/\n$/, "")}\n` : "");
      case "comment":
        return comment(target, args, input, p);
      case "merge": {
        const method = (["merge", "squash", "rebase"] as const).find((m) => args.includes(`--${m}`));
        if (!method) return undefined;
        if (p.state === "merged") return fail(`Pull request ${target} was already merged`);
        if (p.state === "closed") return fail(`Pull request ${target} is closed`);
        if (p.mergeable === "CONFLICTING") return fail(`Pull request ${target} is not mergeable: the merge commit cannot be cleanly created.`);
        posted.merges.push({ url: target, method });
        if (apply) Object.assign(p, { state: "merged", updatedAt: now() });
        return ok();
      }
      default: {
        const verdict = args.includes("--approve") || args.includes("-a") ? "approve" : args.includes("--request-changes") || args.includes("-r") ? "request-changes" : args.includes("--comment") || args.includes("-c") ? "comment" : undefined;
        const body = bodyOf(args, input);
        if (!verdict || body === undefined) return undefined;
        if (verdict !== "approve" && !body) return fail(`body cannot be blank for ${verdict} review`);
        posted.reviews.push({ url: target, verdict, body });
        const reviewState = verdict === "approve" ? "APPROVED" : verdict === "request-changes" ? "CHANGES_REQUESTED" : "COMMENTED";
        if (apply) p.reviews.push({ author: viewer, state: reviewState, body, at: now() });
        return ok();
      }
    }
  }

  /* -------------------------------------------------------------- gh issue */

  function issue(args: string[], input: string | undefined): Partial<ExecResult> | undefined {
    const [, verb, target = ""] = args;
    const repo = flag(args, "-R", "--repo") ?? spec.repo;
    if (verb === "list") {
      if (!repo) return undefined;
      const want = flag(args, "--state", "-s") ?? "open";
      const labels = [flag(args, "--label", "-l")].filter((l) => l !== undefined);
      for (const word of (flag(args, "--search", "-S") ?? "").split(/\s+/).filter(Boolean)) {
        if (word.startsWith("sort:")) continue;
        if (word.startsWith("label:")) labels.push(word.slice(6));
        else return undefined;
      }
      const limit = Number(flag(args, "--limit", "-L") ?? 30);
      const list = [...state.issues.values()]
        .filter((i) => parseUrl(i.url)?.repo === repo && (want === "all" || i.state === want) && labels.every((l) => i.labels.includes(l)))
        .slice(0, limit)
        .map(issueJson);
      return select(args, list);
    }
    if (verb === "create") {
      const [title, body] = [flag(args, "--title", "-t"), bodyOf(args, input)];
      if (!repo || title === undefined || body === undefined) return undefined;
      const url = `https://github.com/${repo}/issues/${String(nextNumber(repo, `${repo}:issue:${title}`))}`;
      posted.issues.push({ url, repo, title, body });
      const created = issueDefaults({ url, title, body, author: viewer, updatedAt: now() });
      // Recorded only, it still has a node id: board().createSubIssue looks the new issue up right away.
      if (apply) state.issues.set(url, created);
      else createdIssues.set(url, created);
      return ok(`${url}\n`);
    }
    if (!["view", "comment", "edit"].includes(verb ?? "")) return undefined;
    const i = state.issues.get(target);
    if (!i) return parseUrl(target)?.kind === "issues" ? fail(`GraphQL: Could not resolve to an issue or pull request with the number of ${String(parseUrl(target)?.number)}. (repository.issue)`) : undefined;
    if (verb === "view") return select(args, issueJson(i));
    if (verb === "comment") return comment(target, args, input, i);
    // Only the body is edited by the module; other edits are not answered rather than ignored.
    const rest = args.slice(3);
    if (rest.length !== 2 || !["--body-file", "-F", "--body", "-b"].includes(rest[0] ?? "")) return undefined;
    const body = bodyOf(args, input);
    if (body === undefined) return undefined;
    posted.bodies.push({ url: target, body });
    if (apply) Object.assign(i, { body, updatedAt: now() });
    return ok(`${target}\n`);
  }

  /* -------------------------------------------------------------- gh repo, gh api, gh run */

  function repoView(args: string[]): Partial<ExecResult> | undefined {
    if (args[1] !== "view") return undefined;
    const named = args[2] !== undefined && !args[2].startsWith("-") ? args[2] : undefined;
    const repo = named ?? spec.repo;
    if (repo === undefined || flag(args, "--json") === undefined) return undefined;
    const branch = repos().get(repo);
    if (branch === undefined) return fail(`GraphQL: Could not resolve to a Repository with the name '${repo}'. (repository)`);
    const [owner = "", name = ""] = repo.split("/");
    return select(args, { name, nameWithOwner: repo, owner: { login: owner }, url: `https://github.com/${repo}`, defaultBranchRef: { name: branch } });
  }

  /** `gh api <path> [--jq expr]`: what the world can say about a REST path (graphql is answered elsewhere). */
  function api(args: string[]): Partial<ExecResult> | undefined {
    const path = args[1] ?? "";
    const rest = args.slice(2);
    const q = flag(rest, "--jq", "-q");
    if (rest.length !== (q === undefined ? 0 : 2)) return undefined;
    const answer = (value: unknown) => {
      if (q === undefined) return json(value);
      const r = jq(value, q);
      return r && ok(r.out ? `${r.out}\n` : "");
    };
    if (path === "user") return answer({ login: viewer });
    const m = /^repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(path);
    if (!m?.[1] || !m[2]) return undefined;
    const [pull, issueUrl] = [`https://github.com/${m[1]}/pull/${m[2]}`, `https://github.com/${m[1]}/issues/${m[2]}`];
    const p = state.prs.get(pull);
    if (p) return answer({ number: Number(m[2]), title: p.title, state: p.state === "open" ? "open" : "closed", html_url: pull, pull_request: { html_url: pull } });
    const i = anyIssue(issueUrl);
    if (i) return answer({ number: Number(m[2]), title: i.title, state: i.state, html_url: issueUrl });
    return fail("gh: Not Found (HTTP 404)");
  }

  function run(args: string[]): Partial<ExecResult> | undefined {
    const [, verb, id] = args;
    const repo = flag(args, "-R", "--repo") ?? spec.repo;
    if (verb !== "rerun" || id === undefined || id.startsWith("-") || repo === undefined) return undefined;
    posted.reruns.push({ run: id, repo, failed: args.includes("--failed") });
    return ok();
  }

  /* -------------------------------------------------------------- gh project */

  function projectEdit(args: string[]): Partial<ExecResult> | undefined {
    if (args[1] !== "item-edit") return undefined;
    const [id, pid, fid, option] = [flag(args, "--id"), flag(args, "--project-id"), flag(args, "--field-id"), flag(args, "--single-select-option-id")];
    if (!id || !pid || !fid || !option) return undefined;
    const p = state.project;
    if (!p || pid !== projectId()) return fail(`Could not resolve to a node with the global id of '${pid}'`);
    if (fid !== fieldId()) return fail(`Could not resolve to a node with the global id of '${fid}'`);
    const url = [...p.items.keys()].find((u) => itemId(u) === id);
    if (url === undefined) return fail(`Could not resolve to a node with the global id of '${id}'`);
    const status = p.statuses.find((s) => optionId(s) === option);
    if (status === undefined) return fail(`The single select option Id does not belong to the field`);
    posted.statuses.push({ url, itemId: id, status });
    if (apply) p.items.set(url, status);
    return json({ id });
  }

  /* -------------------------------------------------------------- gh api graphql */

  function graphql(args: string[]): Partial<ExecResult> | undefined {
    if (args[1] !== "graphql") return undefined;
    const vars = graphqlVars(args);
    const query = vars["query"] ?? "";
    const p = state.project;
    const noProject = () => fail(`GraphQL: Could not resolve to a ProjectV2 with the number ${vars["number"] ?? "?"}. (owner.projectV2)`);
    const isOurs = () => p !== undefined && vars["login"] === p.owner && vars["number"] === String(p.number);

    if (query.includes("addProjectV2ItemById")) {
      const url = urlOfId(vars["content"] ?? "");
      if (!p || vars["project"] !== projectId()) return noProject();
      if (url === undefined) return fail(`Could not resolve to a node with the global id of '${vars["content"] ?? ""}'`);
      const id = itemId(url);
      if (!p.items.has(url)) {
        posted.added.push({ url, itemId: id });
        if (apply) p.items.set(url, null);
      }
      return json({ data: { addProjectV2ItemById: { item: { id } } } });
    }
    if (query.includes("addSubIssue")) {
      const [parent, child] = [urlOfId(vars["parent"] ?? ""), urlOfId(vars["child"] ?? "")];
      if (parent === undefined || child === undefined) return fail(`Could not resolve to a node with the global id of '${parent === undefined ? (vars["parent"] ?? "") : (vars["child"] ?? "")}'`);
      posted.subIssues.push({ parent, child });
      if (apply) state.issues.get(parent)?.subIssues.push(child);
      return json({ data: { addSubIssue: { issue: { id: vars["parent"] } } } });
    }
    if (query.includes("items(first:")) {
      if (!p || !isOurs()) return noProject();
      const nodes = [...p.items.keys()].map((url) => {
        const i = state.issues.get(url) ?? issueDefaults({ url });
        const u = must(url, "issues");
        return {
          id: itemId(url),
          fieldValueByName: vars["field"] === p.statusField ? statusValue(url) : null,
          content: {
            __typename: "Issue", number: u.number, title: i.title, url, state: i.state.toUpperCase(), updatedAt: i.updatedAt, repository: { nameWithOwner: u.repo },
            labels: { nodes: i.labels.map((name) => ({ name })) }, parent: parentOf(url) === null ? null : { url: parentOf(url) },
            subIssuesSummary: summary(i), issueDependenciesSummary: { blockedBy: i.blockedBy },
          },
        };
      });
      return json({ data: { owner: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
    }
    if (query.includes("subIssues(first:")) {
      const parent = anyIssue(vars["url"] ?? "");
      if (!parent) return json({ data: { resource: null } });
      const nodes = parent.subIssues.map((url) => {
        const c = state.issues.get(url) ?? issueDefaults({ url });
        const status = vars["field"] === p?.statusField ? statusValue(url) : null;
        return {
          id: issueId(url), url, title: c.title, state: c.state.toUpperCase(), labels: { nodes: c.labels.map((name) => ({ name })) },
          subIssuesSummary: summary(c), issueDependenciesSummary: { blockedBy: c.blockedBy },
          projectItems: { nodes: p?.items.has(url) ? [{ id: itemId(url), project: { id: projectId() }, fieldValueByName: status }] : [] },
        };
      });
      return json({ data: { resource: { id: issueId(parent.url), subIssues: { nodes } } } });
    }
    if (query.includes("projectV2(number:") && query.includes("field(name:")) {
      if (!p || !isOurs()) return noProject();
      const field = vars["field"] === p.statusField ? { id: fieldId(), options: p.statuses.map((name) => ({ id: optionId(name), name })) } : null;
      return json({ data: { owner: { projectV2: { id: projectId(), field } } } });
    }
    if (query.includes("resource(url:")) {
      const i = anyIssue(vars["url"] ?? "");
      return json({ data: { resource: i ? { id: issueId(i.url) } : null } });
    }
    return undefined;
  }

  /* -------------------------------------------------------------- dispatch */

  const exec: ExecFake = (command, args, input) => {
    if (command === "gh") {
      const line = args.join(" ");
      const refused = [...state.refuse].sort(([a], [b]) => b.length - a.length).find(([w]) => line === w || line.startsWith(`${w} `));
      if (refused) return fail(refused[1]);
      const answer = args[0] === "pr" ? pr(args, input) : args[0] === "issue" ? issue(args, input) : args[0] === "project" ? projectEdit(args)
        : args[0] === "api" ? (args[1] === "graphql" ? graphql(args) : api(args)) : args[0] === "repo" ? repoView(args) : args[0] === "run" ? run(args) : undefined;
      if (answer !== undefined) return answer;
    }
    return spec.fallback?.(command, args, input);
  };

  const world: GithubWorld = {
    exec,
    posted,
    pr(url) {
      const p = state.prs.get(url);
      if (!p) throw new Error(`githubWorld: no PR ${url} (declared: ${[...state.prs.keys()].join(", ") || "none"})`);
      return { get: () => copy(p), set: (patch) => Object.assign(p, copy(patch)), lag: () => state.stale.get(url)?.reads ?? 0 };
    },
    issue(url) {
      const i = state.issues.get(url);
      if (!i) throw new Error(`githubWorld: no issue ${url} (declared: ${[...state.issues.keys()].join(", ") || "none"})`);
      return {
        get: () => ({ ...copy(i), status: state.project?.items.get(url) ?? null }),
        set: ({ status, ...patch }) => {
          for (const c of patch.subIssues ?? []) if (!state.issues.has(c)) throw new Error(`githubWorld: sub-issue ${c} is not declared`);
          Object.assign(i, copy(patch));
          if (status === undefined) return;
          const p = state.project;
          if (!p) throw new Error("githubWorld: no project declared, so an issue has no status");
          if (status === null) p.items.delete(url);
          else if (!p.statuses.includes(status)) throw new Error(`githubWorld: ${status} is not one of the board's statuses (${p.statuses.join(", ")})`);
          else p.items.set(url, status);
        },
      };
    },
    refuse(words, stderr) {
      if (stderr === undefined) state.refuse.delete(words);
      else state.refuse.set(words, stderr);
    },
    push(branch, head, o = {}) {
      const open = (repo?: string) => [...state.prs.values()].filter((p) => p.branch === branch && p.state === "open" && (repo === undefined || parseUrl(p.url)?.repo === repo));
      const candidates = [...new Set(open().map((p) => parseUrl(p.url)?.repo ?? ""))];
      const repo = o.repo ?? spec.repo ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (repo === undefined) throw new Error(`githubWorld: push to ${branch}: say which repository (push's repo, or the world's repo)${candidates.length ? `; open PRs from it are in ${candidates.join(", ")}` : ""}`);
      const checks = o.checks ?? ci;
      state.pushed.set(`${repo}:${branch}`, { head, checks, diff: o.diff });
      const p = open(repo)[0];
      if (!p) return undefined;
      if ((o.lag ?? 0) > 0) state.stale.set(p.url, { head: state.stale.get(p.url)?.head ?? p.head, checks: state.stale.get(p.url)?.checks ?? p.checks, reads: o.lag ?? 0 });
      else state.stale.delete(p.url);
      Object.assign(p, { head, checks: copy(checks), updatedAt: now(), ...(o.diff === undefined ? {} : { diff: o.diff }) });
      return p.url;
    },
    ticketEvent(url, change, over = {}) {
      const i = anyIssue(url);
      if (!i) throw new Error(`githubWorld: no issue ${url} (declared: ${[...state.issues.keys()].join(", ") || "none"})`);
      const p = state.project;
      const project = over.project ?? (p ? `${p.owner}/${String(p.number)}` : undefined);
      if (project === undefined) throw new Error("githubWorld: no project declared, so a ticket event needs over.project");
      const u = must(url, "issues");
      return {
        project, itemId: itemId(url), url, repo: u.repo, number: u.number, title: i.title, state: i.state, status: p?.items.get(url) ?? null, previousStatus: null,
        labels: [...i.labels], parent: parentOf(url), subIssues: summary(i), blockedBy: i.blockedBy, change, updatedAt: now(), ...over,
      };
    },
    prEvent(url, change, over = {}) {
      const p = state.prs.get(url);
      if (!p) throw new Error(`githubWorld: no PR ${url} (declared: ${[...state.prs.keys()].join(", ") || "none"})`);
      const u = must(url, "pull");
      const runs: CheckRun[] = p.checks === "none" ? [] : typeof p.checks === "string" ? [{ name: "ci", result: p.checks }] : p.checks;
      const failing = runs.filter((c) => c.result === "failure" || c.result === "cancelled" || c.result === "timed_out").map((c) => c.name);
      const result = failing.length ? "failure" : runs.length && runs.every((c) => c.result === "success" || c.result === "skipped") ? "success" : "";
      const prState = change === "merged" ? "merged" : change === "closed" ? "closed" : change === "reopened" ? "open" : p.state;
      return {
        repo: u.repo, number: u.number, url, title: p.title, change, state: prState, author: viewer, body: "", at: now(), reviewState: "",
        ...(change === "checks" ? { checks: result, head: p.head, failing } : { checks: "", head: "", failing: [] }), ...over,
      };
    },
    fresh() {
      const s: State = {
        prs: new Map([...state.prs].map(([k, v]) => [k, copy(v)])),
        issues: new Map([...state.issues].map(([k, v]) => [k, copy(v)])),
        project: state.project && { ...copy(state.project), items: new Map(state.project.items) },
        refuse: new Map(state.refuse),
        pushed: new Map([...state.pushed].map(([k, v]) => [k, copy(v)])),
        stale: new Map([...state.stale].map(([k, v]) => [k, { ...v }])),
      };
      return build(s, spec);
    },
  };
  return world;
}
