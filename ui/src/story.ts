// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { Attention, Json, Session, StateContract, Visit, Workflow } from "./shapes.ts";
import { dataDiff } from "./names.ts";

/**
 * The routine's run as a story: pure derivations from its visits (`GET
 * /api/routines/:id/visits`) and its workflow's contracts, for the story view.
 */

export type Change = ReturnType<typeof dataDiff>[number];

/** The contract of `state`, or null. */
export function contractOf(wf: Workflow | null, state: string): StateContract | null {
  return wf?.states.find((s) => s.name === state)?.contract ?? null;
}

/** What the data looked like when the visit ended: as it left, or now for the visit the routine is in. */
export function dataAfter(v: Visit, now: Json): Json | null {
  return v.leftData ?? (v.current ? now : null);
}

/** The fields the visit changed; null when the data around it was not kept. */
export function visitChanges(v: Visit, now: Json): Change[] | null {
  const after = dataAfter(v, now);
  if (v.enteredData === null || after === null) return null;
  return dataDiff(v.enteredData, after);
}

/** The reason without the exit's name in front (`"<exit>: <why>"`, or a loop's `"<loop>: <outcome>"`). */
export function reasonText(reason: string | null, exit: string | null, contract: StateContract | null): string {
  if (!reason) return "";
  let r = reason;
  for (const prefix of [exit, contract?.loop?.name].filter((x): x is string => Boolean(x))) {
    if (r === prefix) return "";
    if (r.startsWith(`${prefix}: `)) r = r.slice(prefix.length + 2);
  }
  return r === exit ? "" : r;
}

/**
 * The edge a visit left by, for its card: the exit with its label from the
 * contract, and the reason without the exit's name. Where it went and why the
 * next visit came are the next card, so this is all a card says of the move.
 * `by`: who moved it when that was not the workflow (a person through the API,
 * a take-over); `exit` is null for a move that took no exit (by hand, or the
 * engine ending a wait). Null while the visit has not left.
 */
export interface Edge {
  exit: string | null;
  label: string | null;
  why: string;
  by: string | null;
}

export function edgeTaken(v: Visit, contract: StateContract | null): Edge | null {
  if (v.leftTo === null) return null;
  const exit = v.leftExit;
  const label = exit === null ? null : (contract?.exits.find((x) => x.name === exit)?.label ?? null);
  const why = reasonText(v.leftBecause, exit, contract);
  return { exit, label, why: why === label ? "" : why, by: v.leftBy !== null && v.leftBy !== "workflow" ? v.leftBy : null };
}

/** Who started the routine, on the visit it started in; null on a visit another one led to (the card above says how). */
export function startedBy(v: Visit): string | null {
  return v.enteredFrom === null ? v.enteredBy || "" : null;
}

/** One step of a field's history: the visit that set, changed or removed it. `visit` 0: what the routine started with. */
export interface FieldStep {
  visit: number;
  state: string;
  kind: "start" | Change["kind"];
  value: Json | undefined;
}

/** For each data field, every visit that wrote it, oldest first, from diffing the visits' snapshots. */
export function fieldHistory(visits: Visit[], now: Json): Map<string, FieldStep[]> {
  const out = new Map<string, FieldStep[]>();
  const add = (key: string, s: FieldStep) => out.set(key, [...(out.get(key) ?? []), s]);
  const first = visits[0]?.enteredData;
  if (first && typeof first === "object" && !Array.isArray(first)) {
    for (const [k, value] of Object.entries(first)) add(k, { visit: 0, state: visits[0]?.state ?? "", kind: "start", value });
  }
  for (const v of visits) {
    for (const c of visitChanges(v, now) ?? []) add(c.key, { visit: v.visit, state: v.state, kind: c.kind, value: c.after });
  }
  return out;
}

/** `run/12:step:agent:x` → { counter: 12, op: "step", name: "agent:x" }. */
function keyParts(key: string): { counter: number; op: string; name: string } {
  const m = /^[a-z]+\/(\d+):([a-z]+):(.*)$/.exec(key);
  return m ? { counter: Number(m[1]), op: m[2] ?? "", name: m[3] ?? "" } : { counter: -1, op: "", name: key };
}

/** An agent session of a visit, with what it is for and what it sent back. */
export interface AgentRun {
  session: Session;
  /** "checker", "researcher", or the description when nothing says. */
  role: string;
  round: string | null;
  /** The value of the turn's signal, when this session sent it. */
  result: Json | null;
  /** Artifacts it wrote (by `meta.session`). */
  documents: Visit["documents"];
}

const record = (v: Json | undefined): Record<string, Json> => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

/**
 * The value a signal wait resolved with: `{ value: { payload: { data } } }`;
 * undefined when it did not resolve with one.
 */
function signalData(result: Json): Json | undefined {
  const payload = record(record(record(result)["value"])["payload"]);
  return "data" in payload ? payload["data"] : undefined;
}

/**
 * The visit's agent sessions, oldest first. A turn waits for its signal first
 * and then starts its session (`agentTurn`), so a signal belongs to the last
 * session started after it and before the next one; retried sessions before
 * that one sent nothing.
 */
export function agentRuns(v: Visit, contract: StateContract | null): AgentRun[] {
  const signals = v.waits.filter((w) => w.kind === "event" && w.topic === "routine.signal" && keyParts(w.key).name.startsWith("signal:"));
  const started = new Map<string, number>();
  for (const j of v.journal) {
    const k = keyParts(j.key);
    if (k.op === "step" && k.name.startsWith("agent:") && !/\/(id|slot)$/.test(k.name) && typeof j.result === "string") started.set(j.result, k.counter);
  }
  const owner = new Map<string, string>();
  for (const w of signals) {
    const at = keyParts(w.key).counter;
    const next = Math.min(...signals.map((x) => keyParts(x.key).counter).filter((c) => c > at), Infinity);
    const mine = [...started].filter(([, c]) => c > at && c < next).sort((a, b) => a[1] - b[1]);
    const last = mine[mine.length - 1];
    if (last) owner.set(last[0], w.id);
  }
  return [...v.sessions]
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((s) => {
      const w = signals.find((x) => x.id === owner.get(s.id));
      const data = w && w.status === "resolved" ? signalData(w.result) : undefined;
      return {
        session: s,
        role: s.tags["role"] ?? contract?.agent?.role ?? s.description,
        round: s.tags["round"] ?? null,
        result: data === undefined ? null : data,
        documents: v.documents.filter((d) => d.meta["session"] === s.id),
      };
    });
}

/** A question the visit asked a person, and the answer. */
export interface Asked {
  item: Attention;
  decision: string | null;
  comment: string;
  /** Answers to a form. */
  values: Json | null;
  /** Who answered, from the log line the engine writes then. */
  by: string | null;
}

export function asked(v: Visit): Asked[] {
  return v.attention.map((a) => {
    const r = record(a.response);
    const log = v.history.find((h) => h.kind === "log" && h.message.startsWith(`${a.title}: `));
    return {
      item: a,
      decision: typeof r["decision"] === "string" ? r["decision"] : null,
      comment: typeof r["comment"] === "string" ? r["comment"] : "",
      values: a.kind === "input" && a.response !== null ? a.response : null,
      by: log?.by ?? null,
    };
  });
}

/** The routines the visit started (`ctx.routines.start`), by id, from its journal. */
export function startedChildren(v: Visit): string[] {
  return v.journal.flatMap((j) => {
    const k = keyParts(j.key);
    return k.op === "step" && k.name.startsWith("start:") && typeof j.result === "string" ? [j.result] : [];
  });
}

/** A stop on the path strip. `nth`: the how-manieth visit to this state (1 the first). */
export interface Stop {
  visit: number;
  state: string;
  nth: number;
  current: boolean;
  /** It came back to a state it had been in: a loop. */
  again: boolean;
}

export function pathStops(visits: Visit[]): Stop[] {
  const seen = new Map<string, number>();
  return visits.map((v) => {
    const nth = (seen.get(v.state) ?? 0) + 1;
    seen.set(v.state, nth);
    return { visit: v.visit, state: v.state, nth, current: v.current, again: nth > 1 };
  });
}

/** A stretch of the path: a state, or a loop of states it went round `rounds` times. `stop`/`stops`: the latest visit to each. */
export type PathPart = { kind: "stop"; stop: Stop } | { kind: "loop"; states: string[]; rounds: number; stops: Stop[] };

/**
 * The path with its loops folded: each state once, in the order it was first
 * reached, and wherever the routine came back to a state, the states it went
 * through in between become one loop with the number of rounds (the most
 * visits of any state in it). Rounds need not be alike: a round that adds a
 * step still folds into the same loop.
 */
export function foldPath(stops: Stop[]): PathPart[] {
  const order: string[] = [];
  const last = new Map<string, Stop>();
  const visits = new Map<string, number>();
  for (const s of stops) {
    if (!last.has(s.state)) order.push(s.state);
    last.set(s.state, s);
    visits.set(s.state, (visits.get(s.state) ?? 0) + 1);
  }
  const at = new Map(order.map((st, i) => [st, i]));
  // For each return to a state, the span of states (by first-reached order) it went through.
  const spans: [number, number][] = [];
  const seen = new Map<string, number>();
  stops.forEach((s, i) => {
    const before = seen.get(s.state);
    if (before !== undefined) {
      const idx = stops.slice(before, i + 1).map((x) => at.get(x.state) ?? 0);
      spans.push([Math.min(...idx), Math.max(...idx)]);
    }
    seen.set(s.state, i);
  });
  spans.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const sp of spans) {
    const top = merged[merged.length - 1];
    if (top && sp[0] <= top[1]) top[1] = Math.max(top[1], sp[1]);
    else merged.push([sp[0], sp[1]]);
  }
  const out: PathPart[] = [];
  let i = 0;
  for (const [from, to] of merged) {
    for (; i < from; i++) {
      const stop = last.get(order[i] ?? "");
      if (stop) out.push({ kind: "stop", stop });
    }
    const states = order.slice(from, to + 1);
    out.push({ kind: "loop", states, rounds: Math.max(...states.map((st) => visits.get(st) ?? 1)), stops: states.flatMap((st) => last.get(st) ?? []) });
    i = to + 1;
  }
  for (; i < order.length; i++) {
    const stop = last.get(order[i] ?? "");
    if (stop) out.push({ kind: "stop", stop });
  }
  return out;
}

/** How long the union of `spans` covers, clipped to [from, to]. */
function covered(spans: [number, number][], from: number, to: number): number {
  const clipped = spans.map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as const).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of clipped) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

/**
 * Who held the routine between `from` and `to`: you (a question, review or
 * decision was open), its agents (a session ran, and nothing waited on you),
 * or anything else (CI, events, timers, code). In milliseconds.
 */
export function heldBy(you: [number, number][], agents: [number, number][], from: number, to: number): { you: number; agents: number; other: number } {
  const yours = covered(you, from, to);
  const either = covered([...you, ...agents], from, to);
  return { you: yours, agents: either - yours, other: Math.max(0, to - from - either) };
}
