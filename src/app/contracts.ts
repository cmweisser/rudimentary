// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { About, WorkflowVersions } from "../adapters/http/server.ts";
import type { WorkflowDescription } from "../core/contractdiff.ts";
import { SourceError } from "./version.ts";

/**
 * The installation's workflows at another commit, for the contract diff.
 *
 * A commit is resolved in the config's checkout, so any commit its object
 * store has counts, including an unpushed one on a branch of another
 * worktree. Its tree is unpacked into a temporary directory (`git archive`,
 * which leaves the repository as it was), with the checkout's
 * `node_modules` linked in, and its config is imported by a child process
 * (`rudimentary describe`) that prints the workflows' descriptions: the code
 * never runs in the server. The result is kept by commit, in memory and in
 * `cacheDir`; it also depends on the rudimentary that described it, so that
 * commit is part of the key.
 */
export interface VersionOptions {
  about: About;
  /** The config file the server runs. */
  configPath: string;
  /** Where described versions are kept across restarts; none: memory only. */
  cacheDir?: string;
  /** How long the child may take. Default 60 s. */
  timeoutMs?: number;
}

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
/** A commit sha, or a branch or tag name: nothing git could take for an option or a range. */
const REV = /^(?!-)[\w./-]{1,200}$/;

export function workflowVersions(o: VersionOptions): WorkflowVersions {
  const configDir = dirname(o.configPath);
  // The config's checkout: its own (flows), or rudimentary's when it lives there (the examples).
  const build = o.about.config ?? o.about.rudimentary;
  const root = build.root ?? null;
  const repo = build.name;
  const own = o.about.rudimentary.sha ?? "unknown";
  const memo = new Map<string, Promise<WorkflowDescription[]>>();

  const git = (args: string[], input?: Buffer): Buffer => {
    if (!root) throw new SourceError(`${repo} is not in a git checkout`);
    try {
      return execFileSync("git", ["-C", root, ...args], { stdio: ["pipe", "pipe", "pipe"], timeout: 30_000, maxBuffer: 512 * 1024 * 1024, ...(input ? { input } : {}) });
    } catch (e) {
      const err = e as { stderr?: Buffer | string };
      throw new SourceError(`git ${args[0] ?? ""} failed: ${String(err.stderr ?? e).trim().split("\n")[0] ?? ""}`);
    }
  };

  const resolveRev = (r: string, name: string): string => {
    if (name !== repo) throw new SourceError(`workflows are loaded from the config's repo, ${repo}, not ${name}`);
    if (!REV.test(r) || r.includes("..")) throw new SourceError(`not a commit: ${r}`);
    try {
      return git(["rev-parse", "--verify", "--quiet", `${r}^{commit}`]).toString().trim();
    } catch {
      throw new SourceError(`no commit ${r} in ${repo}`);
    }
  };

  async function describeAt(sha: string): Promise<WorkflowDescription[]> {
    const cacheFile = o.cacheDir ? join(o.cacheDir, `${repo}-${sha}-${own.slice(0, 12)}.json`) : null;
    if (cacheFile && existsSync(cacheFile)) return JSON.parse(readFileSync(cacheFile, "utf8")) as WorkflowDescription[];
    if (!root) throw new SourceError(`${repo} is not in a git checkout`);
    const dir = mkdtempSync(join(tmpdir(), `rudimentary-${repo}-${sha.slice(0, 10)}-`));
    try {
      execFileSync("tar", ["-x", "-C", dir], { input: git(["archive", "--format=tar", sha]), maxBuffer: 1024 * 1024 });
      const modules = join(root, "node_modules");
      if (existsSync(modules) && !existsSync(join(dir, "node_modules"))) symlinkSync(modules, join(dir, "node_modules"), "dir");
      const config = join(dir, relative(root, o.configPath));
      if (!existsSync(config)) throw new SourceError(`${repo}@${sha.slice(0, 10)} has no ${relative(root, o.configPath)}`);
      const out = join(dir, ".rudimentary-workflows.json");
      await new Promise<void>((done, fail) => {
        execFile(
          process.execPath,
          [CLI, "describe", "--config", config, "--out", out],
          { cwd: join(dir, relative(root, configDir)), timeout: o.timeoutMs ?? 60_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, RUDIMENTARY_NOTIFY: "0" } },
          (err, _stdout, stderr) => {
            if (!err) { done(); return; }
            const why = stderr.trim().split("\n").filter(Boolean).slice(-3).join(" / ") || err.message;
            fail(new SourceError(`could not load ${repo}@${sha.slice(0, 10)}'s config: ${why}`));
          },
        );
      });
      const text = readFileSync(out, "utf8");
      if (cacheFile) {
        mkdirSync(dirname(cacheFile), { recursive: true });
        writeFileSync(cacheFile, text);
      }
      return JSON.parse(text) as WorkflowDescription[];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    repo: () => repo,
    resolve: (name, rev) => resolveRev(rev, name),
    async load(name, rev) {
      const sha = resolveRev(rev, name);
      let p = memo.get(sha);
      if (!p) {
        p = describeAt(sha);
        memo.set(sha, p);
        // A failure is not kept: the next request tries again.
        p.catch(() => memo.delete(sha));
      }
      return { sha, workflows: await p };
    },
  };
}
