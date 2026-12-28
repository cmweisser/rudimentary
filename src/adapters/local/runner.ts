// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { cp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { AgentEnvValue, LocalAgentProfile, LocalRunnerConfig } from "../../core/define.ts";
import type { Json } from "../../core/json.ts";
import type { AgentChoices, AgentRunner, AgentSpec, Conversation, SessionStatus } from "../../ports/runner.ts";
import type { Clock, Exec } from "../../ports/system.ts";
import { harnessArgs, readEvents, type Continuation, type HarnessName, type TurnEvents } from "./harness.ts";
import { bwrapArgs, envFileText, insideCommand, runScript, sandboxEnv, type Mounts } from "./sandbox.ts";

/**
 * A session's handle. `key` names the session's directory (its home, its
 * turns) and its worktrees' branch; `conv` is the harness's conversation id,
 * which we choose. `turns`: every turn's directory whose events make up this
 * conversation, oldest first; the last is this session's own.
 */
const refSchema = z.object({
  v: z.literal(1),
  key: z.string(),
  profile: z.string(),
  harness: z.enum(["claude", "pi"]),
  sandbox: z.boolean(),
  conv: z.string(),
  home: z.string(),
  cwd: z.string(),
  place: z.object({ rw: z.array(z.string()), ro: z.array(z.string()) }),
  turns: z.array(z.string()),
  unit: z.string(),
  startedAt: z.number(),
  model: z.string().nullable(),
});
type Ref = z.infer<typeof refSchema>;

export interface LocalRunnerOptions {
  exec: Exec;
  clock: Clock;
  config: LocalRunnerConfig;
  /** Where sessions keep their homes and turns: `<dir>/<key>/{home,turns/<turn>}`. */
  dir: string;
  /** Where worktrees go unless the config's `worktreeBase` says otherwise: `<worktrees>/<key>/<repo>`. Default `<dir>/../worktrees`. */
  worktrees?: string;
  /** What every sandboxed agent sees read-only so it can reach this instance: the CLI's checkout, the token files. */
  agentReads?: string[];
  /** PATH for turns that run on the host (a systemd unit gets the user manager's, which is short). */
  hostPath?: string;
  /** How long a unit may be missing right after its start before the turn counts as ended. */
  startGraceMs?: number;
  /** Executables; overridable for tests. */
  bin?: { systemdRun?: string; systemctl?: string; bwrap?: string; git?: string };
}

/**
 * Runner adapter that starts the harness itself: each turn is a transient
 * systemd user unit (it outlives the server, and systemd says whether it
 * runs), running a script that starts claude or pi headless, inside a
 * bubblewrap sandbox unless the profile says otherwise. The harness's event
 * stream goes to a file this runner owns, which is the transcript; the
 * script writes the exit code next to it. Nothing is read from the host's
 * agent setup: each session's home holds the profile's instructions and
 * skills only.
 */
/** The models offered for switching an agent, when the config names none. */
const DEFAULT_MODELS: Record<LocalAgentProfile["harness"], string[]> = { claude: ["default", "opus", "sonnet", "haiku"], pi: ["default"] };

/** A profile's family by its name: without the harness prefix (`pi-research` → `research`). */
export function familyOf(name: string, harness: string): string {
  return name.startsWith(`${harness}-`) ? name.slice(harness.length + 1) : name;
}

export class LocalRunner implements AgentRunner {
  readonly name = "local";
  readonly supportsInteractive = false;
  private readonly o: LocalRunnerOptions;
  private readonly ended = new Map<string, TurnEvents>();

  constructor(options: LocalRunnerOptions) {
    this.o = options;
  }

  choices(): AgentChoices {
    const profiles = Object.entries(this.o.config.profiles).map(([name, p]) => ({ name, harness: p.harness, family: p.family ?? familyOf(name, p.harness) }));
    const used = [...new Set(profiles.map((p) => p.harness))];
    const models = (h: LocalAgentProfile["harness"]) => this.o.config.models?.[h] ?? DEFAULT_MODELS[h];
    return { harnesses: used.map((name) => ({ name, models: models(name) })), profiles };
  }

  async start(spec: AgentSpec): Promise<Json> {
    if (spec.mode !== "batch") throw new Error("the local runner runs batch turns only; interactive sessions run on ais");
    if (spec.prompt === undefined) throw new Error("the local runner needs a prompt: a headless turn has nobody to type one");
    const startedAt = this.o.clock.now();
    const from = spec.resume ?? spec.fork;
    const prev = from === undefined ? undefined : refSchema.parse(from);
    const profileName = prev?.profile ?? spec.profile;
    const profile = this.profile(profileName);
    const harness = profile.harness;
    if (prev && prev.harness !== harness) throw new Error(`profile ${profileName} is now ${harness}, but the session ran on ${prev.harness}`);
    const key = spec.resume !== undefined && prev ? prev.key : sessionKey(spec.description);
    const sandbox = profile.sandbox !== false;
    const home = prev && spec.resume !== undefined ? prev.home : join(this.o.dir, key, "home");
    if (prev && spec.fork !== undefined) await cp(prev.home, home, { recursive: true });
    const cont: Continuation =
      !prev ? { kind: "new", id: crypto.randomUUID() } : spec.resume !== undefined ? { kind: "resume", id: prev.conv } : { kind: "fork", from: prev.conv, id: crypto.randomUUID() };
    const where = prev ? { cwd: prev.cwd, place: prev.place } : await this.place(spec, key);
    await this.prepareHome(home, profile, sandbox);

    const turnName = `${String(startedAt)}-${crypto.randomUUID().slice(0, 4)}`;
    const turn = join(this.o.dir, key, "turns", turnName);
    await mkdir(turn, { recursive: true });
    const unit = `rudimentary-${key}-${turnName}.service`;
    const model = spec.model === undefined ? (prev?.model ?? null) : typeof spec.model === "string" ? spec.model : spec.model.id;
    const command = [profile.command ?? harness, ...harnessArgs(harness, cont, model ?? undefined, profile.args ?? [])];
    const envFile = join(turn, "env");
    await writeFile(envFile, envFileText(await this.env(profile, sandbox, home)), { mode: 0o600 });
    await writeFile(join(turn, "prompt.md"), spec.prompt);
    await writeFile(join(turn, "meta.json"), JSON.stringify({ harness, at: new Date(startedAt).toISOString(), profile: profileName, sandbox, cwd: where.cwd }));
    const exitFile = join(turn, "exit");
    let script: string;
    if (sandbox) {
      const mounts = await this.mounts(where.place, profile);
      const optional = await existing(["/opt", "/run/systemd/resolve"]);
      const bw = bwrapArgs({ home, envFile, cwd: where.cwd, mounts, optional });
      script = runScript({ command: [[this.o.bin?.bwrap ?? "bwrap"], ...bw, insideCommand(command)], exitFile, secrets: envFile });
    } else {
      script = runScript({ command: [command], exitFile, secrets: envFile, envFile, cwd: where.cwd });
    }
    const scriptFile = join(turn, "run.sh");
    await writeFile(scriptFile, script, { mode: 0o700 });

    const props = [
      `StandardInput=file:${join(turn, "prompt.md")}`,
      `StandardOutput=append:${join(turn, "events.jsonl")}`,
      `StandardError=append:${join(turn, "stderr.log")}`,
      ...(profile.memoryMax ? [`MemoryMax=${profile.memoryMax}`] : []),
      ...(profile.runtimeMax ? [`RuntimeMaxSec=${profile.runtimeMax}`] : []),
    ];
    const args = ["--user", `--unit=${unit}`, "--collect", "--quiet", "--service-type=exec", `--description=rudimentary: ${spec.description}`, ...props.flatMap((p) => ["-p", p]), "--", "/bin/sh", scriptFile];
    const res = await this.o.exec.run(this.o.bin?.systemdRun ?? "systemd-run", args, { timeoutMs: 30_000 });
    if (res.code !== 0) throw new Error(`systemd-run failed (${String(res.code)}): ${res.stderr.trim() || res.stdout.trim()}`);
    const ref: Ref = {
      v: 1,
      key,
      profile: profileName,
      harness,
      sandbox,
      conv: cont.id,
      home,
      cwd: where.cwd,
      place: where.place,
      turns: [...(prev?.turns ?? []), turn],
      unit,
      startedAt,
      model,
    };
    return ref;
  }

  async status(raws: Json[]): Promise<SessionStatus[]> {
    const refs = raws.map((r) => refSchema.safeParse(r));
    // systemd first, then the exit files: a turn that ends in between is seen as ended, never as vanished.
    const units = refs.flatMap((r) => (r.success && !this.ended.has(r.data.unit) ? [r.data.unit] : []));
    const active = units.length ? await this.activeUnits(units) : new Set<string>();
    const now = this.o.clock.now();
    return Promise.all(
      refs.map(async (r): Promise<SessionStatus> => {
        if (!r.success) return { status: "unknown", exitCode: null, attention: null, attachHint: null };
        const ref = r.data;
        const turn = ref.turns.at(-1) ?? "";
        const base = { attention: null, cwd: ref.cwd, model: ref.model ?? "default", modelRequested: ref.model };
        if (active.has(ref.unit)) return { ...base, status: "active", exitCode: null, attachHint: `tail -f ${join(turn, "events.jsonl")}` };
        const exit = await readOr(join(turn, "exit"));
        if (exit === null && now - ref.startedAt < (this.o.startGraceMs ?? 15_000)) return { ...base, status: "starting", exitCode: null, attachHint: null };
        const events = await this.turnEvents(ref.harness, turn, ref.unit);
        const code = exit === null ? null : Number(exit.trim());
        return {
          ...base,
          status: "ended",
          exitCode: code !== null && Number.isFinite(code) ? code : null,
          attachHint: null,
          model: events.model ?? ref.model ?? "default",
          usage: events.usage,
        };
      }),
    );
  }

  async stop(raw: Json): Promise<void> {
    const ref = refSchema.parse(raw);
    const res = await this.o.exec.run(this.o.bin?.systemctl ?? "systemctl", ["--user", "stop", ref.unit], { timeoutMs: 30_000 });
    if (res.code !== 0 && !/not loaded|not found/i.test(res.stderr)) throw new Error(`systemctl stop ${ref.unit} failed: ${res.stderr.trim()}`);
  }

  async conversation(raw: Json): Promise<Conversation | null> {
    const ref = refSchema.parse(raw);
    const out: Conversation = [];
    for (const turn of ref.turns) out.push(...(await this.turnEvents(ref.harness, turn, null)).conversation);
    return out.length ? out : null;
  }

  async transcript(raw: Json): Promise<string | null> {
    const c = await this.conversation(raw);
    if (!c) return null;
    return c
      .map((t) => {
        const body = t.items.map((i) => (i.kind === "text" ? i.text : i.kind === "call" ? `→ ${i.name} ${JSON.stringify(i.input)}` : `${i.error ? "✗" : "←"} ${i.text}`));
        return `## ${t.who}\n\n${body.join("\n\n")}`;
      })
      .join("\n\n");
  }

  /** One turn's events, read whole; cached once the turn has ended (`unit` given). A failed turn's stderr shows as an error. */
  private async turnEvents(harness: HarnessName, turn: string, unit: string | null): Promise<TurnEvents> {
    const cached = unit ? this.ended.get(unit) : undefined;
    if (cached) return cached;
    const meta = JSON.parse((await readOr(join(turn, "meta.json"))) ?? "{}") as { at?: string };
    const prompt = await readOr(join(turn, "prompt.md"));
    const events = readEvents(harness, (await readOr(join(turn, "events.jsonl"))) ?? "", prompt, meta.at ?? null);
    const exit = await readOr(join(turn, "exit"));
    const failed = exit === null || exit.trim() !== "0";
    const stderr = ((await readOr(join(turn, "stderr.log"))) ?? "").trim();
    const why = events.error ?? (failed && stderr ? stderr.split("\n").slice(-20).join("\n") : null);
    if (why) events.conversation.push({ who: "agent", at: null, items: [{ kind: "result", text: why, error: true }] });
    if (unit) this.ended.set(unit, events);
    return events;
  }

  private async activeUnits(units: string[]): Promise<Set<string>> {
    const res = await this.o.exec.run(this.o.bin?.systemctl ?? "systemctl", ["--user", "show", "-p", "Id", "-p", "ActiveState", ...units], { timeoutMs: 20_000 });
    // A collected transient unit may be missing while another is still live.
    // systemctl reports missing units as code 1, but still lists the live ones.
    if (res.code !== 0 && !(res.code === 1 && /could not be found|not found/i.test(res.stderr))) {
      throw new Error(`systemctl show failed: ${res.stderr.trim()}`);
    }
    const active = new Set<string>();
    for (const block of res.stdout.split(/\n\s*\n/)) {
      const id = /^Id=(.*)$/m.exec(block)?.[1];
      const state = /^ActiveState=(.*)$/m.exec(block)?.[1];
      if (id && (state === "active" || state === "activating" || state === "deactivating" || state === "reloading")) active.add(id);
    }
    return active;
  }

  private profile(name: string): LocalAgentProfile {
    const p = this.o.config.profiles[name];
    if (!p) throw new Error(`unknown local agent profile: ${name} (known: ${Object.keys(this.o.config.profiles).join(", ") || "none"})`);
    return p;
  }

  /**
   * Where the session works, decided once at its start: fresh worktrees
   * (side by side under `<base>/<key>/` for several repos), the checkout
   * itself, or a scratch directory. Every repository's git directory is
   * writable (commits land there) but its hooks and config are not, so an
   * agent cannot leave code behind that later runs on the host.
   */
  private async place(spec: AgentSpec, key: string): Promise<{ cwd: string; place: Mounts }> {
    const base = expand(this.o.config.worktreeBase ?? this.o.worktrees ?? join(this.o.dir, "..", "worktrees"));
    const rw: string[] = [];
    const ro: string[] = [];
    const repos: string[] = [];
    let cwd: string;
    if (spec.repos?.length) {
      if (spec.worktree === false) throw new Error("repos require worktrees; cannot use repos with worktree: false");
      cwd = join(base, key);
      for (const r of spec.repos) repos.push(await this.worktree(expand(r), join(cwd, basename(expand(r))), key));
      rw.push(cwd);
    } else if (spec.cwd && spec.worktree === true) {
      const dir = join(base, key);
      cwd = await this.worktree(expand(spec.cwd), join(dir, basename(expand(spec.cwd))), key);
      repos.push(cwd);
      rw.push(dir);
    } else if (spec.cwd) {
      cwd = expand(spec.cwd);
      await mkdir(cwd, { recursive: true });
      repos.push(cwd);
      // A fresh checker may be given the maker's multi-repo directory, not
      // a continuation handle. Mount the git metadata of its child worktrees.
      if (!(await exists(join(cwd, ".git")))) {
        for (const entry of await readdir(cwd, { withFileTypes: true })) {
          const child = join(cwd, entry.name);
          if (entry.isDirectory() && await stat(join(child, ".git")).then((s) => s.isFile(), () => false)) repos.push(child);
        }
      }
      rw.push(cwd);
    } else {
      cwd = join(this.o.dir, key, "work");
      await mkdir(cwd, { recursive: true });
      rw.push(cwd);
    }
    for (const r of repos) {
      if (!(await exists(join(r, ".git")))) continue;
      const common = await this.gitCommonDir(r);
      if (!common) continue;
      if (!rw.some((p) => within(common, p))) rw.push(common);
      ro.push(...(await existing([join(common, "hooks"), join(common, "config")])));
    }
    if (spec.workDir) {
      await mkdir(spec.workDir, { recursive: true });
      rw.push(spec.workDir);
    }
    for (const r of spec.write ?? []) {
      const p = expand(r);
      await mkdir(p, { recursive: true });
      rw.push(p);
    }
    for (const r of spec.read ?? []) {
      const p = expand(r);
      ro.push(p);
      const common = await exists(join(p, ".git")) ? await this.gitCommonDir(p) : null;
      if (common && !within(common, p)) ro.push(common);
    }
    return { cwd, place: { rw: dedupe(rw), ro: dedupe(ro) } };
  }

  /** A new worktree of `repo` at `path`, on branch `branch`, from the remote's default branch (fetched), else the checkout's HEAD. */
  private async worktree(repo: string, path: string, branch: string): Promise<string> {
    const git = (args: string[], timeoutMs = 60_000) => this.o.exec.run(this.o.bin?.git ?? "git", ["-C", repo, ...args], { timeoutMs });
    if (await exists(join(path, ".git"))) return path;
    await git(["fetch", "--quiet", "origin"], 120_000);
    const head = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const from = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : "HEAD";
    const has = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    const res = has.code === 0 ? await git(["worktree", "add", path, branch]) : await git(["worktree", "add", "--no-track", "-b", branch, path, from]);
    if (res.code !== 0) throw new Error(`git worktree add ${path} failed: ${res.stderr.trim()}`);
    return path;
  }

  private async gitCommonDir(dir: string): Promise<string | null> {
    const git = (args: string[]) => this.o.exec.run(this.o.bin?.git ?? "git", ["-C", dir, ...args], { timeoutMs: 20_000 });
    const res = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const common = res.stdout.trim();
    if (res.code !== 0 || !common) return null;
    if (!within(common, dir)) {
      // Do not follow a .git pointer planted in a scratch directory to
      // another checkout; a linked worktree must be registered there.
      const registered = await git(["worktree", "list", "--porcelain", "-z"]);
      if (registered.code !== 0 || !registered.stdout.split("\0").includes(`worktree ${dir}`)) return null;
    }
    return common;
  }

  /** The session's mounts plus the profile's own and what reaching this instance takes; only paths that exist (bwrap fails on others). */
  private async mounts(place: Mounts, profile: LocalAgentProfile): Promise<Mounts> {
    const cmd = profile.command && isAbsolute(profile.command) && !/^\/(usr|opt)\//.test(profile.command) ? [profile.command] : [];
    return {
      rw: await existing(dedupe([...place.rw, ...(profile.rw ?? []).map(expand), ...Object.values(profile.shared ?? {}).map((f) => dirname(expand(f)))])),
      ro: await existing(dedupe([...(this.o.agentReads ?? []), ...(profile.ro ?? []).map(expand), ...cmd, ...place.ro])),
    };
  }

  /**
   * The session's home: the profile's instructions and skills, written
   * afresh at every turn (a profile change applies from the next one), and
   * for the sandbox a git config with your identity and `gh` for GitHub.
   */
  private async prepareHome(home: string, profile: LocalAgentProfile, sandbox: boolean): Promise<void> {
    const cfg = profile.harness === "claude" ? join(home, ".claude") : join(home, ".pi", "agent");
    await mkdir(cfg, { recursive: true });
    const texts = await Promise.all((profile.instructions ?? []).map((f) => readFile(expand(f), "utf8")));
    await writeFile(join(cfg, profile.harness === "claude" ? "CLAUDE.md" : "AGENTS.md"), texts.join("\n\n"));
    const skills = join(cfg, "skills");
    await rm(skills, { recursive: true, force: true });
    await mkdir(skills, { recursive: true });
    for (const s of profile.skills ?? []) await cp(expand(s), join(skills, basename(expand(s))), { recursive: true, dereference: true });
    for (const [rel, file] of Object.entries(profile.shared ?? {})) {
      if (isAbsolute(rel) || rel.split("/").includes("..")) throw new Error(`shared: ${rel} must be a path inside the agent's home`);
      const target = expand(file);
      // The file may not exist yet (no login so far): the harness creates it through the link.
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const at = join(home, rel);
      await mkdir(dirname(at), { recursive: true });
      await rm(at, { force: true });
      await symlink(target, at);
    }
    if (sandbox) {
      const get = async (k: string) => (await this.o.exec.run(this.o.bin?.git ?? "git", ["config", "--global", k], { timeoutMs: 10_000 })).stdout.trim();
      const [name, email] = await Promise.all([get("user.name"), get("user.email")]);
      await writeFile(
        join(home, ".gitconfig"),
        [
          ...(name || email ? ["[user]", ...(name ? [`\tname = ${name}`] : []), ...(email ? [`\temail = ${email}`] : [])] : []),
          '[credential "https://github.com"]',
          "\thelper = !gh auth git-credential",
          '[url "https://github.com/"]',
          "\tinsteadOf = git@github.com:",
          "",
        ].join("\n"),
      );
    }
  }

  /** The turn's environment: the sandbox's basics (or, on the host, PATH and the harness's config directory), then the profile's, resolved now. */
  private async env(profile: LocalAgentProfile, sandbox: boolean, home: string): Promise<Record<string, string>> {
    const base: Record<string, string> = sandbox
      ? sandboxEnv(userInfo().username, process.env["LANG"])
      : {
          PATH: this.o.hostPath ?? process.env["PATH"] ?? "/usr/bin",
          ...(profile.harness === "claude" ? { CLAUDE_CONFIG_DIR: join(home, ".claude") } : { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") }),
        };
    for (const [k, v] of Object.entries(profile.env ?? {})) base[k] = await this.resolveEnv(k, v);
    return base;
  }

  private async resolveEnv(key: string, v: AgentEnvValue): Promise<string> {
    if (typeof v === "string") return v;
    if ("file" in v) return (await readFile(expand(v.file), "utf8")).trim();
    const [cmd, ...args] = v.command;
    if (!cmd) throw new Error(`env ${key}: empty command`);
    const res = await this.o.exec.run(cmd.startsWith("~/") ? expand(cmd) : cmd, args, { timeoutMs: 30_000 });
    if (res.code !== 0) throw new Error(`env ${key}: ${v.command.join(" ")} failed: ${res.stderr.trim()}`);
    return res.stdout.trim();
  }
}

/** A session's name: the description's first words, and a few random characters so two never collide. */
export function sessionKey(description: string): string {
  const slug = description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 5)
    .join("-")
    .slice(0, 40)
    .replace(/-+$/, "");
  return `${slug || "agent"}-${crypto.randomUUID().slice(0, 6)}`;
}

function expand(p: string): string {
  return resolve(p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
const dedupe = (xs: string[]) => [...new Set(xs)];

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function existing(paths: string[]): Promise<string[]> {
  const ok = await Promise.all(paths.map(exists));
  return paths.filter((_, i) => ok[i]);
}

async function readOr(p: string): Promise<string | null> {
  try {
    return await readFile(p, "utf8");
  } catch {
    return null;
  }
}
