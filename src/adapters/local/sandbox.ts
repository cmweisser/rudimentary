// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/**
 * The sandbox: bubblewrap, no root. What the agent sees is listed here and
 * nowhere else, at the same paths as on the host, so git's absolute
 * worktree pointers resolve and transcripts name real paths.
 */

/** Inside the sandbox the agent's home is here; the real /home is an empty tmpfs under it. */
export const SANDBOX_HOME = "/home/agent";
/** The environment file, mounted read-only; sourced before the harness starts, so secrets never sit in an argv. */
export const SANDBOX_ENV = "/run/rudimentary/env";

export interface Mounts {
  /** Read-write, at the same path. */
  rw: string[];
  /**
   * Read-only, at the same path; also used to re-cover parts of a read-write mount (`.git/hooks`). Mounted after `rw`
   * at the same path, and after every mount that contains it: a read-only clone never covers its git directory when
   * a worktree of it commits there.
   */
  ro: string[];
}

export interface SandboxSpec {
  /** The agent's private home on the host, mounted at SANDBOX_HOME. */
  home: string;
  /** The environment file on the host. */
  envFile: string;
  cwd: string;
  mounts: Mounts;
  /** System paths that exist on this host (checked by the caller): `/opt`, `/run/systemd/resolve`. */
  optional: string[];
}

/** bwrap's arguments, one option per group (the script prints one per line), ending with `--`; the command follows. */
export function bwrapArgs(s: SandboxSpec): string[][] {
  const a: string[][] = [];
  a.push(["--ro-bind", "/usr", "/usr"], ["--ro-bind", "/etc", "/etc"]);
  for (const l of ["bin", "sbin", "lib", "lib64"]) a.push(["--symlink", `usr/${l}`, `/${l}`]);
  a.push(["--proc", "/proc"], ["--dev", "/dev"], ["--tmpfs", "/tmp"], ["--tmpfs", "/home"], ["--tmpfs", "/run"]);
  for (const p of s.optional) a.push(["--ro-bind", p, p]);
  a.push(["--bind", s.home, SANDBOX_HOME]);
  // Outer paths first, so a later mount is never covered by one that contains it; at one depth, read-write first.
  const depth = (p: string) => p.split("/").filter(Boolean).length;
  const mounts = [...s.mounts.rw.map((p) => ["--bind", p, p]), ...s.mounts.ro.map((p) => ["--ro-bind", p, p])];
  a.push(...mounts.sort((x, y) => depth(x[1] ?? "") - depth(y[1] ?? "")));
  a.push(["--ro-bind", s.envFile, SANDBOX_ENV]);
  // Its own pid, ipc, uts and user namespaces; the network stays (the model's API, GitHub, rudimentary).
  a.push(["--unshare-all", "--share-net", "--die-with-parent", "--new-session", "--clearenv"]);
  a.push(["--chdir", s.cwd], ["--"]);
  return a;
}

/** The base environment inside the sandbox, before the profile's own. */
export function sandboxEnv(user: string, lang: string | undefined): Record<string, string> {
  return {
    HOME: SANDBOX_HOME,
    USER: user,
    LOGNAME: user,
    PATH: "/usr/local/bin:/usr/bin",
    LANG: lang ?? "C.UTF-8",
    TERM: "dumb",
    TMPDIR: "/tmp",
  };
}

/**
 * A shell script that runs one turn and writes the exit code where the runner
 * reads it. `secrets`: the env file, deleted once the turn ends, so tokens do
 * not stay on disk (a resumed turn writes a new one).
 */
export function runScript(o: { command: string[][]; exitFile: string; secrets: string; envFile?: string; cwd?: string }): string {
  const lines = ["#!/bin/sh", "# Written by rudimentary's local runner: one agent turn. The prompt is on stdin."];
  if (o.envFile) lines.push(`set -a; . ${shq(o.envFile)}; set +a`);
  if (o.cwd) lines.push(`cd ${shq(o.cwd)} || exit 1`);
  lines.push(o.command.map((g) => g.map(shq).join(" ")).join(" \\\n  "));
  lines.push("code=$?", `rm -f ${shq(o.secrets)}`, `echo $code > ${shq(o.exitFile)}`, "");
  return lines.join("\n");
}

/** What the sandbox runs: source the env file, then the harness. */
export function insideCommand(harness: string[]): string[] {
  return ["/bin/sh", "-c", `set -a; . ${SANDBOX_ENV}; set +a; exec "$@"`, "sh", ...harness];
}

/** KEY='value' lines for `.` in sh. */
export function envFileText(env: Record<string, string>): string {
  return Object.entries(env)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}=${shq(v)}\n`)
    .join("");
}

export const shq = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
