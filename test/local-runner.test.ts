import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { harnessArgs, readEvents } from "../src/adapters/local/harness.ts";
import { LocalRunner, sessionKey } from "../src/adapters/local/runner.ts";
import { bwrapArgs, envFileText, runScript } from "../src/adapters/local/sandbox.ts";
import { nodeExec, systemClock } from "../src/adapters/system/index.ts";
import { createRuntime, defaultNotifier } from "../src/app/runtime.ts";
import type { Json } from "../src/core/json.ts";
import { tempDir } from "./helpers.ts";

describe("harness arguments", () => {
  it("claude: we choose the conversation id; resume and fork use it", () => {
    expect(harnessArgs("claude", { kind: "new", id: "A" }, "haiku", [])).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--session-id", "A", "--model", "haiku"]);
    expect(harnessArgs("claude", { kind: "resume", id: "A" }, "default", ["--x"]).slice(5)).toEqual(["--resume", "A", "--x"]);
    expect(harnessArgs("claude", { kind: "fork", from: "A", id: "B" }, undefined, []).slice(5)).toEqual(["--resume", "A", "--fork-session", "--session-id", "B"]);
  });
  it("pi: the same id resumes; a fork names its source", () => {
    expect(harnessArgs("pi", { kind: "resume", id: "A" }, "deepseek-flash", [])).toEqual(["-p", "--mode", "json", "--session-id", "A", "--model", "deepseek-flash"]);
    expect(harnessArgs("pi", { kind: "fork", from: "A", id: "B" }, undefined, []).slice(3)).toEqual(["--fork", "A", "--session-id", "B"]);
  });
});

describe("event streams", () => {
  const claude = [
    { type: "system", subtype: "init", session_id: "S", model: "claude-haiku-5-5", cwd: "/w" },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], usage: { input_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 3 } } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a\nb" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    { type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.01, usage: { input_tokens: 8, output_tokens: 5, cache_read_input_tokens: 200, cache_creation_input_tokens: 10 } },
  ].map((e) => JSON.stringify(e)).join("\n");

  it("claude: the prompt (not in the stream), the steps, the model and the usage", () => {
    const t = readEvents("claude", claude + "\nnot json\n", "list files", "2026-12-20T00:00:00.000Z");
    expect(t.conversation).toEqual([
      { who: "you", at: "2026-12-20T00:00:00.000Z", items: [{ kind: "text", text: "list files" }] },
      { who: "agent", at: null, items: [{ kind: "call", name: "Bash", input: { command: "ls" } }, { kind: "result", text: "a\nb", error: false }, { kind: "text", text: "done" }] },
    ]);
    expect(t.model).toBe("claude-haiku-5-5");
    expect(t.usage).toEqual({ input: 8, output: 5, cacheRead: 200, cacheWrite: 10, context: 114, messages: 2, costUsd: 0.01 });
    expect(t.error).toBeNull();
  });

  it("claude: an error result is the turn's verdict", () => {
    const t = readEvents("claude", JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "" }), null, null);
    expect(t.error).toBe("error_during_execution");
  });

  it("pi: message_end events, with the prompt as pi sent it", () => {
    const pi = [
      { type: "session", id: "S" },
      { type: "message_end", message: { role: "system", content: "" } },
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 } },
      { type: "message_update", usage: {} },
      { type: "message_end", message: { role: "assistant", provider: "deepseek", model: "deepseek-flash", content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }], usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, cost: { total: 0.001 } } } },
      { type: "message_end", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "x" }], isError: true } },
      { type: "message_end", message: { role: "assistant", provider: "deepseek", model: "deepseek-flash", content: [{ type: "text", text: "ok" }], usage: { input: 1, output: 1, cacheRead: 20, cacheWrite: 0, cost: { total: 0.002 } } } },
    ].map((e) => JSON.stringify(e)).join("\n");
    const t = readEvents("pi", pi, "hi", null);
    expect(t.conversation.map((c) => c.who)).toEqual(["you", "agent"]);
    expect(t.conversation[1]?.items).toEqual([{ kind: "call", name: "bash", input: { command: "ls" } }, { kind: "result", text: "x", error: true }, { kind: "text", text: "ok" }]);
    expect(t.model).toBe("deepseek/deepseek-flash");
    expect(t.usage).toMatchObject({ input: 11, output: 3, cacheRead: 25, context: 21, messages: 2 });
    expect(t.usage?.costUsd).toBeCloseTo(0.003);
  });
});

describe("sandbox", () => {
  it("mounts the system read-only, then the home, the read-write paths, and read-only ones over them", () => {
    const g = bwrapArgs({ home: "/d/home", envFile: "/d/env", cwd: "/wt/s", mounts: { rw: ["/wt/s", "/r/.git"], ro: ["/r/.git/hooks"] }, optional: ["/opt"] });
    const flat = g.map((x) => x.join(" "));
    expect(flat[0]).toBe("--ro-bind /usr /usr");
    const at = (s: string) => flat.indexOf(s);
    expect(at("--tmpfs /home")).toBeLessThan(at("--bind /d/home /home/agent"));
    expect(at("--bind /r/.git /r/.git")).toBeLessThan(at("--ro-bind /r/.git/hooks /r/.git/hooks"));
    expect(flat).toContain("--ro-bind /opt /opt");
    expect(flat.at(-2)).toBe("--chdir /wt/s");
    expect(flat.join(" ")).toContain("--clearenv");
  });

  it("mounts a read-only path before a read-write one inside it, and that one's hooks after it", () => {
    const g = bwrapArgs({ home: "/d/home", envFile: "/d/env", cwd: "/wt/s", mounts: { rw: ["/wt/s", "/g/r/.git"], ro: ["/g/r/.git/hooks", "/g/r", "/wt/s"] }, optional: [] });
    const flat = g.map((x) => x.join(" "));
    const at = (s: string) => flat.indexOf(s);
    expect(at("--ro-bind /g/r /g/r")).toBeLessThan(at("--bind /g/r/.git /g/r/.git"));
    expect(at("--bind /g/r/.git /g/r/.git")).toBeLessThan(at("--ro-bind /g/r/.git/hooks /g/r/.git/hooks"));
    // The same path asked both ways stays read-only, as before.
    expect(at("--bind /wt/s /wt/s")).toBeLessThan(at("--ro-bind /wt/s /wt/s"));
  });

  it("writes secrets to an env file, not the script", () => {
    expect(envFileText({ A: "x y", "B-C": "no", D: "it's" })).toBe("A='x y'\nD='it'\\''s'\n");
    const s = runScript({ command: [["claude", "-p"]], exitFile: "/t/exit", secrets: "/t/env", envFile: "/t/env", cwd: "/w" });
    expect(s).toContain("set -a; . /t/env; set +a");
    expect(s).toContain("rm -f /t/env\necho $code > /t/exit");
  });

  it("names sessions after their description", () => {
    expect(sessionKey("Chat: Plan the Q3 roadmap, please!")).toMatch(/^chat-plan-the-q3-roadmap-[0-9a-f]{6}$/);
    expect(sessionKey("!!!")).toMatch(/^agent-/);
  });
});

/** The real thing: systemd-run, bwrap, git; skipped where they are missing. */
const can = (() => {
  try {
    execFileSync("bwrap", ["--ro-bind", "/", "/", "true"]);
    execFileSync("systemctl", ["--user", "is-system-running"], { stdio: "ignore" });
    return true;
  } catch (e) {
    // is-system-running exits non-zero when "degraded", which is fine.
    return (e as { status?: number }).status === 1 && existsSync("/usr/bin/systemd-run");
  }
})();

describe.skipIf(!can)("local runner, for real", () => {
  it("runs a turn in a sandbox with two repos' worktrees, then resumes it", async () => {
    const root = tempDir();
    const repos = ["alpha", "beta"].map((r) => {
      const p = join(root, "git", r);
      execFileSync("git", ["init", "-q", "-b", "main", p]);
      writeFileSync(join(p, "README.md"), `# ${r}\n`);
      execFileSync("git", ["-C", p, "add", "."]);
      execFileSync("git", ["-C", p, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
      return p;
    });
    const secret = join(root, "elsewhere");
    mkdirSync(secret);
    writeFileSync(join(secret, "private.txt"), "nope");
    writeFileSync(join(root, "rules.md"), "Be brief.\n");
    mkdirSync(join(root, "login"));
    writeFileSync(join(root, "login", "auth.json"), "v1\n");
    // A stand-in for claude: it reports what it can see as claude's stream-json would.
    const fake = join(root, "bin", "fake-claude");
    mkdirSync(join(root, "bin"));
    writeFileSync(
      fake,
      `#!/bin/sh
prompt=$(cat)
say() { printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"%s"}]}}\\n' "$1"; }
printf '{"type":"system","subtype":"init","model":"fake-1"}\\n'
say "prompt=$prompt args=$*"
say "home=$HOME rules=$(cat ~/.claude/CLAUDE.md) token=$TOKEN"
echo agent > alpha/NEW.txt && git -C alpha add NEW.txt && git -C alpha -c user.name=a -c user.email=a@a commit -qm agent && say "committed"
if echo x > ${repos[0]}/.git/hooks/pre-commit 2>/dev/null; then say "hooks writable"; else say "hooks read-only"; fi
echo v2 >> ~/.state/auth.json && say "shared written"
if cat ${secret}/private.txt 2>/dev/null; then say "secret visible"; else say "secret hidden"; fi
printf '{"type":"result","subtype":"success","is_error":false,"result":"ok","total_cost_usd":0,"usage":{"input_tokens":1,"output_tokens":1}}\\n'
`,
      { mode: 0o755 },
    );
    const runner = new LocalRunner({
      exec: nodeExec,
      clock: systemClock,
      dir: join(root, "data"),
      worktrees: join(root, "wt"),
      config: { profiles: { fake: { harness: "claude", command: fake, instructions: [join(root, "rules.md")], env: { TOKEN: { command: ["echo", "t0k"] } }, shared: { ".state/auth.json": join(root, "login", "auth.json") } } } },
    });
    const wait = async (ref: Json) => {
      for (let i = 0; i < 100; i++) {
        const [s] = await runner.status([ref]);
        if (s?.status === "ended") return s;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("turn did not end");
    };
    const ref = await runner.start({ profile: "fake", description: "two repos", mode: "batch", repos, prompt: "go" });
    const s = await wait(ref);
    expect(s.exitCode).toBe(0);
    expect(s.model).toBe("fake-1");
    const text = await runner.transcript(ref);
    expect(text).toContain("prompt=go args=-p --output-format stream-json");
    expect(text).toContain("home=/home/agent rules=Be brief. token=t0k");
    expect(text).toContain("committed");
    expect(text).toContain("hooks read-only");
    expect(text).toContain("secret hidden");
    expect(text).toContain("shared written");
    expect(readFileSync(join(root, "login", "auth.json"), "utf8")).toBe("v1\nv2\n");
    const key = (ref as { key: string }).key;
    expect(execFileSync("git", ["-C", repos[0] ?? "", "log", "--oneline", key]).toString()).toContain("agent");
    expect(existsSync(join(root, "wt", key, "beta", "README.md"))).toBe(true);
    // The secrets file is gone once the turn has ended.
    expect(existsSync(join((ref as { turns: string[] }).turns[0] ?? "", "env"))).toBe(false);

    const again = await runner.start({ profile: "ignored", description: "two repos", mode: "batch", resume: ref, prompt: "more" });
    expect((again as { conv: string }).conv).toBe((ref as { conv: string }).conv);
    await wait(again);
    const all = await runner.conversation(again);
    expect(all?.filter((t) => t.who === "you").map((t) => t.items[0])).toEqual([{ kind: "text", text: "go" }, { kind: "text", text: "more" }]);
    expect(readFileSync(join((again as { turns: string[] }).turns[1] ?? "", "run.sh"), "utf8")).toContain("--resume");

    const archive = join(root, "archive");
    const writable = join(archive, "one-lane");
    const checker = join(root, "bin", "check");
    mkdirSync(archive);
    writeFileSync(join(archive, "unrelated.md"), "not for this turn");
    writeFileSync(checker, `#!/bin/sh
set -eu
git -C alpha show HEAD:NEW.txt
git -C beta show HEAD:README.md
printf 'source' > ${writable}/page.md
test ! -e ${archive}/unrelated.md
`, { mode: 0o755 });
    // Commits in the worktree of a clone it is also given to read: the clone, mounted read-only, must not cover the
    // git directory the worktree commits to; that directory's hooks stay read-only.
    const committer = join(root, "bin", "commit");
    writeFileSync(committer, `#!/bin/sh
set -eu
if echo x > ${repos[0]}/.git/hooks/pre-commit 2>/dev/null; then exit 3; fi
echo c > alpha/C.txt && git -C alpha add C.txt && git -C alpha -c user.name=a -c user.email=a@a commit -qm checker
`, { mode: 0o755 });
    const checkerRunner = new LocalRunner({
      exec: nodeExec, clock: systemClock, dir: join(root, "data"),
      config: { profiles: { checker: { harness: "pi", command: checker }, committer: { harness: "pi", command: committer } } },
    });
    const spec = { profile: "checker", description: "fresh checker", mode: "batch" as const, cwd: s.cwd ?? "", worktree: false, prompt: "check" };
    const fresh = await checkerRunner.start({ ...spec, write: [writable] });
    expect((await wait(fresh)).exitCode).toBe(0);
    expect(readFileSync(join(writable, "page.md"), "utf8")).toBe("source");
    const readOnly = await checkerRunner.start({ ...spec, read: [writable] });
    expect((await wait(readOnly)).exitCode).not.toBe(0);
    expect(readFileSync(join(writable, "page.md"), "utf8")).toBe("source");
    const reading = await checkerRunner.start({ ...spec, profile: "committer", read: [repos[0] ?? ""] });
    expect((await wait(reading)).exitCode).toBe(0);
    expect(execFileSync("git", ["-C", repos[0] ?? "", "log", "--oneline", key]).toString()).toContain("checker");
  }, 30_000);
});

describe("the default runner", () => {
  it("is the local runner, with a claude and a pi profile when the config names none", () => {
    const rt = createRuntime({ config: { modules: [] }, dataDir: ":memory:" });
    try {
      const r = rt.registry.runner(undefined);
      expect(r.name).toBe("local");
      expect(r.choices?.().profiles.map((p) => p.name)).toEqual(["claude", "pi"]);
      // ais stays available for workflows that name it.
      expect(rt.registry.runner("ais").name).toBe("ais");
    } finally {
      rt.store.close();
    }
  });
});

describe("the default notifier", () => {
  const calls: string[][] = [];
  const exec = { run: (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return Promise.resolve({ code: 0, stdout: "", stderr: "" }); } } as unknown as Parameters<typeof defaultNotifier>[1];

  it("is silent unless the config has ais, and RUDIMENTARY_NOTIFY=0 silences ais too", async () => {
    calls.length = 0;
    await defaultNotifier({ modules: [] }, exec, {}).notify("none");
    await defaultNotifier({ modules: [], ais: {} }, exec, { RUDIMENTARY_NOTIFY: "0" }).notify("off");
    expect(calls).toEqual([]);
    await defaultNotifier({ modules: [], ais: {} }, exec, {}).notify("hello");
    expect(calls).toEqual([["ais", "notify", "hello"]]);
  });
});
