import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../src/adapters/http/server.ts";
import { exploreState, formatReport } from "../src/app/explore.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import ask, { ask as askWith, askWorkflow, AskAnswer, contextText, type AskTurn } from "../src/modules/inspect/index.ts";
import { defineConfig } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

function start(question = "Why is routine r1 stuck?", context = { routineId: "r1", state: "lanes" }) {
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [ask], defaultRunner: "fake" }), { adapters: { runners: [runner] }, inspectCommand: "INSPECT" });
  open.push(rt);
  rt.start();
  const { routine } = rt.engine.start("ask", { input: { question, context } }, "test");
  const get = () => rt.store.routines.get(routine.id);
  const turns = () => (get()?.data as { turns: AskTurn[] }).turns;
  return { rt, runner, id: routine.id, get, turns };
}

const answer = { answer: "It waits for a decision with no failing lane.", sources: [{ label: "visit #4", ref: { routine: "r1", visit: 4 } }] };

describe("the ask workflow", () => {
  it("runs one read-only agent turn and keeps the answer with its sources", async () => {
    const { rt, runner, id, get, turns } = start();
    await until(() => runner.started.length === 1, "the agent started");
    const spec = runner.started[0];
    expect(spec?.mode).toBe("batch");
    expect(spec?.worktree).toBe(false);
    expect(spec?.cwd).toMatch(/\/ask$/);
    // The prompt: the question, where it was asked, the tools, the rule and the answer's shape.
    expect(spec?.prompt).toContain("Why is routine r1 stuck?");
    expect(spec?.prompt).toContain("routine `r1`");
    expect(spec?.prompt).toContain("`INSPECT routine ID`");
    expect(spec?.prompt).toContain("You must not change anything");
    expect(spec?.prompt).toContain("--data-file answer-1.json");
    // A source that is not a ref is refused, so the agent hears why and can send it again.
    expect(() => rt.engine.signal(id, "turn", { answer: "x", sources: [{ label: "a file", ref: { path: "x.ts" } }] }, "test")).toThrow();
    rt.engine.signal(id, "turn", answer, "test");
    runner.end("s1", 0);
    await until(() => get()?.state === "idle", "open for a follow-up");
    expect(turns()).toMatchObject([{ question: "Why is routine r1 stuck?", ok: true, answer: answer.answer, sources: answer.sources, session: rt.store.sessions.list({ routineId: id })[0]?.id }]);
  });

  it("continues the conversation for a follow-up", async () => {
    const { rt, runner, id, get, turns } = start();
    await until(() => runner.started.length === 1, "first turn");
    rt.engine.signal(id, "turn", answer, "test");
    runner.end("s1", 0);
    await until(() => get()?.state === "idle", "idle");
    rt.engine.signal(id, "ask", { question: "And what would fix it?" }, "test");
    await until(() => runner.started.length === 2, "second turn");
    expect(runner.resumed(2)).toBe("s1");
    expect(runner.started[1]?.prompt).toContain("A follow-up question");
    expect(runner.started[1]?.prompt).toContain("And what would fix it?");
    expect(runner.started[1]?.prompt).toContain("--data-file answer-2.json");
    rt.engine.signal(id, "turn", { answer: "Retry the lane.", sources: [] }, "test");
    runner.end("s2", 0);
    await until(() => turns().length === 2, "second answer");
    expect(turns()[1]).toMatchObject({ question: "And what would fix it?", answer: "Retry the lane.", ok: true });
    expect(turns()[1]?.askedAt).toEqual(expect.any(Number));
  });

  it("records a turn without an answer, and stays open", async () => {
    const { runner, get, turns } = start();
    await until(() => runner.started.length === 1, "started");
    runner.end("s1", 0);
    await until(() => get()?.state === "idle", "idle");
    expect(turns()[0]).toMatchObject({ ok: false });
    expect(turns()[0]?.sources[0]?.ref).toHaveProperty("session");
    expect(turns()[0]?.answer).toContain("ended without sending one");
  });

  it("closes after a quiet while", async () => {
    const runner = new FakeRunner();
    const rt = runtime(defineConfig({ modules: [askWith({ idle: "100ms", pool: "agents" })], defaultRunner: "fake", pools: [{ name: "agents", limit: 1 }] }), { adapters: { runners: [runner] } });
    open.push(rt);
    rt.start();
    const { routine } = rt.engine.start("ask", { input: { question: "q" } }, "test");
    await until(() => runner.started.length === 1, "started");
    rt.engine.signal(routine.id, "turn", answer, "test");
    runner.end("s1", 0);
    await until(() => rt.store.routines.get(routine.id)?.status === "done", "closed");
  });

  it("says where it was asked from", () => {
    expect(contextText({})).toContain("not from any page");
    expect(contextText({ workflow: "research", state: "lanes", field: "criteria" })).toContain("workflow `research`, state `lanes`, data field `criteria`");
  });

  it("accepts every kind of source ref, and nothing else", () => {
    const ok = [{ routine: "a" }, { routine: "a", visit: 2 }, { session: "s" }, { document: "plan", routine: "a" }, { workflow: "w", state: "s" }, { workflow: "w", field: "f" }, { repo: "flows", sha: "abc1234", path: "x.ts", line: 3 }, { url: "https://x" }];
    for (const ref of ok) expect(AskAnswer.safeParse({ answer: "a", sources: [{ label: "l", ref }] }).success).toBe(true);
    for (const ref of [{ path: "x.ts" }, { repo: "flows", sha: "main", path: "x.ts" }, { routine: "a", extra: 1 }]) expect(AskAnswer.safeParse({ answer: "a", sources: [{ label: "l", ref }] }).success).toBe(false);
  });
});

describe("ask: the contract explorer", () => {
  for (const name of ["answer", "idle"]) {
    it(name, async () => {
      // Idle closes on a timeout. In answer, cover a result and an agent ending
      // without one; the batch-turn tests exercise the retry search separately.
      const r = await exploreState(askWorkflow() as unknown as AnyWorkflow, name, { faults: name === "idle", maxPaths: 40 });
      expect(formatReport([r])).not.toContain("✗");
    }, 30_000);
  }
});

describe("the read-only token", () => {
  it("reads, and is refused anything else; the full token still writes", async () => {
    const rt = runtime(defineConfig({ modules: [ask] }));
    open.push(rt);
    const app = createHttpServer({ ...rt, token: "full", readToken: "read" });
    const as = (token: string, method: "GET" | "POST", url: string) =>
      app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(method === "POST" ? { payload: { workflow: "ask", input: { question: "q" } } } : {}) });
    expect((await as("read", "GET", "/api/workflows")).statusCode).toBe(200);
    expect((await as("read", "POST", "/api/routines")).statusCode).toBe(403);
    expect((await as("wrong", "GET", "/api/workflows")).statusCode).toBe(401);
    expect((await as("full", "POST", "/api/routines")).statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: "/api/routines?workflow=ask", headers: { authorization: "Bearer read" } })).json()).toHaveLength(1);
  });

  it("restricts its holder even when the server has no full token", async () => {
    const rt = runtime(defineConfig({ modules: [ask] }));
    open.push(rt);
    const app = createHttpServer({ ...rt, readToken: "read" });
    const post = (headers: Record<string, string>) => app.inject({ method: "POST", url: "/api/routines", headers, payload: { workflow: "ask", input: { question: "q" } } });
    expect((await post({ authorization: "Bearer read" })).statusCode).toBe(403);
    expect((await post({})).statusCode).toBe(201);
  });
});
