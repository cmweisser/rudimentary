// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AnyWorkflow, StateDef, WorkflowDef } from "./define.ts";
import { isRecord, type Json } from "./json.ts";

export type Operation = { op: "step" | "wait"; name: string };
export type VisitVersion = { declared: string | null; fingerprint: string };
export const VERSION_KEY = "__version";

export function versionOf(def: AnyWorkflow): VisitVersion {
  return { declared: def.version ?? null, fingerprint: fingerprintOf(def) };
}

export function readVersion(result: Json | undefined): VisitVersion | undefined {
  if (!isRecord(result)) return undefined;
  const { declared, fingerprint } = result;
  return (declared === null || typeof declared === "string") && typeof fingerprint === "string" ? { declared, fingerprint } : undefined;
}

export function opRecordKey(phase: string, n: number): string {
  return `__op/${phase}/${String(n)}`;
}

export function readOp(result: Json | undefined): Operation | undefined {
  if (!isRecord(result)) return undefined;
  const { op, name } = result;
  return (op === "step" || op === "wait") && typeof name === "string" ? { op, name } : undefined;
}

export function compareOp(recorded: Operation, op: Operation["op"], name: string): boolean {
  return recorded.op === op && recorded.name === name;
}

export class NonDeterministicReplay extends Error {
  constructor(position: string, expected: Operation, actual: Operation | undefined, recorded: VisitVersion, running: VisitVersion) {
    const describe = ({ op, name }: Operation) => `${op}:${name}`;
    const version = (v: VisitVersion) => `${v.declared === null ? "(undeclared)" : JSON.stringify(v.declared)} (${v.fingerprint})`;
    super(`non-deterministic replay at step ${position}: expected ${describe(expected)}, got ${actual ? describe(actual) : "end of phase"}. ` +
      `Visit recorded version ${version(recorded)}; running version ${version(running)}. ` +
      "Run again from scratch re-enters the state on the new code.");
    this.name = "NonDeterministicReplay";
  }
}

const fingerprints = new WeakMap<object, string>();

/** An informational fingerprint of the definition, not of helpers or captured values. */
export function fingerprintOf<S extends string, I, D>(def: WorkflowDef<S, I, D>): string {
  const cached = fingerprints.get(def);
  if (cached !== undefined) return cached;
  const source = (fn: unknown) => typeof fn === "function" ? Function.prototype.toString.call(fn) : null;
  const states = Object.entries<StateDef<S, I, D>>(def.states).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const canonical = JSON.stringify({
    name: def.name,
    version: def.version ?? null,
    initial: def.initial,
    states: states.map(([name, st]) => [name, {
      next: st.next ?? [],
      terminal: st.terminal ?? false,
      run: source(st.run),
      onEnter: source(st.onEnter),
      onExit: source(st.onExit),
      guard: source(st.guard),
    }]),
  });
  // 64-bit FNV-1a over the canonical UTF-8 bytes.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(canonical)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  const fingerprint = hash.toString(16).padStart(16, "0");
  fingerprints.set(def, fingerprint);
  return fingerprint;
}
