import { join } from "node:path";
import { z } from "zod";
import type { Json } from "../../core/json.ts";
import type { AgentRunner, AgentSpec, SessionStatus } from "../../ports/runner.ts";
import type { Clock, Exec, FileSystem, Notifier } from "../../ports/system.ts";

/** The slice of `ais state` this adapter reads. Unknown fields are ignored. */
const aisState = z.object({
  sessions: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      exit_code: z.number().nullable().optional(),
      started_at: z.string().nullable().optional(),
      tmux: z.object({ pane_id: z.string().optional() }).partial().optional(),
      notifications: z
        .array(z.object({ message: z.string(), at: z.string(), seen: z.boolean().optional() }))
        .optional(),
    }),
  ),
});
type AisSession = z.infer<typeof aisState>["sessions"][number];

const refSchema = z.object({ pane: z.string(), startedAt: z.number(), id: z.string().nullable() });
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
}

/**
 * Runner adapter over ais: `ais run --tmux-session` opens a window and prints
 * its pane; `ais state` reports every session at once. Worktrees, profiles and
 * notifications stay ais's business.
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
    const args = ["run", spec.profile, "--tmux-session", spec.group ?? this.o.defaultGroup ?? "rudimentary", "-d", spec.description];
    if (spec.cwd) args.push("--cwd", spec.cwd);
    if (spec.worktree === true) args.push("--worktree");
    if (spec.worktree === false) args.push("--no-worktree");
    if (spec.repos?.length) args.push("--repos", spec.repos.join(","));
    if (spec.mode === "batch") args.push("--batch");
    if (spec.prompt !== undefined) {
      const file = join(this.o.promptDir, `${startedAt}-${globalThis.crypto.randomUUID().slice(0, 8)}.md`);
      await fs.writeText(file, spec.prompt);
      args.push("--prompt-file", file);
    }
    const res = await exec.run(this.o.bin ?? "ais", args, { timeoutMs: 30_000 });
    if (res.code !== 0) throw new Error(`ais run failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    const pane = res.stdout.trim().split("\n").pop()?.trim() ?? "";
    if (!/^%\d+$/.test(pane)) throw new Error(`ais run printed no pane id: ${JSON.stringify(res.stdout)}`);
    this.cache = undefined;
    const ref: Ref = { pane, startedAt, id: null };
    return ref;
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
      const unseen = (s.notifications ?? []).filter((n) => !n.seen).at(-1);
      // ais can mark a session dead in the moment between recording it and its
      // harness getting a pid, and revives it on a later read. A session that
      // ended for real has an exit code, so a dead one without an exit code
      // right after launch is still starting.
      const buriedAlive = s.status !== "active" && s.exit_code == null && now - ref.startedAt < (this.o.startGraceMs ?? 120_000);
      const out: SessionStatus = {
        status: s.status === "active" ? "active" : buriedAlive ? "starting" : "ended",
        exitCode: s.exit_code ?? null,
        attention: unseen ? { message: unseen.message, at: Date.parse(unseen.at) } : null,
        attachHint: `ais select ${s.id}`,
      };
      if (!ref.id) out.ref = { ...ref, id: s.id };
      return out;
    });
  }

  /** Close the session's tmux pane, which ends the harness. Only while ais still reports that session as active in that pane. */
  async stop(raw: Json): Promise<void> {
    const ref = refSchema.parse(raw);
    this.cache = undefined;
    const sessions = await this.state();
    const s = ref.id ? sessions.find((x) => x.id === ref.id) : this.byPane(sessions, ref);
    if (s?.status !== "active") return;
    const pane = s.tmux?.pane_id;
    if (!pane) return;
    const res = await this.o.exec.run("tmux", ["kill-pane", "-t", pane], { timeoutMs: 10_000 });
    if (res.code !== 0) throw new Error(`tmux kill-pane ${pane} failed: ${res.stderr.trim()}`);
    this.cache = undefined;
  }

  private byPane(sessions: AisSession[], ref: Ref): AisSession | undefined {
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
