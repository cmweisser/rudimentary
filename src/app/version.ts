// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { About, Build, BuildRun, SourceReader } from "../adapters/http/server.ts";
import type { Json } from "../core/json.ts";

/** The git commit `dir` is checked out at, or null when it is not in a git checkout (or git is missing). */
function commitOf(dir: string): (Omit<Build, "name" | "version"> & { root: string }) | null {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
  try {
    const root = git("rev-parse", "--show-toplevel");
    const [sha = "", date = ""] = git("log", "-1", "--format=%H%n%cI").split("\n");
    if (!sha) return null;
    const dirty = git("status", "--porcelain", "--untracked-files=no") !== "";
    return { sha, date: date || null, dirty, root };
  } catch {
    return null;
  }
}

function packageVersion(dir: string): string | null {
  try {
    return (JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

/**
 * What this process runs, read once at startup so it names what is loaded,
 * not what is on disk now: rudimentary's own version and commit, and the
 * config's commit when the config lives in a git checkout. Neither has to:
 * an installed package shows its version only, a config outside git nothing.
 * A config in rudimentary's own checkout (the examples) has no commit of its own.
 */
export function describeRunning(configPath: string): About {
  const pkgDir = fileURLToPath(new URL("../..", import.meta.url));
  const own = commitOf(pkgDir);
  const configDir = dirname(configPath);
  const cfg = commitOf(configDir);
  const build = (name: string, version: string | null, c: ReturnType<typeof commitOf>): Build =>
    ({ name, version, sha: c?.sha ?? null, date: c?.date ?? null, dirty: c?.dirty ?? false, root: c?.root ?? null });
  return {
    rudimentary: build("rudimentary", packageVersion(pkgDir), own),
    // Named after its checkout (e.g. "flows"), or the folder the config file is in.
    config: cfg && own && cfg.root === own.root ? null : build(basename(cfg?.root ?? configDir), null, cfg),
    startedAt: new Date().toISOString(),
  };
}

const RUNS_KEY = "builds";
const RUNS_KEPT = 500;

/**
 * Remember this start, so a visit can later be matched with the code it ran
 * (the last start before the visit began). Kept in the store's kv; returns
 * every start remembered, oldest first, this one included.
 */
export function rememberRun(kv: { get(key: string): Json | undefined; set(key: string, value: Json): void }, about: About): BuildRun[] {
  const builds = [about.rudimentary, ...(about.config ? [about.config] : [])];
  const run: BuildRun = {
    startedAt: about.startedAt,
    shas: Object.fromEntries(builds.map((b) => [b.name, b.sha])),
    dirty: builds.filter((b) => b.dirty).map((b) => b.name),
  };
  const before = kv.get(RUNS_KEY);
  const runs = [...(Array.isArray(before) ? (before as unknown as BuildRun[]) : []), run].slice(-RUNS_KEPT);
  kv.set(RUNS_KEY, runs as unknown as Json);
  return runs;
}

/** The most of a patch the source reader returns, in characters. */
const PATCH_LIMIT = 400_000;

/** Thrown for a request the source reader refuses: an unknown repo, a bad sha or path. */
export class SourceError extends Error {
  override name = "SourceError";
}

/**
 * Read-only access to the code the server runs: the checkouts of the builds
 * in `about` (rudimentary's and the config's), at any commit they have.
 * Nothing else on disk is reachable: a repo is named, not given as a path.
 */
export function sourceReader(about: About): SourceReader {
  const roots = new Map([about.rudimentary, ...(about.config ? [about.config] : [])].flatMap((b) => (b.root ? [[b.name, b.root] as const] : [])));
  const git = (repo: string, args: string[]) => {
    const root = roots.get(repo);
    if (!root) throw new SourceError(`unknown repo ${repo}; known: ${[...roots.keys()].join(", ") || "none"}`);
    try {
      return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    } catch (e) {
      const err = e as { status?: number; stderr?: string };
      // git grep exits 1 when nothing matches.
      if (args[0] === "grep" && err.status === 1) return "";
      throw new SourceError(`git ${args[0] ?? ""} failed: ${(err.stderr ?? String(e)).trim().split("\n")[0] ?? ""}`);
    }
  };
  const rev = (sha: string) => {
    if (!/^[0-9a-f]{7,40}$/.test(sha) && sha !== "HEAD") throw new SourceError(`not a commit sha: ${sha}`);
    return sha;
  };
  const inRepo = (p: string) => {
    const clean = p.replace(/^\.?\//, "");
    if (!clean || clean.startsWith("-") || clean.split("/").includes("..")) throw new SourceError(`not a path inside the repo: ${p}`);
    return clean;
  };
  return {
    repos: () => [...roots].map(([name, root]) => ({ name, root })),
    file: (repo, sha, path) => git(repo, ["show", `${rev(sha)}:${inRepo(path)}`]),
    grep(repo, sha, text, limit = 100) {
      if (!text) throw new SourceError("nothing to search for");
      return git(repo, ["grep", "-n", "-I", "-F", "--no-color", "-e", text, rev(sha), "--"])
        .split("\n")
        .filter(Boolean)
        .slice(0, limit)
        .flatMap((l) => {
          // <sha>:<path>:<line>:<text>
          const m = /^[^:]+:([^:]+):(\d+):(.*)$/.exec(l);
          return m?.[1] && m[2] ? [{ path: m[1], line: Number(m[2]), text: (m[3] ?? "").slice(0, 300) }] : [];
        });
    },
    diff(repo, from, to) {
      const range = `${rev(from)}..${rev(to)}`;
      const files = git(repo, ["diff", "--numstat", "--no-color", "--no-renames", range, "--"])
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [add = "0", del = "0", ...path] = l.split("\t");
          return { path: path.join("\t"), additions: add === "-" ? 0 : Number(add), deletions: del === "-" ? 0 : Number(del) };
        });
      const full = git(repo, ["diff", "--no-color", "--no-renames", range, "--"]);
      const clipped = full.length > PATCH_LIMIT;
      return { repo, from, to, files, patch: clipped ? full.slice(0, PATCH_LIMIT) : full, clipped };
    },
    before(repo, at) {
      if (Number.isNaN(Date.parse(at))) throw new SourceError(`not a time: ${at}`);
      const [sha = "", date = ""] = git(repo, ["log", "-1", `--before=${at}`, "--format=%H%n%cI", "HEAD"]).trim().split("\n");
      return sha ? { sha, date } : null;
    },
  };
}
