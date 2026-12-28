import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHttpServer } from "../src/adapters/http/server.ts";
import { inspect } from "../src/app/inspect.ts";
import { describeRunning, rememberRun, sourceReader } from "../src/app/version.ts";
import ask from "../src/modules/inspect/index.ts";
import { defineConfig } from "../src/sdk/index.ts";
import { FakeRunner, runtime, until } from "./helpers.ts";

/** `rudimentary inspect` against a live server, as an agent runs it: with only the read-only token. */
describe("rudimentary inspect", () => {
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [ask], defaultRunner: "fake" }), { adapters: { runners: [runner] } });
  const about = describeRunning(new URL("../examples/rudimentary.config.ts", import.meta.url).pathname);
  const app = createHttpServer({ ...rt, about, runs: rememberRun(rt.store.kv, about), source: sourceReader(about), token: "full", readToken: "read" });
  let id = "";
  const env = { ...process.env };

  beforeAll(async () => {
    rt.start();
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    process.env["RUDIMENTARY_URL"] = url;
    process.env["RUDIMENTARY_TOKEN"] = "read";
    id = rt.engine.start("ask", { input: { question: "Why?", context: { workflow: "ask" } } }, "test").routine.id;
    await until(() => runner.started.length === 1, "agent started");
    rt.engine.signal(id, "turn", { answer: "Because.", sources: [{ label: "it", ref: { routine: id } }] }, "test");
    runner.end("s1", 0);
    await until(() => rt.store.routines.get(id)?.state === "idle", "answered");
  });
  afterAll(async () => {
    process.env = env;
    await app.close();
    await rt.stop();
  });

  async function run(...args: string[]): Promise<string> {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((s: string) => void lines.push(s));
    try {
      expect(await inspect(args)).toBe(0);
    } finally {
      log.mockRestore();
    }
    return lines.join("\n");
  }

  it("summarises a routine: where it is, why, what it waits on, its visits", async () => {
    const out = await run("routine", id);
    expect(out).toContain("workflow ask");
    expect(out).toContain("in idle");
    expect(out).toContain('waits for signal "ask"');
    expect(out).toMatch(/#1 answer .* → idle via answered/);
    expect(out).toMatch(/#2 idle .* here now/);
    expect(out).toContain("## Agent sessions");
  });

  it("opens one visit: data changed, sessions, waits, the code it ran", async () => {
    const out = await run("visit", id, "1");
    expect(out).toContain("# Visit #1");
    expect(out).toContain("left");
    expect(out).toContain("via exit answered");
    expect(out).toMatch(/code: rudimentary [0-9a-f]{10}/);
    expect(out).toContain("## Data changed in this visit");
    expect(out).toContain("turns:");
  });

  it("lists routines and finds them by text", async () => {
    expect(await run("routines", "--workflow", "ask")).toContain(id);
    expect(await run("routines", "--text", "nothing-like-this")).toContain("0 routine(s)");
  });

  it("shows a workflow, a state's contract and a field's writers and readers", async () => {
    expect(await run("workflows")).toMatch(/^ask {2}Ask {2}3 states/m);
    expect(await run("workflow", "ask")).toContain("answer [agent]");
    const st = await run("workflow", "ask", "--state", "answer");
    expect(st).toContain("writes: turns, pending, session");
    expect(st).toContain("answered → idle");
    expect(await run("workflow", "ask", "--field", "pending")).toContain("written by: answer, idle");
  });

  it("prints a transcript and a prompt", async () => {
    const sid = rt.store.sessions.list({ routineId: id })[0]?.id ?? "";
    expect(await run("transcript", sid)).toContain(`# Session ${sid}`);
    expect(await run("prompt", sid)).toContain("You must not change anything");
  });

  it("reads the code at a commit through the server, and names the checkouts", async () => {
    expect(await run("about")).toContain("inspect source PATH --repo rudimentary --at SHA");
    expect(await run("source", "package.json", "--repo", "rudimentary", "--at", "HEAD", "--lines", "1-3")).toContain(`   2    "name": "rudimentary"`);
    expect(await run("source", "--grep", "createHttpServer", "--repo", "rudimentary", "--at", "HEAD")).toContain("src/adapters/http/server.ts:");
    await expect(inspect(["source", "../etc/passwd", "--repo", "rudimentary", "--at", "HEAD"])).rejects.toThrow(/not a path inside the repo/);
    await expect(inspect(["source", "x", "--repo", "elsewhere", "--at", "HEAD"])).rejects.toThrow(/unknown repo/);
  });

  it("shows what changed between two commits, for a change's review", async () => {
    // Git's empty tree: a base every clone has, shallow or with a single commit.
    const base = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const res = await fetch(`${process.env["RUDIMENTARY_URL"] ?? ""}/api/source/diff?repo=rudimentary&from=${base}&to=${head}`, { headers: { authorization: "Bearer read" } });
    const d = (await res.json()) as { files: { path: string; additions: number }[]; patch: string; clipped: boolean };
    expect(res.status).toBe(200);
    expect(d.files.length).toBeGreaterThan(0);
    expect(d.patch.startsWith("diff --git")).toBe(true);
    const bad = await fetch(`${process.env["RUDIMENTARY_URL"] ?? ""}/api/source/diff?repo=rudimentary&from=--output=x&to=${head}`, { headers: { authorization: "Bearer read" } });
    expect(bad.status).toBe(400);
  });

  it("cannot change anything with the read-only token", async () => {
    const res = await fetch(`${process.env["RUDIMENTARY_URL"] ?? ""}/api/routines/${id}/signal`, {
      method: "POST",
      headers: { authorization: "Bearer read", "content-type": "application/json" },
      body: JSON.stringify({ name: "ask", data: { question: "sneaky" } }),
    });
    expect(res.status).toBe(403);
    expect(rt.store.routines.get(id)?.state).toBe("idle");
  });
});
