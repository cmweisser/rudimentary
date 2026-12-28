// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { join } from "node:path";
import { z } from "zod";
import type { Json } from "../../core/json.ts";
import { ModelUnavailableError, type AgentRunner, type AgentSpec, type Conversation, type SessionStatus } from "../../ports/runner.ts";
import { parseConversation } from "./transcript.ts";
import type { Clock, Exec, FileSystem, Notifier } from "../../ports/system.ts";

/** The slice of `ais state` this adapter reads. Unknown fields are ignored. */
const aisState = z.object({
  sessions: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      profile: z.string().optional(),
      cwd: z.string().optional(),
      model: z.string().optional(),
      model_requested: z.string().optional(),
      usage: z
        .object({
          input: z.number(),
          output: z.number(),
          cache_read: z.number(),
          cache_write: z.number(),
          context: z.number(),
          messages: z.number(),
          cost_usd: z.number().optional(),
        })
        .optional()
        .catch(undefined),
      exit_code: z.number().nullable().optional(),
      started_at: z.string().nullable().optional(),
      pid: z.number().nullable().optional(),
      headless: z.boolean().optional(),
      tmux: z.object({ pane_id: z.string().optional() }).partial().optional(),
      notifications: z
        .array(z.object({ message: z.string(), at: z.string(), seen: z.boolean().optional() }))
        .optional(),
    }),
  ),
});
type AisSession = z.infer<typeof aisState>["sessions"][number];

/**
 * A tmux session has a pane until ais reports its id; a headless one has its id from the start and no pane.
 * `group`: the tmux session it belongs to (asked for, even when it ran headless), which a resumed run
 * inherits, so a take-over opens where the work's other windows are.
 */
const refSchema = z.object({
  pane: z.string().nullable(),
  startedAt: z.number(),
  id: z.string().nullable(),
  headless: z.boolean().default(false),
  group: z.string().nullable().default(null),
});
type Ref = z.infer<typeof refSchema>;

export interface AisRunnerOptions {
  exec: Exec;
  fs: FileSystem;
  clock: Clock;
  /** Where prompt files go; ais reads them with --prompt-file. */
  promptDir: string;
  /** tmux session new windows open in, unless the spec names one. */
  defaultGroup?: string;
  /** How long a session may stay invisible in `ais state` before it counts as failed to start. */
  startGraceMs?: number;
  bin?: string;
  /**
   * Batch runs go headless (`ais run --headless`, started in the background,
   * no tmux pane; the dashboard shows their transcript). Default true. Off,
   * they open a tmux window like interactive ones.
   */
  headless?: boolean;
  /** Where headless runs' launcher output goes (ais prints the session id there). Default: next to the prompts. */
  runDir?: string;
  /**
   * Extra harness arguments for interactive runs, by ais profile, e.g.
   * `{ claude: ["--remote-control"] }`: sessions you drive (and take-overs)
   * get them, batch turns and sessions started outside rudimentary do not.
   */
  interactiveArgs?: Record<string, string[]>;
}

/**
 * Runner adapter over ais. Interactive sessions: `ais run --tmux-session`
 * opens a window and prints its pane. Batch sessions: `ais run --headless`,
 * started in the background, prints the session id. `ais run --resume <id>`
 * continues a session's conversation. `ais state` reports every session at
 * once and `ais log --full` gives a transcript. Worktrees, profiles, harness
 * flags and notifications stay ais's business.
 */
export class AisRunner implements AgentRunner {
  readonly name = "ais";
  private cache: { at: number; sessions: AisSession[] } | undefined;

  private readonly o: AisRunnerOptions;

  constructor(options: AisRunnerOptions) {
    this.o = options;
  }

  async start(spec: AgentSpec): Promise<Json> {
    const { exec, fs, clock } = this.o;
    const startedAt = clock.now();
    const headless = spec.mode === "batch" && this.o.headless !== false;
    const args = ["run"];
    let extra: string[] = [];
    let group = spec.group;
    const from = spec.resume ?? spec.fork;
    if (from !== undefined) {
      const how = spec.resume !== undefined ? "--resume" : "--fork";
      const prev = refSchema.parse(from);
      group ??= prev.group ?? undefined;
      if (!prev.id) throw new Error(`cannot ${how.slice(2)} a session ais has not reported yet`);
      // ais takes extra harness arguments on a resume only after the session's own profile.
      const profile = spec.mode === "interactive" && this.o.interactiveArgs ? (await this.state()).find((s) => s.id === prev.id)?.profile : undefined;
      extra = (profile && this.o.interactiveArgs?.[profile]) || [];
      if (profile && extra.length) args.push(profile);
      args.push(how, prev.id, "-d", spec.description);
    } else {
      if (spec.mode === "interactive") extra = this.o.interactiveArgs?.[spec.profile] ?? [];
      args.push(spec.profile, "-d", spec.description);
      if (spec.cwd) args.push("--cwd", spec.cwd);
      if (spec.repos?.length) {
        if (spec.worktree === false) throw new Error("repos require worktrees; cannot use repos with worktree: false");
        args.push("--repos", spec.repos.join(","));
      } else {
        if (spec.worktree === true) args.push("--worktree");
        if (spec.worktree === false) args.push("--no-worktree");
      }
    }
    if (spec.model !== undefined) {
      const m = typeof spec.model === "string" ? { id: spec.model, fallback: [] } : spec.model;
      args.push("--model", m.id);
      if (m.fallback?.length) args.push("--model-fallback", m.fallback.join(","));
    }
    if (headless) args.push("--headless");
    else {
      args.push("--tmux-session", group ?? this.o.defaultGroup ?? "rudimentary");
      if (spec.mode === "batch") args.push("--batch");
    }
    const tag = `${String(startedAt)}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
    if (spec.prompt !== undefined) {
      const file = join(this.o.promptDir, `${tag}.md`);
      await fs.writeText(file, spec.prompt);
      args.push("--prompt-file", file);
    }
    if (extra.length) args.push("--", ...extra);
    this.cache = undefined;
    if (headless) return this.startHeadless(args, tag, startedAt, group);
    // Long enough for the model check (ais runs it before it opens the window).
    const res = await exec.run(this.o.bin ?? "ais", args, { timeoutMs: 180_000 });
    if (res.code === MODEL_UNAVAILABLE) throw new ModelUnavailableError(res.stderr.trim() || "model unavailable");
    if (res.code !== 0) throw new Error(`ais run failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    const pane = res.stdout.trim().split("\n").pop()?.trim() ?? "";
    if (!/^%\d+$/.test(pane)) throw new Error(`ais run printed no pane id: ${JSON.stringify(res.stdout)}`);
    const ref: Ref = { pane, startedAt, id: null, headless: false, group: group ?? null };
    return ref;
  }

  /** `ais run --headless` runs in the foreground until the agent is done, so it goes in the background; the first line it prints is the session id. */
  private async startHeadless(args: string[], tag: string, startedAt: number, group: string | undefined): Promise<Json> {
    const { exec, fs } = this.o;
    if (!exec.spawnDetached) throw new Error("this Exec cannot start background processes; headless runs need spawnDetached");
    const dir = this.o.runDir ?? join(this.o.promptDir, "..", "runs");
    const out = join(dir, `${tag}.out`);
    const err = join(dir, `${tag}.err`);
    // Runs started for a routine belong to no ais session, even if the server was started inside one.
    const child = await exec.spawnDetached(this.o.bin ?? "ais", args, { stdoutFile: out, stderrFile: err, env: { AIS_SESSION: "" } });
    let code: number | null | undefined;
    void child.exited.then((c) => (code = c));
    // Long enough for the model check, which ais runs before it prints the id.
    const deadline = Date.now() + 180_000;
    for (;;) {
      const id = (await readOr(fs, out)).split("\n")[0]?.trim() ?? "";
      if (/^[a-z0-9]+$/.test(id)) {
        const ref: Ref = { pane: null, startedAt, id, headless: true, group: group ?? null };
        return ref;
      }
      if (code !== undefined || Date.now() > deadline) {
        const why = (await readOr(fs, err)).trim() || `exit ${String(code)}`;
        if (code === MODEL_UNAVAILABLE) throw new ModelUnavailableError(why);
        throw new Error(`ais run --headless printed no session id: ${why}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async status(refs: Json[]): Promise<SessionStatus[]> {
    const sessions = await this.state();
    const now = this.o.clock.now();
    return refs.map((raw) => {
      const parsed = refSchema.safeParse(raw);
      if (!parsed.success) return unknown();
      const ref = parsed.data;
      const s = ref.id ? sessions.find((x) => x.id === ref.id) : this.byPane(sessions, ref);
      if (!s) {
        // Never showed up (ais failed in the window) or was pruned long after ending.
        const gone = ref.id !== null || now - ref.startedAt > (this.o.startGraceMs ?? 120_000);
        return gone ? { status: "ended", exitCode: null, attention: null, attachHint: null } : { ...unknown(), status: "starting" };
      }
      const unseen = s.headless ? undefined : (s.notifications ?? []).filter((n) => !n.seen).at(-1);
      // ais can mark a session dead in the moment between recording it and its
      // harness getting a pid, and revives it on a later read. A session that
      // ended for real has an exit code, so a dead one without an exit code
      // right after launch is still starting.
      const buriedAlive = s.status !== "active" && s.exit_code == null && now - ref.startedAt < (this.o.startGraceMs ?? 120_000);
      const out: SessionStatus = {
        status: s.status === "active" ? "active" : buriedAlive ? "starting" : "ended",
        exitCode: s.exit_code ?? null,
        attention: unseen ? { message: unseen.message, at: Date.parse(unseen.at) } : null,
        attachHint: s.status === "active" ? (s.headless ? `ais log ${s.id} -f` : `ais select ${s.id}`) : `ais restart ${s.id}`,
        model: s.model || "default",
        modelRequested: s.model_requested || null,
        cwd: s.cwd ?? null,
        ...(s.usage
          ? {
              usage: {
                input: s.usage.input,
                output: s.usage.output,
                cacheRead: s.usage.cache_read,
                cacheWrite: s.usage.cache_write,
                context: s.usage.context,
                messages: s.usage.messages,
                costUsd: s.usage.cost_usd ?? null,
              },
            }
          : {}),
      };
      if (!ref.id) out.ref = { ...ref, id: s.id };
      return out;
    });
  }

  /** End the session: close its tmux pane, or TERM a headless one's process. Only while ais still reports it active. */
  async stop(raw: Json): Promise<void> {
    const ref = refSchema.parse(raw);
    this.cache = undefined;
    const sessions = await this.state();
    const s = ref.id ? sessions.find((x) => x.id === ref.id) : this.byPane(sessions, ref);
    if (s?.status !== "active") return;
    if (s.headless) {
      if (!s.pid) return;
      const res = await this.o.exec.run("kill", ["-TERM", String(s.pid)], { timeoutMs: 10_000 });
      if (res.code !== 0) throw new Error(`kill ${String(s.pid)} failed: ${res.stderr.trim()}`);
      this.cache = undefined;
      return;
    }
    const pane = s.tmux?.pane_id;
    if (!pane) return;
    const res = await this.o.exec.run("tmux", ["kill-pane", "-t", pane], { timeoutMs: 10_000 });
    if (res.code !== 0) throw new Error(`tmux kill-pane ${pane} failed: ${res.stderr.trim()}`);
    this.cache = undefined;
  }

  /** `ais log <id> --full`: the conversation (all of it, for a resumed one); the run's own log where ais has no transcript. */
  async transcript(raw: Json): Promise<string | null> {
    const ref = refSchema.parse(raw);
    if (!ref.id) return null;
    const bin = this.o.bin ?? "ais";
    const full = await this.o.exec.run(bin, ["log", ref.id, "--full"], { timeoutMs: 20_000 });
    if (full.code === 0 && full.stdout.trim()) return full.stdout;
    const log = await this.o.exec.run(bin, ["log", ref.id], { timeoutMs: 20_000 });
    return log.code === 0 && log.stdout.trim() ? log.stdout : null;
  }

  /**
   * `ais log <id> --full --path`: the conversation files themselves (claude or
   * pi JSONL), read whole. Null when ais names no such file, e.g. a headless
   * run that only has its log.
   */
  async conversation(raw: Json): Promise<Conversation | null> {
    const ref = refSchema.parse(raw);
    if (!ref.id) return null;
    const res = await this.o.exec.run(this.o.bin ?? "ais", ["log", ref.id, "--full", "--path"], { timeoutMs: 20_000 });
    if (res.code !== 0) return null;
    const paths = res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.endsWith(".jsonl"));
    if (paths.length === 0) return null;
    const files = await Promise.all(paths.map((p) => readOr(this.o.fs, p)));
    return parseConversation(files.join("\n"));
  }

  private byPane(sessions: AisSession[], ref: Ref): AisSession | undefined {
    if (ref.pane === null) return undefined;
    // Pane ids are reused after a tmux restart, so only sessions started around our launch count.
    return sessions
      .filter((s) => s.tmux?.pane_id === ref.pane && Date.parse(s.started_at ?? "") >= ref.startedAt - 60_000)
      .sort((a, b) => Date.parse(b.started_at ?? "") - Date.parse(a.started_at ?? ""))[0];
  }

  private async state(): Promise<AisSession[]> {
    const now = this.o.clock.now();
    if (this.cache && now - this.cache.at < 2000) return this.cache.sessions;
    const res = await this.o.exec.run(this.o.bin ?? "ais", ["state"], { timeoutMs: 20_000 });
    if (res.code !== 0) throw new Error(`ais state failed: ${res.stderr.trim()}`);
    const sessions = aisState.parse(JSON.parse(res.stdout)).sessions;
    this.cache = { at: now, sessions };
    return sessions;
  }
}

/** What `ais run` exits with when none of the models it was allowed is available. */
const MODEL_UNAVAILABLE = 4;

async function readOr(fs: FileSystem, path: string): Promise<string> {
  try {
    return await fs.readText(path);
  } catch {
    return "";
  }
}

function unknown(): SessionStatus {
  return { status: "unknown", exitCode: null, attention: null, attachHint: null };
}

export function aisNotifier(exec: Exec, bin = "ais"): Notifier {
  return {
    async notify(message) {
      // Engine notifications belong to no ais session, even if the server was started inside one.
      await exec.run(bin, ["notify", message], { timeoutMs: 10_000, env: { AIS_SESSION: "" } });
    },
  };
}
