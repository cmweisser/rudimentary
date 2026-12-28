// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";
import type { Bus } from "../bus.ts";
import type { Changes } from "../changes.ts";
import type { Uses } from "../define.ts";
import { isRecord, toJson, type Json } from "../json.ts";
import type { RoutineControl, RoutineRecord } from "../model.ts";
import { Invalid, NotFound, type Registry } from "../registry.ts";
import type { Store } from "../../ports/store.ts";
import type { Clock, Exec, FileSystem, Logger, Notifier } from "../../ports/system.ts";

export interface EngineDeps {
  store: Store;
  registry: Registry;
  bus: Bus;
  changes: Changes;
  clock: Clock;
  exec: Exec;
  fs: FileSystem;
  notifier: Notifier;
  logger: Logger;
  /** How an agent reaches this instance, e.g. `rudimentary signal {routine} {name}`. */
  signalCommand: (routineId: string, name: string) => string;
  /**
   * How an agent reads this instance without changing it: the shell command
   * that `inspect` subcommands follow. Default `rudimentary inspect`.
   */
  inspectCommand?: string;
  /** How an agent uses this instance with full rights: the shell command CLI subcommands follow. Default `rudimentary`. */
  cliCommand?: string;
  /** A directory for a routine's files, e.g. what its agents write for it. Made when first written to. */
  workDir: (routineId: string) => string;
  /**
   * What a contract violation does. "enforce" (the default, and what tests
   * and the explorer use): the state fails. "warn": it is recorded on the
   * routine and the state carries on, for production, where a path the tests
   * never took should not stop a run.
   */
  contracts?: "enforce" | "warn";
}

/** Thrown into a coroutine whose visit was abandoned (moved, retried, cancelled). */
export class Cancelled extends Error {
  constructor() {
    super("visit cancelled");
  }
}

export const FINISHED = new Set(["done", "cancelled"]);

export function newId(): string {
  return globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

/** Notifications name the space, so you can tell projects apart without opening the dashboard. */
export function prefix(r: RoutineRecord): string {
  return r.space === null ? "rudimentary: " : `rudimentary [${r.space}]: `;
}

export function poolNames(uses: Uses<unknown, unknown> | undefined, view: { input: unknown; data: unknown }): string[] {
  if (!uses) return [];
  return [...new Set(typeof uses === "function" ? uses(view) : uses)];
}

/** JSON schema for display (forms, `rudimentary show`); null for schemas zod cannot express. */
export function jsonSchemaOf(schema: z.ZodType): Json {
  try {
    return toJson(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }));
  } catch {
    return null;
  }
}

export function specWhere(spec: Json): Json | undefined {
  return isRecord(spec) ? spec["where"] : undefined;
}

export function parseWith<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Invalid(`invalid ${what}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

/** Reads the flag through a call so narrowing from an earlier check does not stick across awaits. */
export function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export function changed(d: EngineDeps, routineId: string): void {
  d.changes.emit({ kind: "routine", id: routineId });
}

/** The wait a routine is held at before a move, in step mode or at a breakpoint. */
export const HOLD = "__hold";

export function holds(c: RoutineControl, to: string): boolean {
  return c.step || c.breakpoints.includes(to);
}

export function mustGet(d: EngineDeps, id: string): RoutineRecord {
  const r = d.store.routines.get(id);
  if (!r) throw new NotFound(`unknown routine: ${id}`);
  return r;
}
