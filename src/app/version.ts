import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { About, Build } from "../adapters/http/server.ts";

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
    ({ name, version, sha: c?.sha ?? null, date: c?.date ?? null, dirty: c?.dirty ?? false });
  return {
    rudimentary: build("rudimentary", packageVersion(pkgDir), own),
    // Named after its checkout (e.g. "flows"), or the folder the config file is in.
    config: cfg && own && cfg.root === own.root ? null : build(basename(cfg?.root ?? configDir), null, cfg),
    startedAt: new Date().toISOString(),
  };
}
