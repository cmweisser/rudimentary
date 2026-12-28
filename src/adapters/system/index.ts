// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { execFile, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { WaitProvider } from "../../core/define.ts";
import { field, isRecord } from "../../core/json.ts";
import type { Clock, Exec, ExecResult, FileSystem, Logger, Notifier, ProcessProbe } from "../../ports/system.ts";

export const systemClock: Clock = { now: () => Date.now() };

export const nodeExec: Exec = {
  run(command, args, options = {}) {
    return new Promise<ExecResult>((resolve) => {
      const child = execFile(
        command,
        args,
        {
          cwd: options.cwd,
          timeout: options.timeoutMs ?? 120_000,
          maxBuffer: 32 * 1024 * 1024,
          env: options.env ? { ...process.env, ...options.env } : process.env,
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          resolve({ code, stdout, stderr: stderr || (error && code !== 0 ? error.message : "") });
        },
      );
      if (options.input !== undefined) child.stdin?.end(options.input);
    });
  },
  spawnDetached(command, args, options) {
    mkdirSync(dirname(options.stdoutFile), { recursive: true });
    mkdirSync(dirname(options.stderrFile), { recursive: true });
    const out = openSync(options.stdoutFile, "a");
    const err = openSync(options.stderrFile, "a");
    try {
      const child = spawn(command, args, {
        cwd: options.cwd,
        detached: true,
        stdio: ["ignore", out, err],
        env: options.env ? { ...process.env, ...options.env } : process.env,
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
        child.once("error", () => resolve(null));
      });
      child.unref();
      return new Promise((resolve, reject) => {
        child.once("spawn", () => resolve({ pid: child.pid ?? 0, exited }));
        child.once("error", reject);
      });
    } finally {
      closeSync(out);
      closeSync(err);
    }
  },
};

export const nodeFs: FileSystem = {
  async exists(path) {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  },
  readText: (path) => readFile(path, "utf8"),
  async writeText(path, text) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, "utf8");
  },
};

export const processProbe: ProcessProbe = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
};

export function fileWaitProvider(fs: FileSystem): WaitProvider {
  return {
    kind: "file",
    intervalMs: 2000,
    async check(spec) {
      const path = field(spec, "path");
      return (await fs.exists(path)) ? { done: true, result: path } : { done: false };
    },
  };
}

export function processWaitProvider(probe: ProcessProbe): WaitProvider {
  return {
    kind: "process",
    intervalMs: 2000,
    check(spec) {
      const pid = isRecord(spec) ? Number(spec["pid"]) : 0;
      return Promise.resolve(probe.alive(pid) ? { done: false } : { done: true, result: null });
    },
  };
}

export const consoleLogger: Logger = {
  info: (m, f) => console.log(line("info", m, f)),
  warn: (m, f) => console.warn(line("warn", m, f)),
  error: (m, f) => console.error(line("error", m, f)),
};

function line(level: string, message: string, fields?: Record<string, unknown>): string {
  const extra = fields ? " " + Object.entries(fields).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ") : "";
  return `${new Date().toISOString()} ${level} ${message}${extra}`;
}

/** Notifier that does nothing, for tests and for machines without a notifier. */
export const silentNotifier: Notifier = { notify: () => Promise.resolve() };
