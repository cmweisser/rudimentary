import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpServer, type DiffResponse } from "../src/adapters/http/server.ts";
import { workflowVersions } from "../src/app/contracts.ts";
import { inspect } from "../src/app/inspect.ts";
import { changeText, pathText } from "../ui/src/changes.ts";
import { describeRunning } from "../src/app/version.ts";
import { describeWorkflow } from "../src/core/queries.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import { blocks, changedStates, defineWorkflow, diffWorkflows, previewRouting, workflowRef, z, type RecordedVisit, type WorkflowDescription } from "../src/sdk/index.ts";
import { runtime, tempDir, until } from "./helpers.ts";

/* ---------------------------------------------------------- two versions */

type S = "scope" | "lanes" | "pick" | "report" | "done" | "dropped";
const Input = z.object({ question: z.string() });
const Data = z.object({ criteria: z.array(z.string()).default([]), note: z.string().optional(), verdict: z.string().optional() });
type D = z.infer<typeof Data>;
const b = blocks<S, z.infer<typeof Input>, D>();
const child = workflowRef("lane", z.object({ q: z.string() }));
const childV2 = workflowRef("lane-v2", z.object({ q: z.string() }));

function version(v: 1 | 2): AnyWorkflow {
  const scope = b.agentStep({
    role: v === 1 ? "scoper" : "planner",
    output: z.object({ criteria: z.array(z.string()) }),
    contract: {
      reads: v === 1 ? ["input.question"] : ["input.question", "data.note"],
      writes: ["criteria"],
      exits: {
        ready: { to: "lanes", label: "criteria to research", ...(v === 2 ? { ensures: z.object({ criteria: z.array(z.string()).min(1) }) } : {}) },
        unclear: { to: v === 1 ? "pick" : "dropped", label: "could not settle them" },
      },
    },
    agent: () => ({ profile: "claude", mode: "batch", prompt: "x" }),
    then: (out) => (out?.criteria.length ? { exit: "ready", patch: { criteria: out.criteria } } : { exit: "unclear" }),
  });
  const lanes = b.fanOut({
    workflow: v === 1 ? child : childV2,
    result: z.object({ ok: z.boolean() }),
    contract: {
      reads: ["data.criteria"],
      writes: ["note"],
      ...(v === 2 ? { requires: z.object({ criteria: z.array(z.string()).min(2) }) } : {}),
      exits: { done: { to: "pick", label: "lanes finished" } },
    },
    items: () => [],
    then: () => ({ exit: "done" }),
  });
  const pick = b.decision({
    title: "Which way?",
    reason: () => "because",
    contract: { reads: ["data.note"] },
    options: (v === 1
      ? { report: { to: "report", consequence: "write it up" }, drop: { to: "dropped", consequence: "stop here" } }
      : { report: { to: "report", consequence: "write the report" }, redo: { to: "scope", consequence: "scope again" } }) as Record<"report" | "drop", { to: S; consequence: string }>,
  });
  const states = {
    scope,
    lanes,
    pick,
    ...(v === 1 ? { report: { next: ["done"], run: () => "done" } } : {}),
    done: { terminal: true },
    dropped: { terminal: true },
    ...(v === 2
      ? {
          report: b.state({ contract: { exits: { written: { to: "done", label: "report written" } } }, run: (ctx) => ctx.exit("written") }),
        }
      : {}),
  };
  return defineWorkflow({ name: "research", input: Input, data: Data, initial: "scope", states: states as never }) as unknown as AnyWorkflow;
}

const plain = (name: string) => defineWorkflow({ name, input: z.object({}), initial: "a", states: { a: { terminal: true } } }) as unknown as AnyWorkflow;
const describeAll = (ws: AnyWorkflow[]) => JSON.parse(JSON.stringify(ws.map(describeWorkflow))) as WorkflowDescription[];

describe("diffWorkflows", () => {
  const before = describeAll([version(1), plain("same"), plain("gone")]);
  const after = describeAll([version(2), plain("same"), plain("new")]);
  const d = diffWorkflows(before, after);
  const wf = (name: string) => d.workflows.find((w) => w.name === name);
  const state = (name: string) => wf("research")?.states.find((s) => s.state === name);
  const paths = (name: string) => state(name)?.changes.map((c) => c.path);

  it("says which workflows were added, removed, changed or left alone", () => {
    expect(d.workflows.map((w) => [w.name, w.status])).toEqual([
      ["research", "changed"],
      ["same", "same"],
      ["new", "added"],
      ["gone", "removed"],
    ]);
    expect(wf("same")?.states).toEqual([{ state: "a", status: "same", changes: [] }]);
  });

  it("finds an agent's changed role, reads, exit target and new guarantee", () => {
    expect(state("scope")?.status).toBe("changed");
    expect(paths("scope")).toEqual(["reads", "exits.ready.ensures", "exits.unclear.to", "agent.role"]);
    const c = state("scope")?.changes ?? [];
    expect(c.find((x) => x.path === "reads")).toEqual({ path: "reads", before: ["input.question"], after: ["input.question", "data.note"] });
    expect(c.find((x) => x.path === "exits.unclear.to")).toMatchObject({ before: "pick", after: "dropped" });
    expect(c.find((x) => x.path === "exits.ready.ensures")).toMatchObject({ before: null, after: { type: "object" } });
    expect(c.find((x) => x.path === "agent.role")).toMatchObject({ before: "scoper", after: "planner" });
  });

  it("finds a fan-out's new child workflow and requires", () => {
    expect(paths("lanes")).toEqual(["requires", "fanOut.workflow"]);
  });

  it("finds a decision's options added, removed and reworded, as exits and as the card", () => {
    expect(paths("pick")).toEqual([
      "exits.report.label",
      "exits.drop",
      "exits.redo",
      "decides.options.report.consequence",
      "decides.options.drop",
      "decides.options.redo",
    ]);
    expect(state("pick")?.changes.find((c) => c.path === "exits.drop")).toMatchObject({ before: { to: "dropped" }, after: null });
    expect(state("pick")?.changes.find((c) => c.path === "decides.options.report.consequence")).toMatchObject({ before: "write it up", after: "write the report" });
  });

  it("reports a state that gained a contract as a whole, with its moves", () => {
    expect(paths("report")).toEqual(["contract"]);
    expect(state("report")?.changes[0]).toMatchObject({ path: "contract", before: null, after: { kind: "state" } });
    expect(state("done")?.status).toBe("same");
  });

  it("ignores the order of reads and writes, and of object keys", () => {
    const one = describeAll([version(1)]);
    const shuffled = JSON.parse(JSON.stringify(one)) as WorkflowDescription[];
    const c = shuffled[0]?.states[0]?.contract;
    if (c) c.reads = [...c.reads].reverse();
    expect(diffWorkflows(one, shuffled).workflows[0]?.status).toBe("same");
  });

  it("lists the changed and removed states for the preview", () => {
    expect(changedStates(wf("research"))).toEqual(["scope", "lanes", "pick", "report"]);
    expect(changedStates(wf("gone"))).toEqual(["a"]);
  });
});

/* ------------------------------------------------------ routing preview */

describe("previewRouting", () => {
  const before = describeAll([version(1)])[0] ?? null;
  const after = describeAll([version(2)])[0] ?? null;
  const v = (o: Partial<RecordedVisit> & Pick<RecordedVisit, "visit" | "state">): RecordedVisit => ({
    routineId: "r1",
    enteredFrom: null,
    enteredExit: null,
    enteredData: null,
    leftTo: null,
    leftExit: null,
    leftBy: "workflow",
    ...o,
  });

  it("lists visits whose exit is gone or leads elsewhere, that the new requires refuses, or in a removed state", () => {
    const visits = [
      v({ visit: 1, state: "scope", leftTo: "lanes", leftExit: "ready" }),
      v({ visit: 2, state: "lanes", enteredFrom: "scope", enteredExit: "ready", enteredData: { criteria: ["only one"] }, leftTo: "pick", leftExit: "done" }),
      v({ visit: 3, state: "pick", enteredFrom: "lanes", enteredExit: "done", leftTo: "dropped", leftExit: "drop" }),
      v({ routineId: "r2", visit: 1, state: "scope", leftTo: "pick", leftExit: "unclear" }),
      v({ routineId: "r2", visit: 2, state: "pick", enteredFrom: "scope", current: true }),
      v({ routineId: "r3", visit: 4, state: "report", enteredFrom: "pick", leftTo: "dropped", leftExit: null, leftBy: "workflow" }),
    ];
    const items = previewRouting("research", after, visits, { states: ["scope", "lanes", "pick", "report"], before });
    expect(items.map((i) => [i.routineId, i.visit, i.state, i.kind, i.reason])).toEqual([
      ["r1", 2, "lanes", "requires", "requires not met: criteria: Too small: expected array to have >=2 items"],
      ["r1", 3, "pick", "exit-removed", "exit removed"],
      ["r2", 1, "scope", "exit-retargeted", "exit now leads to dropped"],
      ["r3", 4, "report", "move-undeclared", "no longer moves to dropped"],
    ]);
  });

  it("does not count a move an event handler makes as undeclared", () => {
    const visits = [v({ visit: 4, state: "report", enteredFrom: "pick", leftTo: "dropped", leftExit: null, leftBy: "workflow" })];
    const withHandler = { ...after, name: "research", states: after?.states ?? [], handlers: [{ goto: "dropped", in: null }] };
    expect(previewRouting("research", withHandler, visits)).toEqual([]);
    expect(previewRouting("research", { ...withHandler, handlers: [{ goto: "dropped", in: ["scope"] }] }, visits)).toHaveLength(1);
  });

  it("reports every visit of a state or workflow that is gone", () => {
    const visits = [v({ visit: 1, state: "scope", current: true })];
    expect(previewRouting("research", null, visits)).toMatchObject([{ kind: "state-removed", reason: "workflow research removed", current: true }]);
    const noScope = { ...after, name: "research", states: (after?.states ?? []).filter((s) => s.name !== "scope") };
    expect(previewRouting("research", noScope, visits)).toMatchObject([{ kind: "state-removed", reason: "state removed" }]);
  });

  it("leaves out states outside the scope, and requires that did not change", () => {
    const visits = [v({ visit: 2, state: "lanes", enteredFrom: "scope", enteredData: { criteria: [] }, leftTo: "pick", leftExit: "done" })];
    expect(previewRouting("research", after, visits, { states: ["scope"] })).toEqual([]);
    expect(previewRouting("research", after, visits, { before: after })).toEqual([]);
    expect(previewRouting("research", after, visits, { before })).toHaveLength(1);
  });
});

/* ------------------------------------------------ the dashboard's wording */

describe("the diff view's change text", () => {
  it("says what came and went in a list and a schema, and names exits by target and label", () => {
    expect(changeText({ path: "reads", before: ["data.a", "data.b"], after: ["data.b", "data.c"] })).toEqual({ kind: "list", added: ["data.c"], removed: ["data.a"] });
    expect(
      changeText({
        path: "requires",
        before: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } }, required: ["a"] },
        after: { type: "object", properties: { a: { type: "string", minLength: 1 }, c: { type: "number" } }, required: ["a", "c"] },
      }),
    ).toEqual({ kind: "fields", added: ["c"], removed: ["b"], changed: ["a"], required: ["c"], optional: [] });
    expect(changeText({ path: "exits.drop", before: { name: "drop", to: "dropped", label: "stop here", ensures: null }, after: null })).toEqual({ kind: "value", before: "→ dropped: stop here", after: null });
    expect(pathText("exits.approved.to")).toBe("exit approved: target");
    expect(pathText("decides.options.redo.consequence")).toBe("decision options redo consequence");
  });
});

/* ------------------------------------------------- versions from git, API */

const SDK = fileURLToPath(new URL("../src/sdk/index.ts", import.meta.url));
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

function flowSource(target: "done" | "review") {
  return `import { blocks, defineConfig, defineModule, defineWorkflow, z } from ${JSON.stringify(SDK)};
const b = blocks();
const wf = defineWorkflow({
  name: "tiny",
  input: z.object({}),
  data: z.object({ n: z.number().default(0) }),
  initial: "work",
  states: {
    work: b.state({ contract: { writes: ["n"], exits: { finished: { to: ${JSON.stringify(target)}, label: "finished" } } }, run: async (ctx) => { await ctx.patch({ n: 1 }); return ctx.exit("finished"); } }),
    review: { next: ["done"] },
    done: { terminal: true },
  },
});
export default defineConfig({ modules: [defineModule({ name: "tiny", workflows: [wf] })] });
`;
}

describe("loading a version from git, and GET /api/contracts/diff", () => {
  const open: ReturnType<typeof runtime>[] = [];
  afterEach(async () => {
    for (const rt of open.splice(0)) await rt.stop();
  });

  it("describes the config at a commit, and diffs it against the running one with a routing preview", async () => {
    const repo = join(tempDir(), "my-flows");
    mkdirSync(repo);
    git(repo, "init", "-q");
    const commit = (msg: string) => {
      git(repo, "add", ".");
      git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
      return git(repo, "rev-parse", "HEAD");
    };
    writeFileSync(join(repo, "config.ts"), flowSource("done"));
    const first = commit("first");
    writeFileSync(join(repo, "config.ts"), flowSource("review"));
    const second = commit("second");
    // The server runs the first version (the checkout moved on since).
    git(repo, "checkout", "-q", first);

    const about = describeRunning(join(repo, "config.ts"));
    const versions = workflowVersions({ about, configPath: join(repo, "config.ts"), cacheDir: join(tempDir(), "cache") });
    expect(versions.repo()).toBe("my-flows");
    const loaded = await versions.load("my-flows", second.slice(0, 10));
    expect(loaded.sha).toBe(second);
    expect(loaded.workflows.map((w) => w.name)).toEqual(["tiny"]);
    expect(loaded.workflows[0]?.states.find((s) => s.name === "work")?.contract?.exits).toEqual([{ name: "finished", to: "review", label: "finished", ensures: null }]);
    await expect(versions.load("other", second)).rejects.toThrow(/config's repo, my-flows/);
    await expect(versions.load("my-flows", "--upload-pack=x")).rejects.toThrow(/not a commit/);
    await expect(versions.load("my-flows", "deadbeef")).rejects.toThrow(/no commit deadbeef/);

    const { default: config } = (await import(join(repo, "config.ts"))) as { default: Parameters<typeof runtime>[0] };
    const rt = runtime(config);
    open.push(rt);
    rt.start();
    const id = rt.engine.start("tiny", { input: {} }, "test").routine.id;
    await until(() => rt.store.routines.get(id)?.status === "done", "done");
    const app = createHttpServer({ ...rt, about, versions });

    const res = await app.inject({ method: "GET", url: `/api/contracts/diff?from=running&to=${second}` });
    expect(res.statusCode).toBe(200);
    const body = res.json<DiffResponse>();
    expect(body.from).toMatchObject({ rev: "running", running: true, sha: first, repo: "my-flows" });
    expect(body.to).toMatchObject({ rev: second, running: false, sha: second });
    const tiny = body.diff.workflows.find((w) => w.name === "tiny");
    expect(tiny?.states.find((s) => s.state === "work")).toEqual({
      state: "work",
      status: "changed",
      changes: [{ path: "exits.finished.to", before: "done", after: "review" }],
    });
    expect(body.preview).toEqual([
      { workflow: "tiny", routines: 1, items: [expect.objectContaining({ routineId: id, visit: 1, state: "work", kind: "exit-retargeted", reason: "exit now leads to review", exit: "finished", status: "done" })] },
    ]);

    const same = await app.inject({ method: "GET", url: `/api/contracts/diff?from=${first}&to=running&workflow=tiny` });
    expect(same.json<DiffResponse>().diff.workflows.map((w) => w.status)).toEqual(["same"]);
    expect(same.json<DiffResponse>().preview).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/contracts/diff?from=running&to=nope" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/contracts/diff?from=running&to=running&workflow=missing" })).statusCode).toBe(404);

    // The same for an agent: `rudimentary inspect diff`, as Markdown.
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const env = process.env["RUDIMENTARY_URL"];
    process.env["RUDIMENTARY_URL"] = url;
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((s: string) => void lines.push(s));
    try {
      expect(await inspect(["diff", "--from", "running", "--to", second.slice(0, 12)])).toBe(0);
    } finally {
      log.mockRestore();
      if (env === undefined) delete process.env["RUDIMENTARY_URL"];
      else process.env["RUDIMENTARY_URL"] = env;
      await app.close();
    }
    const md = lines.join("\n");
    expect(md).toContain(`# Contract diff: my-flows running (${first.slice(0, 10)}) → ${second.slice(0, 10)}`);
    expect(md).toContain("### work (changed)\n- exits.finished.to: done → review");
    expect(md).toContain(`- ${id} visit 1 work (exit finished): exit now leads to review`);
  }, 60_000);
});
