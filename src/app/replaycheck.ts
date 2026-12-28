// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { silentNotifier } from "../adapters/system/index.ts";
import type { Config } from "../core/define.ts";
import type { FileSystem } from "../ports/system.ts";
import { createRuntime } from "./runtime.ts";
import { FakeExec, FakeRunner, quietLogger } from "./testing.ts";

/**
 * Would the parked routines of a live database survive a code change?
 * `replayCheck` copies the database (read-only, `VACUUM INTO`), starts the
 * given config on the copy with fake runners, a fake `exec`, writes kept in
 * memory and no jobs or triggers, lets every routine replay its journal, and
 * compares what each waits on before and after. A routine that now fails,
 * moves or waits on something else would break on the next restart with that
 * code. Nothing reaches the live data, the agents or the outside world.
 */

export interface ReplayRoutine {
  id: string;
  workflow: string;
  state: string;
  visit: number;
  same: boolean;
  before: { state: string; visit: number; status: string; waits: string };
  after: { state: string; visit: number; status: string; waits: string };
  error: string | null;
}

export interface ReplayReport {
  routines: ReplayRoutine[];
  same: number;
  /** Commands and file writes the replay tried: a replay should make none. */
  commands: string[];
  writes: string[];
}

/** Copy the database at `dbFile` into a new temporary directory, without writing to it. */
export function copyDatabase(dbFile: string): string {
  if (!existsSync(dbFile)) throw new Error(`no database at ${dbFile}`);
  const dir = mkdtempSync(join(tmpdir(), "rudimentary-replay-"));
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${join(dir, "rudimentary.db").replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
  return dir;
}

/** Without jobs and triggers: the replay runs only what the routines themselves do. */
function quiet(config: Config): Config {
  return {
    ...config,
    jobs: [],
    triggers: [],
    ...(config.spaces ? { spaces: config.spaces.map((s) => ({ ...s, jobs: [], triggers: [] })) } : {}),
    modules: config.modules.map((m) => ({ ...m, jobs: [], triggers: [], runners: [] })),
  };
}

/**
 * Replay the parked (active and failed) routines of the database in `dataDir`
 * (a copy: it is written to) with `config`. `settleMs`: how long nothing may
 * change before the replay counts as finished; `maxMs`: the limit.
 */
export async function replayCheck(config: Config, dataDir: string, o: { settleMs?: number; maxMs?: number } = {}): Promise<ReplayReport> {
  const writes = new Map<string, string>();
  const fs: FileSystem = {
    exists: (p: string) => Promise.resolve(writes.has(p) || existsSync(p)),
    readText: (p: string) => Promise.resolve(writes.get(p) ?? readFileSync(p, "utf8")),
    writeText: (p: string, t: string) => {
      writes.set(p, t);
      return Promise.resolve();
    },
  };
  const exec = new FakeExec();
  const workRoot = mkdtempSync(join(tmpdir(), "rudimentary-replay-work-"));
  // The runner names the config uses: each gets a fake one, so no session starts for real.
  const names = new Set(["local", "ais", "fake", config.defaultRunner ?? "local"]);
  const rt = createRuntime({
    config: quiet(config),
    dataDir,
    tickMs: 20,
    sessionPollMs: 50,
    workRoot,
    adapters: { runners: [...names].map((n) => new FakeRunner(n)), exec, fs, notifier: silentNotifier, logger: quietLogger },
  });
  const parked = rt.store.routines.list({ status: ["active", "failed"] });
  const waiting = (id: string) =>
    rt.store.waits
      .pending({ routineId: id })
      .map((w) => `${w.kind} ${w.key}`)
      .sort()
      .join(" | ");
  const snap = (id: string) => {
    const r = rt.store.routines.get(id);
    return { state: r?.state ?? "?", visit: r?.visit ?? 0, status: r?.status ?? "missing", waits: waiting(id) };
  };
  const before = new Map(parked.map((r) => [r.id, snap(r.id)]));
  const fingerprint = () => JSON.stringify(parked.map((r) => snap(r.id)));
  const startedAt = Date.now();
  try {
    rt.start();
    const settle = o.settleMs ?? 2000;
    const end = startedAt + (o.maxMs ?? 60_000);
    let last = "";
    let stableSince = Date.now();
    while (Date.now() < end) {
      await rt.engine.idle();
      await new Promise((r) => setTimeout(r, 100));
      const now = fingerprint();
      if (now !== last) {
        last = now;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= settle) break;
    }
    const routines = parked.map((r): ReplayRoutine => {
      const b = before.get(r.id) ?? snap(r.id);
      const a = snap(r.id);
      const same = a.state === b.state && a.visit === b.visit && a.status === b.status && a.waits === b.waits;
      const fresh = rt.store.history.list(r.id, 10).filter((h) => h.kind === "error" && h.at >= startedAt);
      const error = rt.store.routines.get(r.id)?.error ?? fresh.map((h) => h.message).join("; ");
      return { id: r.id, workflow: r.workflow, state: r.state, visit: r.visit, same, before: b, after: a, error: error || null };
    });
    return {
      routines,
      same: routines.filter((r) => r.same).length,
      commands: exec.calls.map((c) => `${c.command} ${c.args.join(" ")}`),
      writes: [...writes.keys()],
    };
  } finally {
    await rt.stop();
    rmSync(workRoot, { recursive: true, force: true });
  }
}

/** The report as text, one line per routine; changed ones with before and after. */
export function replayText(r: ReplayReport): string {
  const lines = r.routines.flatMap((x) => [
    `${x.same ? "same   " : "CHANGED"} ${x.workflow}/${x.state} ${x.id} v${String(x.visit)}`,
    ...(x.same ? [] : [`  before: ${JSON.stringify(x.before)}`, `  after:  ${JSON.stringify(x.after)}`]),
    ...(x.error && !x.same ? [`  error:  ${x.error.slice(0, 400)}`] : []),
  ]);
  const clip = (xs: string[]) => xs.slice(0, 5).map((s) => s.slice(0, 100)).join("; ");
  return [
    ...lines,
    "",
    `${String(r.same)}/${String(r.routines.length)} parked routines wait on exactly the same thing after the replay`,
    `commands the replay tried to run: ${String(r.commands.length)}${r.commands.length ? ` (${clip(r.commands)})` : ""}`,
    `files it tried to write: ${String(r.writes.length)}${r.writes.length ? ` (${clip(r.writes)})` : ""}`,
  ].join("\n");
}
