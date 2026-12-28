// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
/** Driven ports for the host system. Kept small so they are easy to fake. */

export interface Clock {
  now(): number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Exec {
  run(
    command: string,
    args: string[],
    options?: { cwd?: string; input?: string; timeoutMs?: number; env?: Record<string, string> },
  ): Promise<ExecResult>;
  /**
   * Start a process that outlives this one: its own session, no terminal,
   * stdout and stderr appended to files. Resolves once it has a pid;
   * `exited` settles when it ends, as long as this process is still there to
   * see it. Optional: only runners that start headless processes need it.
   */
  spawnDetached?(
    command: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string>; stdoutFile: string; stderrFile: string },
  ): Promise<{ pid: number; exited: Promise<number | null> }>;
}

export interface FileSystem {
  exists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
}

export interface ProcessProbe {
  alive(pid: number): boolean;
}

export interface Notifier {
  notify(message: string): Promise<void>;
}

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}
