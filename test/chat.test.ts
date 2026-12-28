import { afterEach, describe, expect, it } from "vitest";
import { exploreState, formatReport } from "../src/app/explore.ts";
import type { AnyWorkflow } from "../src/core/define.ts";
import { describeWorkflow } from "../src/core/queries.ts";
import { chat, chatWorkflow, MESSAGE_MARKER, type ChatMessage, type ChatOptions } from "../src/modules/chat/index.ts";
import { defineConfig, space } from "../src/sdk/index.ts";
import { FakeRunner, runtime, tempDir, until } from "./helpers.ts";

type Rt = ReturnType<typeof runtime>;
const open: Rt[] = [];
afterEach(async () => {
  for (const rt of open.splice(0)) await rt.stop().catch(() => undefined);
});

const options: ChatOptions = {
  harnesses: [
    { profile: "claude", models: ["default", "opus", "sonnet"] },
    { profile: "pi", models: ["gpt-6-luna"] },
  ],
  repos: { acme: { backend: "/git/backend", org: "/git/org" } },
};

function start(input: Record<string, unknown> = {}, o: ChatOptions = options, inSpace: string | undefined = "acme") {
  const runner = new FakeRunner();
  const rt = runtime(defineConfig({ modules: [chat(o)], defaultRunner: "fake", spaces: [space("acme")] }), { adapters: { runners: [runner] }, cliCommand: "CLI" });
  open.push(rt);
  rt.start();
  const { routine } = rt.engine.start("chat", { input: { message: "Plan the export feature", ...input }, ...(inSpace ? { space: inSpace } : {}) }, "test");
  const get = () => rt.store.routines.get(routine.id);
  const messages = () => (get()?.data as { messages: ChatMessage[] }).messages;
  const data = () => get()?.data as { session: string | null };
  return { rt, runner, id: routine.id, get, messages, data };
}

describe("the chat workflow", () => {
  it("runs the first message as a headless turn in a scratch directory, with the CLI and the instructions before the message", async () => {
    const { runner, get, messages, data, rt, id } = start({ context: { routineId: "r1" } });
    await until(() => runner.started.length === 1, "the agent started");
    const spec = runner.started[0];
    expect(spec).toMatchObject({ mode: "batch", profile: "claude", worktree: false });
    expect(spec?.cwd).toMatch(/\/chat$/);
    expect(spec?.model).toBeUndefined();
    expect(spec?.prompt).toContain("`CLI inspect --help`");
    expect(spec?.prompt).toContain("--space acme");
    expect(spec?.prompt).toContain("`CLI inspect routine r1`");
    // The message comes last, after the marker the dashboard cuts at.
    expect(spec?.prompt?.trimEnd().endsWith(`${MESSAGE_MARKER}\n\nPlan the export feature`)).toBe(true);
    runner.end("s1", 0);
    await until(() => get()?.state === "idle", "the person's turn");
    const session = rt.store.sessions.list({ routineId: id })[0]?.id;
    expect(messages()).toMatchObject([{ text: "Plan the export feature", at: null, status: "replied", session }]);
    expect(data().session).toBe(session);
  });

  it("resumes the conversation with the next message as it is, and the model it asks for", async () => {
    const { rt, runner, id, get, messages } = start({ model: "opus" });
    await until(() => runner.started.length === 1, "first turn");
    expect(runner.started[0]?.model).toBe("opus");
    runner.end("s1", 0);
    await until(() => get()?.state === "idle", "idle");
    rt.engine.signal(id, "message", { text: "Now break it into tickets", model: "sonnet" }, "test");
    await until(() => runner.started.length === 2, "second turn");
    expect(runner.resumed(2)).toBe("s1");
    expect(runner.started[1]?.prompt).toBe("Now break it into tickets");
    expect(runner.started[1]?.model).toBe("sonnet");
    runner.end("s2", 0);
    await until(() => messages().length === 2, "second turn recorded");
    expect(messages()[1]).toMatchObject({ text: "Now break it into tickets", model: "sonnet", status: "replied" });
    expect(typeof messages()[1]?.at).toBe("number");
  });

  it("stops a turn on request and stays open", async () => {
    const { rt, runner, id, get, messages } = start();
    await until(() => runner.started.length === 1, "started");
    await until(() => rt.store.waits.pending({ routineId: id }).some((w) => JSON.stringify(w.spec).includes('"stop"')), "listening for stop");
    rt.engine.signal(id, "stop", {}, "test");
    await until(() => get()?.state === "idle", "idle");
    expect(runner.stopped).toEqual(["s1"]);
    expect(messages()[0]).toMatchObject({ status: "stopped" });
  });

  it("records a crashed first turn and starts the conversation afresh on the next message", async () => {
    const { rt, runner, id, get, messages, data } = start();
    await until(() => runner.started.length === 1, "started");
    runner.end("s1", 1);
    await until(() => get()?.state === "idle", "idle");
    expect(messages()[0]).toMatchObject({ status: "failed", note: "its session ended with exit code 1" });
    expect(data().session).toBeNull();
    rt.engine.signal(id, "message", { text: "Try again" }, "test");
    await until(() => runner.started.length === 2, "second turn");
    expect(runner.resumed(2)).toBeUndefined();
    expect(runner.started[1]?.prompt).toContain(MESSAGE_MARKER);
  });

  it("works in a worktree of one repo of its space, or worktrees of several, or in place", async () => {
    const one = start({ repos: ["backend"] });
    await until(() => one.runner.started.length === 1, "one repo");
    expect(one.runner.started[0]).toMatchObject({ cwd: "/git/backend", worktree: true });
    expect(one.runner.started[0]?.prompt).toContain("A git worktree of `backend`");
    const two = start({ repos: ["backend", "org"] });
    await until(() => two.runner.started.length === 1, "two repos");
    expect(two.runner.started[0]).toMatchObject({ repos: ["/git/backend", "/git/org"], worktree: true });
    const here = start({ repos: ["org"], worktree: false });
    await until(() => here.runner.started.length === 1, "in place");
    expect(here.runner.started[0]).toMatchObject({ cwd: "/git/org", worktree: false });
    expect(here.runner.started[0]?.prompt).toContain("not a worktree");
  });

  it("fails on a repo its space does not have, saying which it has", async () => {
    const { get } = start({ repos: ["nope"] });
    await until(() => get()?.status === "failed", "failed");
    expect(get()?.error).toContain("unknown repo nope in space acme; it has backend, org");
  });

  it("starts only harnesses it offers", () => {
    const { rt } = start();
    expect(() => rt.engine.start("chat", { input: { message: "hi", profile: "codex" } }, "test")).toThrow(/profile must be one of claude, pi/);
    expect(rt.engine.start("chat", { input: { message: "hi", profile: "pi" } }, "test").created).toBe(true);
  });

  it("migrates new chats to a sandbox without switching the runner of an old conversation", async () => {
    const dataDir = tempDir();
    const legacy = new FakeRunner("ais");
    const local = new FakeRunner("local");
    const adapters = { runners: [legacy, local] };
    const old = runtime(defineConfig({ modules: [chat(options)], defaultRunner: "ais" }), { dataDir, adapters });
    open.push(old);
    old.start();
    const input = { message: "hello", profile: "claude" };
    const id = old.engine.start("chat", { input }, "test").routine.id;
    await until(() => legacy.started.length === 1, "old turn");
    legacy.end("s1", 0);
    await until(() => old.store.routines.get(id)?.state === "idle", "old chat idle");
    await old.stop();
    open.splice(open.indexOf(old), 1);

    const config = defineConfig({ modules: [chat({ harnesses: [{ profile: "claude-sandbox", runner: "local", models: ["default"] }],
      profileAliases: { claude: "claude-sandbox" } })], defaultRunner: "local" });
    const rt = runtime(config, { dataDir, adapters });
    open.push(rt);
    rt.start();
    await until(() => rt.store.waits.pending({ routineId: id }).some((w) => w.key.endsWith(":signal:message")), "continued chat listening");
    rt.engine.signal(id, "message", { text: "please continue" }, "test");
    await until(() => legacy.started.length === 2, "legacy resume");
    expect(legacy.resumed(2)).toBe("s1");
    expect(local.started).toHaveLength(0);

    rt.engine.start("chat", { input }, "test");
    await until(() => local.started.length === 1, "new chat sandboxed");
    expect(local.started[0]?.profile).toBe("claude-sandbox");
  });

  it("closes when the person closes it", async () => {
    const { rt, runner, id, get } = start();
    await until(() => runner.started.length === 1, "started");
    runner.end("s1", 0);
    await until(() => get()?.state === "idle", "idle");
    rt.engine.signal(id, "close", {}, "test");
    await until(() => get()?.status === "done", "closed");
  });

  it("offers its harnesses, models and repos in its input schema", () => {
    const d = describeWorkflow(chatWorkflow(options) as unknown as AnyWorkflow);
    expect((d.input as Record<string, unknown>)["x-chat"]).toEqual({ harnesses: options.harnesses, repos: options.repos });
  });
});

describe("chat: the contract explorer, every state, every path", () => {
  for (const name of ["turn", "idle"]) {
    it(name, async () => {
      const r = await exploreState(chatWorkflow(options) as unknown as AnyWorkflow, name, { faults: true, maxPaths: 40 });
      expect(formatReport([r])).not.toContain("✗");
    }, 30_000);
  }
});
