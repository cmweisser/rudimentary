// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { z } from "zod";
import type { StateManifest } from "./define.ts";
import type { Json } from "./json.ts";

/**
 * The contract diff: what changed between two versions of a set of
 * workflows, state by state, and which recorded visits the new version
 * would have routed differently (the routing preview).
 *
 * Both work on workflow descriptions as `GET /api/workflows` serves them
 * (`describeWorkflow`), so either side can come from the running server or
 * from a config loaded at another commit. Nothing here does I/O.
 */

/** A state as `describeWorkflow` gives it; only what the diff looks at is required. */
export interface StateDescription {
  name: string;
  title?: string;
  description?: string;
  next?: readonly string[];
  terminal?: boolean;
  manual?: boolean;
  contract?: StateManifest | null;
  retired?: readonly string[];
}

/** A workflow as `describeWorkflow` gives it (and `GET /api/workflows` serves it). */
export interface WorkflowDescription {
  name: string;
  title?: string;
  initial?: string;
  input?: unknown;
  data?: unknown;
  result?: unknown;
  states: StateDescription[];
  /** Event handlers: a move they make needs no exit. */
  handlers?: { goto: string | null; in: readonly string[] | null }[];
}

export type DiffStatus = "added" | "removed" | "changed" | "same";

/** One difference: `path` names what (`exits.approved.to`, `reads`, `agent.role`); absent on a side is null. */
export interface Change {
  path: string;
  before: unknown;
  after: unknown;
}

export interface StateDiff {
  state: string;
  status: DiffStatus;
  /** Empty for added and removed states: their whole description is on that side. */
  changes: Change[];
}

export interface WorkflowDiff {
  name: string;
  status: DiffStatus;
  /** Workflow-level changes: `title`, `initial`, `input`, `data`, `result`. */
  changes: Change[];
  /** Every state of either version: the after version's order, then removed ones. */
  states: StateDiff[];
}

export interface ContractDiff {
  workflows: WorkflowDiff[];
}

/* ------------------------------------------------------------- equality */

/** JSON with keys sorted, for comparing values whatever their key order. */
function canonical(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const sameSet = (a: readonly string[], b: readonly string[]) => same([...new Set(a)].sort(), [...new Set(b)].sort());
const orNull = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

/* ------------------------------------------------------------------ diff */

class Changes {
  readonly list: Change[] = [];
  /** Record `path` when `before` and `after` differ. */
  value(path: string, before: unknown, after: unknown): void {
    if (!same(before, after)) this.list.push({ path, before: orNull(before), after: orNull(after) });
  }
  /** Lists compared as sets: order does not matter. */
  set(path: string, before: readonly string[] | undefined, after: readonly string[] | undefined): void {
    if (!sameSet(before ?? [], after ?? [])) this.list.push({ path, before: before ?? [], after: after ?? [] });
  }
  /**
   * Two lists of named things, matched by `key`: one change per thing added
   * or removed (its whole value), and `fields` compared for the ones on both sides.
   */
  keyed<T>(prefix: string, before: readonly T[], after: readonly T[], key: (t: T) => string, fields: (path: string, b: T, a: T) => void): void {
    const b = new Map(before.map((t) => [key(t), t]));
    const a = new Map(after.map((t) => [key(t), t]));
    for (const [k, bt] of b) {
      const at = a.get(k);
      if (at === undefined) this.list.push({ path: `${prefix}.${k}`, before: bt, after: null });
      else fields(`${prefix}.${k}`, bt, at);
    }
    for (const [k, at] of a) if (!b.has(k)) this.list.push({ path: `${prefix}.${k}`, before: null, after: at });
  }
}

type Decides = NonNullable<StateManifest["decides"]>;

/** The decisions a state can put up: matched by title, or one against one whatever their titles. */
function diffDecides(c: Changes, before: Decides, after: Decides): void {
  const options = (path: string, b: Decides[number], a: Decides[number]) => {
    c.value(`${path}.title`, b.title, a.title);
    c.keyed(`${path}.options`, b.options, a.options, (o) => o.name, (p, bo, ao) => {
      c.value(`${p}.label`, bo.label, ao.label);
      c.value(`${p}.consequence`, bo.consequence, ao.consequence);
    });
  };
  if (before.length === 1 && after.length === 1 && before[0] && after[0]) { options("decides", before[0], after[0]); return; }
  c.keyed("decides", before, after, (d) => d.title, (path, b, a) => {
    options(path, b, a);
  });
}

function diffContract(c: Changes, b: StateManifest, a: StateManifest): void {
  c.value("kind", b.kind, a.kind);
  c.set("reads", b.reads, a.reads);
  c.set("writes", b.writes, a.writes);
  c.value("requires", b.requires, a.requires);
  c.keyed("exits", b.exits, a.exits, (x) => x.name, (path, bx, ax) => {
    c.value(`${path}.to`, bx.to, ax.to);
    c.value(`${path}.label`, bx.label, ax.label);
    c.value(`${path}.ensures`, bx.ensures, ax.ensures);
  });
  if (b.agent && a.agent) {
    c.value("agent.role", b.agent.role, a.agent.role);
    c.value("agent.output", b.agent.output, a.agent.output);
  } else c.value("agent", b.agent, a.agent);
  if (b.decision && a.decision) {
    // Its options are the exits (compared above); the title and where the comment goes are its own.
    c.value("decision.title", b.decision.title, a.decision.title);
    c.value("decision.commentTo", b.decision.commentTo, a.decision.commentTo);
  } else c.value("decision", b.decision, a.decision);
  diffDecides(c, b.decides ?? [], a.decides ?? []);
  if (b.fanOut && a.fanOut) {
    c.value("fanOut.workflow", b.fanOut.workflow, a.fanOut.workflow);
    c.value("fanOut.result", b.fanOut.result, a.fanOut.result);
  } else c.value("fanOut", b.fanOut, a.fanOut);
  if (b.loop && a.loop) {
    c.value("loop.name", b.loop.name, a.loop.name);
    c.value("loop.maxRounds", b.loop.maxRounds, a.loop.maxRounds);
  } else c.value("loop", b.loop, a.loop);
}

/** What changed in one state, both versions present. */
export function diffState(before: StateDescription, after: StateDescription): Change[] {
  const c = new Changes();
  c.value("title", before.title, after.title);
  c.value("description", before.description, after.description);
  c.value("terminal", before.terminal ?? false, after.terminal ?? false);
  c.value("manual", before.manual ?? false, after.manual ?? false);
  const bc = before.contract ?? null;
  const ac = after.contract ?? null;
  if (bc && ac) diffContract(c, bc, ac);
  else {
    // Gaining or losing a contract: the manifest as a whole, and the moves the state declares.
    c.value("contract", bc, ac);
    c.set("next", before.next, after.next);
  }
  c.set("retired", before.retired, after.retired);
  return c.list;
}

function diffWorkflow(before: WorkflowDescription | undefined, after: WorkflowDescription | undefined): WorkflowDiff {
  const name = (after ?? before)?.name ?? "";
  const states = (w: WorkflowDescription | undefined, status: DiffStatus): StateDiff[] => (w?.states ?? []).map((s) => ({ state: s.name, status, changes: [] }));
  if (!before) return { name, status: "added", changes: [], states: states(after, "added") };
  if (!after) return { name, status: "removed", changes: [], states: states(before, "removed") };
  const c = new Changes();
  c.value("title", before.title, after.title);
  c.value("initial", before.initial, after.initial);
  c.value("input", before.input, after.input);
  c.value("data", before.data, after.data);
  c.value("result", before.result, after.result);
  c.value("handlers", before.handlers ?? [], after.handlers ?? []);
  const old = new Map(before.states.map((s) => [s.name, s]));
  const now = new Set(after.states.map((s) => s.name));
  const out: StateDiff[] = after.states.map((s) => {
    const b = old.get(s.name);
    if (!b) return { state: s.name, status: "added", changes: [] };
    const changes = diffState(b, s);
    return { state: s.name, status: changes.length ? "changed" : "same", changes };
  });
  for (const s of before.states) if (!now.has(s.name)) out.push({ state: s.name, status: "removed", changes: [] });
  const changed = c.list.length > 0 || out.some((s) => s.status !== "same");
  return { name, status: changed ? "changed" : "same", changes: c.list, states: out };
}

/** Compare two sets of workflows by name: the after set's order, then removed ones. */
export function diffWorkflows(before: readonly WorkflowDescription[], after: readonly WorkflowDescription[]): ContractDiff {
  const b = new Map(before.map((w) => [w.name, w]));
  const a = new Set(after.map((w) => w.name));
  return {
    workflows: [...after.map((w) => diffWorkflow(b.get(w.name), w)), ...before.filter((w) => !a.has(w.name)).map((w) => diffWorkflow(w, undefined))],
  };
}

/* ------------------------------------------------------- routing preview */

/** A visit as the visits API records it (`GET /api/routines/:id/visits`), with its routine's id. */
export interface RecordedVisit {
  routineId: string;
  visit: number;
  state: string;
  /** Still in it. */
  current?: boolean;
  enteredFrom: string | null;
  enteredExit: string | null;
  enteredData: Json | null;
  leftTo: string | null;
  leftExit: string | null;
  /** Who made the move out: "workflow" for the state's own code. */
  leftBy?: string | null;
}

export type RoutingKind = "state-removed" | "exit-removed" | "exit-retargeted" | "move-undeclared" | "requires";

/** A visit the new version would route differently. */
export interface RoutingItem {
  routineId: string;
  visit: number;
  state: string;
  current: boolean;
  kind: RoutingKind;
  /** "state removed", "exit removed", "exit now leads to X", "requires not met: …", "no longer moves to X". */
  reason: string;
  /** The exit the visit left (or the one that led into it, for `requires`). */
  exit: string | null;
}

/** Where `data` fails a JSON Schema, in one line; null when it holds (or the schema cannot be read). */
export function schemaProblem(schema: Json, data: Json): string | null {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return null;
  let check: z.ZodType;
  try {
    check = z.fromJSONSchema(schema);
  } catch {
    return null;
  }
  const r = check.safeParse(data);
  if (r.success) return null;
  return r.error.issues.map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`).join("; ");
}

/**
 * Replay recorded visits of `workflow` against `after` (its new version, or
 * null when it is gone): which would be refused on entry (the new
 * `requires` does not hold for the data they came in with), and which left
 * through an exit that no longer exists or now leads elsewhere.
 *
 * `only.states`, when given, limits it to visits in those states (the
 * changed and removed ones): a state the change leaves alone routes as it
 * did. `only.before`, when given, limits the `requires` check the same
 * way, to states whose `requires` differs from it: checking an unchanged
 * one again would only report visits from before it was enforced.
 */
export function previewRouting(
  workflow: string,
  after: WorkflowDescription | null,
  visits: readonly RecordedVisit[],
  only: { states?: Iterable<string>; before?: WorkflowDescription | null } = {},
): RoutingItem[] {
  const scope = only.states ? new Set(only.states) : null;
  const states = new Map((after?.states ?? []).map((s) => [s.name, s]));
  const old = only.before ? new Map(only.before.states.map((s) => [s.name, s])) : null;
  const requiresChanged = (s: StateDescription) => !old || !same(old.get(s.name)?.contract?.requires ?? null, s.contract?.requires ?? null);
  const items: RoutingItem[] = [];
  for (const v of visits) {
    if (scope && !scope.has(v.state)) continue;
    const base = { routineId: v.routineId, visit: v.visit, state: v.state, current: v.current ?? false };
    const s = states.get(v.state);
    if (!s) {
      items.push({ ...base, kind: "state-removed", reason: after ? "state removed" : `workflow ${workflow} removed`, exit: v.leftExit });
      continue;
    }
    const c = s.contract ?? null;
    // Refused on the way in: entered by a move, with data the new requires rejects.
    if (c && v.enteredFrom !== null && v.enteredData !== null && requiresChanged(s)) {
      const problem = schemaProblem(c.requires, v.enteredData);
      if (problem) items.push({ ...base, kind: "requires", reason: `requires not met: ${problem}`, exit: v.enteredExit });
    }
    if (v.leftTo === null) continue;
    if (v.leftExit !== null) {
      if (c) {
        const x = c.exits.find((e) => e.name === v.leftExit);
        if (!x) items.push({ ...base, kind: "exit-removed", reason: "exit removed", exit: v.leftExit });
        else if (x.to !== v.leftTo) items.push({ ...base, kind: "exit-retargeted", reason: `exit now leads to ${x.to}`, exit: v.leftExit });
      } else if (!(s.next ?? []).includes(v.leftTo)) {
        items.push({ ...base, kind: "exit-removed", reason: "exit removed", exit: v.leftExit });
      }
      continue;
    }
    // The workflow moved on without an exit (`ctx.go`, before contracts, or an event handler): is that move still possible?
    if (v.leftBy === "workflow") {
      const targets = c ? c.exits.map((e) => e.to) : (s.next ?? []);
      const handled = (after?.handlers ?? []).some((h) => h.goto === v.leftTo && (h.in === null || h.in.includes(v.state)));
      if (!targets.includes(v.leftTo) && !handled) items.push({ ...base, kind: "move-undeclared", reason: `no longer moves to ${v.leftTo}`, exit: null });
    }
  }
  return items;
}

/** The states of a workflow's diff that the preview should replay: changed and removed ones. */
export function changedStates(d: WorkflowDiff | undefined): string[] {
  return (d?.states ?? []).filter((s) => s.status === "changed" || s.status === "removed").map((s) => s.state);
}
