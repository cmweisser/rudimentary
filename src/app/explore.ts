// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineModule, defineSignal, defineWorkflow, type AnyWorkflow, type Config, type StateContext, type WorkflowDef } from "../core/define.ts";
import type { TopicDef } from "../core/handles.ts";
import { field, isRecord, toJson, type Json } from "../core/json.ts";
import { matches } from "../core/match.ts";
import type { WaitRecord } from "../core/model.ts";
import { visibleIn } from "../core/registry.ts";
import { versionOf, VERSION_KEY } from "../core/replay.ts";
import { RetryableError } from "../core/contract.ts";
import type { AgentSpec } from "../ports/runner.ts";
import type { ExecResult, FileSystem } from "../ports/system.ts";
import { exitCoverage, transitionWitnesses, type TransitionWitness } from "./coverage.ts";
import { samples } from "./sample.ts";
import { FakeExec, FakeRunner, testRuntime } from "./testing.ts";

/**
 * The contract explorer (`rudimentary/testing/contracts`): generated tests
 * for a workflow's states.
 *
 * For each state it starts a routine *in* that state, with input and data
 * sampled from the workflow's schemas and the state's `requires`, in an
 * in-memory runtime. Then it answers whatever the state waits for, using only
 * what the wait itself records: an agent turn's result schema, an approval's
 * options, a form's schema, a child routine's `result`. Every place with
 * more than one answer is a branch, and the explorer walks all of them,
 * depth first, until the state leaves (or fails, or gets stuck).
 *
 * A path fails when the state breaks its contract: an undeclared read, write
 * or exit, an exit whose `ensures` does not hold, a target whose `requires`
 * does not hold, or any other error. A declared exit that no path takes is
 * reported too: either the code cannot get there, or the explorer could not.
 */

export interface ExploreOptions {
  /** The states to explore; default all non-terminal ones. */
  states?: string[];
  /** Child workflows, stood in for by stubs that return samples of their `result`. */
  /** Workflow definitions, as `defineWorkflow` returns them. */
  children?: readonly unknown[];
  /** Also try crashes, timeouts and failed children, not just results. Default false. */
  faults?: boolean;
  /** Paths per state before giving up. Default 64. */
  maxPaths?: number;
  /** Answers per path before calling it truncated. Default 24. */
  maxDepth?: number;
  /** Files the state finds (by path); what it writes goes into a copy per path. */
  files?: Record<string, string>;
  /**
   * An installation's config, for its topics, pools, spaces and wait
   * providers. Its workflows, jobs, triggers and runners are left out: the
   * explorer supplies the workflow, stubs and a fake runner, and nothing polls.
   */
  config?: Partial<Config>;
  /**
   * Where to start, by state: these entries instead of sampled ones. `data`
   * is merged over the data defaults and `input` over a sampled input; each
   * must still satisfy the schemas and the state's `requires`.
   */
  entries?: Record<string, { input?: Record<string, Json>; data?: Record<string, Json> }[]>;
  /** What commands (`ctx.exec`) answer; default: success with no output. */
  exec?: (command: string, args: string[], input?: string) => Partial<ExecResult> | undefined;
  /** Fail on a command that the fake did not explicitly answer. Defaults to false for compatibility. */
  strictExec?: boolean;
  /** Offer these events when a pending wait can see and match them. Topics must be installed via config. */
  events?: readonly EventExample[];
  /**
   * Where sampled entry data comes from when `entries` gives none. `"requires"` (the default): the state's own
   * `requires`. `"predecessors"`: what the exits that lead into the state guarantee (each one's `ensures` over the
   * data defaults; the defaults alone for an exit without one), filtered by the state's guard. A path that fails
   * there shows a precondition no predecessor promises.
   */
  entriesFrom?: "requires" | "predecessors";
  /**
   * What agents (and anyone signalling) send, by signal name (a numbered loop signal like `plan-maker-2` also
   * matches `plan-maker`): these values instead of samples of the signal's schema. "Given the agent says …".
   */
  answers?: Record<string, Json[]>;
  /** The options a person picks on decision cards and approvals: only these (those a card offers), instead of all. */
  decisions?: string[];
  /**
   * Entry data fields that hold a stored session's id: the explorer stores a fake ended session under each such
   * value, so a state can `resume` or `fork` it. Default: `session` and any field ending in `Session`.
   */
  sessions?: string[];
  /**
   * Keep the guards (`requires`) of the stand-ins for the states a path leaves to. Default true: leaving with data
   * the next state refuses fails the path. False only for an entry that is deliberately partial.
   */
  targetGuards?: boolean;
}

interface EventExample {
  topic: string;
  payload: Json;
  label: string;
  /** Omitted: publish in the waiting routine's space. Null: publish globally. */
  space?: string | null;
}

export function eventExample<P, I>(topic: TopicDef<P, I>, payload: NoInfer<I>, options: { label?: string; space?: string | null } = {}): EventExample {
  return { topic: topic.name, payload: toJson(payload), label: options.label ?? topic.name, ...(options.space === undefined ? {} : { space: options.space }) };
}

export type PathOutcome =
  | { kind: "exit"; exit: string | null; to: string }
  | { kind: "finished"; state: string; status: "done" | "cancelled" }
  | { kind: "violation"; message: string }
  | { kind: "error"; message: string }
  | { kind: "stuck"; waiting: string[] }
  | { kind: "truncated" }
  /** The state threw a `RetryableError` and has a retry policy: production runs it again. Not a failure. */
  | { kind: "retried"; message: string }
  /** The explorer's own sample was refused by the workflow's schema (a regex, a refinement): not a path the workflow can see. */
  | { kind: "pruned"; message: string };

export interface PathResult {
  /** What happened at each branch point, in order: the readable form of the generated test. */
  steps: string[];
  outcome: PathOutcome;
  /** Witnesses from the real engine, suitable for combining with scenario witnesses. */
  transitions: TransitionWitness[];
  /** Commands the path ran, as "command arg arg …" (input after a ⏎). */
  calls: string[];
  /** Data fields the path changed, compared with its entry. */
  patched: Record<string, Json>;
  /** The agent sessions the path started, as the workflow asked for them: what each may read and write, where it runs. */
  agents: AgentSpec[];
}

export interface StateReport {
  state: string;
  /** False: a state with code but no declared contract (the escape hatch without its declaration). */
  contracted: boolean;
  paths: PathResult[];
  /** Exit name (or target state, without a contract) → paths that took it. */
  taken: Record<string, number>;
  unreached: string[];
  failures: PathResult[];
  /** Paths cut off at `maxDepth` (a retry a person can repeat forever): not failures, but not covered either. */
  truncated: number;
  /** More paths existed than `maxPaths`. */
  incomplete: boolean;
  /** Paths dropped because the explorer's sample was refused by the workflow's own schema. */
  pruned: number;
}

const ROUTINE = "explored";

/** One turn of the event loop: every queued microtask and ready callback runs first. */
function turn() {
  return new Promise((r) => setImmediate(r));
}

/**
 * A timer or timeout due this soon fires by itself while a step settles, as
 * it did when settling took real time. The explorer does not wait for it: it
 * moves its clock forward. Longer ones are a branch point ("timer fires").
 */
const FIRES_BY_ITSELF_MS = 20;

/** Never: the explorer ticks the scheduler itself (setInterval's maximum delay). */
const NO_TICK = 2_147_483_647;

function short(v: Json, max = 90): string {
  const s = JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function memoryFs(initial: Record<string, string>): FileSystem {
  const files = new Map(Object.entries(initial));
  return {
    exists: (p) => Promise.resolve(files.has(p)),
    readText: (p) => (files.has(p) ? Promise.resolve(files.get(p) ?? "") : Promise.reject(new Error(`ENOENT: ${p}`))),
    writeText: (p, t) => {
      files.set(p, t);
      return Promise.resolve();
    },
  };
}

function stubFor(w: AnyWorkflow, faults: boolean): AnyWorkflow {
  const result = w.result ?? w.data ?? z.object({});
  const schema = faults ? z.union([result, z.object({ explorerFail: z.literal(true) })]) : result;
  return defineWorkflow({
    name: w.name,
    title: `${w.name} (stub)`,
    input: w.input,
    data: z.looseObject({}),
    initial: "run",
    states: {
      run: {
        next: ["done"],
        async run(ctx) {
          const v = await ctx.wait.signal(defineSignal({ name: "result", schema }));
          if (v.timedOut) throw new Error("timed out");
          const value = v.value as Record<string, unknown>;
          if (value["explorerFail"] === true) throw new Error("child failed (explorer)");
          await ctx.patch(value);
          return ctx.go("done", "stub");
        },
      },
      done: { terminal: true },
    },
  }) as unknown as AnyWorkflow;
}

interface Option {
  label: string;
  act: () => void | Promise<void>;
}
interface Point {
  label: string;
  options: Option[];
  routineId?: string | undefined;
}

/**
 * One branch point per step: the options of every wait the first waiting
 * routine has open, together, so which of them happens first (a late signal
 * or the retry timer) is a branch too. Waits of different routines are taken
 * in order; a parent awaits all its children, so their order does not matter.
 */
function nextPoint(points: Point[]): Point | undefined {
  const first = points[0];
  if (!first) return undefined;
  const same = points.filter((p) => p.routineId === first.routineId);
  if (same.length === 1) return first;
  return { label: same.map((p) => p.label).join(" | "), routineId: first.routineId, options: same.flatMap((p) => p.options.map((o) => ({ ...o, label: `${p.label.split(" · ").pop() ?? ""}: ${o.label}` }))) };
}

/** Starting points: input samples × data samples that pass the state's `requires`. */
type Entry = Option & { input: Json; data: Json };

async function entries(def: AnyWorkflow, state: string, given?: { input?: Record<string, Json>; data?: Record<string, Json> }[], from: "requires" | "predecessors" = "requires"): Promise<Entry[]> {
  const sampledInputs = samples(z.toJSONSchema(def.input, { io: "input", unrepresentable: "any" }) as Json, 4);
  const base = (def.data ? def.data.parse({}) : {}) as Record<string, Json>;
  const st = def.states[state];
  const parseInput = (v: Json) => def.input.safeParse(v);
  const parseData = (v: Json) => (def.data ? def.data.safeParse(v) : { success: true as const, data: v });
  const admitted = async (input: Json, data: Json) => {
    const verdict = await st?.guard?.({ input, data } as unknown as StateContext<string, unknown, unknown>);
    return verdict === undefined || verdict === true ? true : verdict;
  };
  const out: Entry[] = [];
  if (given) {
    const first = isRecord(sampledInputs[0] ?? null) ? (sampledInputs[0] as Record<string, Json>) : {};
    for (const [i, e] of given.entries()) {
      const input = parseInput({ ...first, ...e.input });
      const data = parseData({ ...base, ...e.data });
      if (!input.success) throw new Error(`entry ${String(i + 1)} of ${state}: input does not match the input schema: ${z.prettifyError(input.error)}`);
      if (!data.success) throw new Error(`entry ${String(i + 1)} of ${state}: data does not match the data schema: ${z.prettifyError(data.error)}`);
      const ok = await admitted(input.data as Json, data.data as Json);
      if (ok !== true) throw new Error(`entry ${String(i + 1)} of ${state} is refused by its requires: ${ok}`);
      out.push({ label: `enter with input ${short(input.data as Json, 60)}, data ${short(diff(base, data.data as Json), 60)}`, act: () => undefined, input: input.data as Json, data: data.data as Json });
    }
    return out;
  }
  const ins = sampledInputs.map(parseInput).filter((r) => r.success).map((r) => r.data as Json);
  let candidates: Record<string, Json>[];
  if (from === "predecessors") {
    // What the exits into this state promise: each one's ensures over the defaults (the defaults alone without one).
    const incoming = Object.values(def.states).flatMap((x) => x.contract?.exits ?? []).filter((x) => x.to === state);
    candidates = incoming.flatMap((x) => (x.ensures ? samples(x.ensures as Json, 3) : [{}]).map((v): Record<string, Json> => ({ ...base, ...(isRecord(v) ? (v as Record<string, Json>) : {}) })));
    if (def.initial === state || !incoming.length) candidates.unshift(base);
  } else {
    const req = st?.contract?.requires ?? null;
    candidates = req ? samples(req, 6).map((v) => ({ ...base, ...(isRecord(v) ? v : {}) })) : [base];
  }
  const datas = candidates
    .map(parseData)
    .filter((r) => r.success)
    .map((r) => r.data as Json);
  const limit = from === "predecessors" ? 16 : 8;
  for (const input of ins.length ? ins : [null]) {
    for (const data of datas) {
      if ((await admitted(input, data)) !== true) continue;
      if (out.some((o) => JSON.stringify([o.input, o.data]) === JSON.stringify([input, data]))) continue;
      out.push({ label: `enter with input ${short(input, 60)}, data ${short(diff(base, data), 60)}`, act: () => undefined, input, data });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function diff(base: Record<string, Json>, data: Json): Json {
  if (!isRecord(data)) return data;
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => JSON.stringify(base[k]) !== JSON.stringify(v)));
}

/** Run one path: `prefix` picks the option at each branch point (0 past its end). */
type Resolved = Required<Omit<ExploreOptions, "states" | "files" | "config" | "entries" | "exec" | "entriesFrom" | "answers" | "decisions" | "children">> & { children: AnyWorkflow[] } &
  Pick<ExploreOptions, "answers" | "decisions" | "exec"> & { files: Record<string, string>; config: Partial<Config> };

function resolveOptions(opts: ExploreOptions): Resolved {
  const o = { children: (opts.children ?? []) as AnyWorkflow[], faults: opts.faults ?? false, maxPaths: opts.maxPaths ?? 64, maxDepth: opts.maxDepth ?? 24,
    files: opts.files ?? {}, config: opts.config ?? {}, events: opts.events ?? [], strictExec: opts.strictExec ?? false, sessions: opts.sessions ?? [], targetGuards: opts.targetGuards ?? true,
    ...(opts.exec ? { exec: opts.exec } : {}), ...(opts.answers ? { answers: opts.answers } : {}), ...(opts.decisions ? { decisions: opts.decisions } : {}) };
  for (const [name, value] of [["maxPaths", o.maxPaths], ["maxDepth", o.maxDepth]] as const) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  }
  return o;
}

type RunStart = { state: string; entries: Entry[] } | { input: unknown; space: string | null; maxTransitions: number };

/**
 * The workflow as explored: the state under test as written, every other
 * state a manual stand-in (no code, its guard kept), so the routine stops
 * where it leaves and the next state's own behaviour is not charged to this
 * one. No retry policies: a throw fails the path at once instead of waiting
 * out a backoff.
 */
type AnyState = AnyWorkflow["states"][string];

function explored(def: AnyWorkflow, state: string, targetGuards = true): AnyWorkflow {
  const states = Object.fromEntries(
    Object.entries(def.states).map(([n, st]): [string, AnyState] => {
      if (n === state) return [n, retryMarked(withoutRetry(st), Boolean(st.retry ?? def.retry))];
      if (st.terminal) return [n, withoutRetry(st)];
      if (!targetGuards) {
        const contract = st.contract ? { ...st.contract, requires: null } : undefined;
        return [n, { title: st.title ?? n, next: [], ...(contract ? { contract } : {}) }];
      }
      return [n, { title: st.title ?? n, next: [], ...(st.guard ? { guard: st.guard } : {}), ...(st.contract ? { contract: st.contract } : {}) }];
    }),
  );
  return { ...withoutRetry(def), states };
}

const RETRIED = "explorer: retried: ";

let guarded = false;
/**
 * A state may race waits and leave through one of them; stopping a path's runtime then rejects the others with the
 * engine's Cancelled, and nothing awaits them any more. In a test runner that is noise; in a plain node process
 * (`rudimentary test`) it ends the process. Only those rejections are ignored; any other unhandled one is thrown on.
 */
function ignoreAbandonedWaits() {
  if (guarded) return;
  guarded = true;
  process.on("unhandledRejection", (e) => {
    if (e instanceof Error && e.constructor.name === "Cancelled" && e.message === "visit cancelled") return;
    throw e;
  });
}

/** The state's `run`, with a `RetryableError` marked as such when the state has a retry policy (the explorer drops it). */
function retryMarked(st: AnyState, hasPolicy: boolean): AnyState {
  const run = st.run;
  if (!run || !hasPolicy) return st;
  return {
    ...st,
    async run(ctx) {
      try {
        return await run(ctx);
      } catch (e) {
        if (e instanceof RetryableError) throw new Error(`${RETRIED}${e.message}`, { cause: e });
        throw e;
      }
    },
  };
}

function withoutRetry<T extends { retry?: unknown }>(x: T): T {
  const copy = { ...x };
  delete copy.retry;
  return copy;
}

function configFor(def: AnyWorkflow, o: Resolved): Config {
  const stubs = o.children.map((c) => stubFor(c, o.faults));
  const kept = (o.config.modules ?? []).map((m) => ({ ...m, workflows: [], jobs: [], runners: [] }));
  const spaces = o.config.spaces?.map((s) => ({ ...s, jobs: [], triggers: [] }));
  return { ...o.config, ...(spaces ? { spaces } : {}), jobs: [], triggers: [],
    modules: [...kept, defineModule({ name: "explore", workflows: [def, ...stubs] })], defaultRunner: "fake" };
}

async function runPath(def: AnyWorkflow, start: RunStart, prefix: number[], o: Resolved) {
  ignoreAbandonedWaits();
  const choices: { arity: number; pick: number }[] = [];
  const steps: string[] = [];
  const choose = (p: Point): Option => {
    const i = prefix[choices.length] ?? 0;
    choices.push({ arity: p.options.length, pick: i });
    const opt = p.options[i] ?? p.options[0];
    if (!opt) throw new Error("no option");
    steps.push(p.options.length > 1 ? `${p.label} → ${opt.label}` : `${p.label}: ${opt.label}`);
    return opt;
  };

  const runner = new FakeRunner();
  // An agent spec may name a runner (a profile on the local runner, say): every runner the installation knows is the
  // same fake under that name, sharing its sessions, so the explorer answers them all alike.
  const names = new Set(["local", "ais", ...(o.config.modules ?? []).flatMap((m) => (m.runners ?? []).map((r) => r.name))]);
  names.delete(runner.name);
  const aliases = [...names].map((name) => Object.create(runner, { name: { value: name } }) as FakeRunner);
  const workRoot = mkdtempSync(join(tmpdir(), "rudimentary-explore-"));
  const definition = "state" in start ? bounded(explored(def, start.state, o.targetGuards), 1) : bounded(def, start.maxTransitions);
  const exec = new FakeExec(o.exec, { strict: o.strictExec });
  // Real time plus how far the explorer moved its clock to fire short timers.
  let skew = 0;
  const clock = { now: () => Date.now() + skew };
  // No interval ticks: settle ticks the scheduler itself, and polls sessions on every tick.
  const rt = testRuntime(configFor(definition, o), { workRoot, tickMs: NO_TICK, sessionPollMs: 0, adapters: { runners: [runner, ...aliases], fs: memoryFs(o.files), exec, clock } });
  let routineId = ROUTINE;
  function begin() {
    if (!("state" in start)) {
      steps.push(`start ${def.name} in ${start.space ?? "global"}`);
      routineId = rt.engine.start(def.name, { input: start.input }, "explore", { space: start.space }).routine.id;
      return;
    }
    const { state } = start;
    const entry = choose({ label: "entry", options: start.entries }) as Entry;
    const now = Date.now();
    rt.store.routines.insert({
      id: routineId, workflow: def.name, key: null, title: `explore ${state}`, status: "active", state, visit: 1,
      input: entry.input, data: entry.data, progress: null, control: { step: false, breakpoints: [] }, agentOverrides: {},
      attempts: 0, error: null, priority: 0, parentId: null, space: def.spaces?.find((x) => x !== null) ?? null, createdAt: now, updatedAt: now,
    });
    rt.store.journal.put({ routineId, visit: 1, key: "__seq", result: rt.store.events.lastSeq(), at: now });
    rt.store.journal.put({ routineId, visit: 1, key: VERSION_KEY, result: versionOf(def), at: now });
    rt.store.history.append({ routineId, at: now, kind: "start", from: null, to: state, message: "explore", by: "explore" }, entry.data);
    seedSessions(rt, routineId, entry.data, o.sessions, now);
  }

  // Polled twice a round: the narrow reads, not whole records (parsing their JSON was a third of the explorer's time).
  const snapshot = () =>
    JSON.stringify([
      rt.store.waits.pendingIds(),
      rt.store.routines.positions(1000).map((r) => [r.id, r.status, r.state, r.visit]),
      runner.started.length,
      rt.store.sessions.statuses(),
    ]);
  const resolveEndedSessions = () => {
    // The session provider polls on a timer; answer for it as soon as the store has the session ended, the same way.
    for (const w of rt.store.waits.pending({ kind: "session" })) {
      const sess = rt.store.sessions.get(field(w.spec, "sessionId"));
      if (sess?.status === "ended") rt.engine.resolveWait(w.id, { timedOut: false, value: { sessionId: sess.id, status: sess.status, exitCode: sess.exitCode } });
    }
  };
  /** Move the clock to the earliest wait due within FIRES_BY_ITSELF_MS. False when there is none. */
  const fireSoon = () => {
    const now = clock.now();
    const due = rt.store.waits.pending({}).flatMap((w) => (w.dueAt !== null && w.dueAt - now <= FIRES_BY_ITSELF_MS ? [w.dueAt] : []));
    if (!due.length) return false;
    skew += Math.max(0, Math.min(...due) - now);
    return true;
  };
  /**
   * Run until nothing more happens on its own. A round lets queued work run,
   * waits until every routine is parked on a wait, then does what the
   * scheduler would (due timers, session status, providers). A round that
   * leaves the snapshot as it found it, with every routine parked, means only
   * an answer from the explorer (or a later timer) can move things on.
   */
  const settle = async () => {
    let last = snapshot();
    const end = Date.now() + 5000;
    for (;;) {
      await turn();
      await rt.engine.idle();
      await rt.scheduler.tick();
      resolveEndedSessions();
      await turn();
      await rt.engine.idle();
      const s = snapshot();
      if (s === last) {
        if (!fireSoon()) return;
      } else {
        last = s;
      }
      if (Date.now() > end) throw new Error("the runtime did not settle within 5s");
    }
  };

  const who = (id: string) => {
    const r = rt.store.routines.get(id);
    return id === routineId ? r?.state ?? def.initial : `child ${r?.workflow ?? id}`;
  };

  const points = (): Point[] => {
    // Sessions first, so an agent's turn pairs its session with the signal it waits for.
    const pending = rt.store.waits.pending({}).sort((a, b) => Number(b.kind === "session") - Number(a.kind === "session") || a.createdAt - b.createdAt || a.key.localeCompare(b.key));
    const used = new Set<string>();
    const out: Point[] = [];
    const isSignal = (w: WaitRecord) => w.kind === "event" && w.topic === "routine.signal";
    const timeout = (w: WaitRecord): Option[] => (o.faults && w.dueAt !== null ? [{ label: "times out", act: () => void rt.engine.resolveWait(w.id, { timedOut: true }) }] : []);
    const signalOptions = (w: WaitRecord, then: () => void): Option[] => {
      const name = field(isRecord(w.spec) ? w.spec["where"] ?? null : null, "name");
      const schema = isRecord(w.spec) ? (w.spec["schema"] ?? null) : null;
      const given = o.answers?.[name] ?? o.answers?.[name.replace(/-\d+$/, "")];
      return (given ?? samples(schema)).map((v) => ({
        label: `sends ${name} ${short(v)}`,
        act: () => {
          rt.engine.signal(w.routineId, name, v, "explore");
          then();
        },
      }));
    };
    for (const w of pending) {
      if (used.has(w.id)) continue;
      used.add(w.id);
      const attention = rt.store.attention.byWait(w.id);
      switch (w.kind) {
        case "routine":
        case "slot":
          break;
        case "session": {
          const sess = rt.store.sessions.get(field(w.spec, "sessionId"));
          const ref = isRecord(sess?.ref ?? null) ? field(sess?.ref ?? null, "id") : "";
          const sig = pending.find((x) => !used.has(x.id) && x.routineId === w.routineId && isSignal(x));
          if (sig) used.add(sig.id);
          const end = (code: number) => () => runner.end(ref, code);
          const options = sig ? [...signalOptions(sig, end(0)), { label: "ends without sending a result", act: end(0) }] : [{ label: "ends", act: end(0) }];
          if (o.faults) options.push({ label: "crashes (exit 1)", act: end(1) }, ...timeout(w));
          out.push({ label: `${who(w.routineId)} · agent ${sess?.description ?? ref}`, options, routineId: w.routineId });
          break;
        }
        case "approval":
        case "review":
          if (attention) {
            out.push({
              routineId: w.routineId,
              label: `${who(w.routineId)} · you decide "${attention.title}"`,
              options: attention.options
                .filter((d) => !o.decisions || o.decisions.includes(d))
                .map((d) => ({ label: d, act: () => rt.engine.answer(attention.id, { decision: d, comment: "explorer comment", threads: [] }, "explore") })),
            });
          }
          break;
        case "input":
          if (attention) {
            const schema = isRecord(w.spec) ? (w.spec["schema"] ?? null) : null;
            out.push({
              routineId: w.routineId,
              label: `${who(w.routineId)} · you fill in "${attention.title}"`,
              options: samples(schema, 3).map((v) => ({ label: short(v), act: () => rt.engine.answer(attention.id, { values: v }, "explore") })),
            });
          }
          break;
        case "timer":
          out.push({ routineId: w.routineId, label: `${who(w.routineId)} · timer`, options: [{ label: "fires", act: () => void rt.engine.resolveWait(w.id, null) }] });
          break;
        default:
          if (isSignal(w)) out.push({ routineId: w.routineId, label: `${who(w.routineId)} · signal`, options: [...signalOptions(w, () => undefined), ...timeout(w)] });
          else {
            const space = rt.store.routines.get(w.routineId)?.space ?? null;
            const options: Option[] = o.events.flatMap((e) => {
              if (w.kind !== "event" || e.topic !== w.topic) return [];
              const inSpace = e.space === undefined ? space : e.space;
              const parsed = rt.registry.topics.get(e.topic)?.schema.safeParse(e.payload);
              if (!parsed) throw new Error(`event fixture uses unregistered topic ${e.topic}`);
              if (!parsed.success) throw new Error(`event fixture for ${e.topic} does not match its schema`);
              if ((inSpace !== null && !visibleIn(inSpace, space)) || !matches(parsed.data, isRecord(w.spec) ? w.spec["where"] : undefined)) return [];
              return [{ label: e.label, act: () => void rt.bus.publish(e.topic, e.payload, "explore", { space: inSpace }) }];
            });
            if (w.dueAt !== null) options.push({ label: "times out", act: () => void rt.engine.resolveWait(w.id, { timedOut: true }) });
            if (options.length) out.push({ routineId: w.routineId, label: `${who(w.routineId)} · ${w.topic ?? w.kind}`, options });
          }
      }
    }
    return out;
  };

  let outcome: PathOutcome = { kind: "truncated" };
  let transitions: TransitionWitness[];
  let patched: Record<string, Json> = {};
  try {
    if ("state" in start) begin();
    rt.start();
    if (!("state" in start)) begin();
    for (let depth = 0; depth <= o.maxDepth; depth++) {
      await settle();
      const r = rt.store.routines.get(routineId);
      if (!r) throw new Error("routine vanished");
      if (r.status === "failed" || ("state" in start && r.status === "active" && r.attempts > 0 && r.error)) {
        const msg = r.error ?? "failed";
        outcome = msg.startsWith(RETRIED)
          ? { kind: "retried", message: msg.slice(RETRIED.length) }
          : /contract: |guard of .* refused/.test(msg) ? { kind: "violation", message: msg } : { kind: "error", message: msg };
        break;
      }
      if ("state" in start && (r.visit !== 1 || r.status !== "active")) {
        const t = rt.store.history.list(routineId).reverse().find((h) => h.kind === "transition" && h.from === start.state);
        outcome = { kind: "exit", exit: t?.exit ?? null, to: t?.to ?? r.state };
        break;
      }
      if (r.status === "done" || r.status === "cancelled") {
        outcome = { kind: "finished", state: r.state, status: r.status };
        break;
      }
      if (depth === o.maxDepth || (!("state" in start) && r.visit - 1 >= start.maxTransitions)) break;
      const p = nextPoint(points());
      if (!p) {
        outcome = { kind: "stuck", waiting: rt.store.waits.pending({}).map((w) => `${who(w.routineId)}: ${w.kind} ${w.key}`) };
        break;
      }
      try {
        await choose(p).act();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        outcome = /^signal \S+ refused: |^invalid values: /.test(message) ? { kind: "pruned", message } : { kind: "error", message: `explorer could not answer: ${message}` };
        break;
      }
    }
  } catch (e) {
    outcome = { kind: "error", message: e instanceof Error ? e.message : String(e) };
  } finally {
    const entry = "state" in start ? start.state : def.initial;
    const witnesses = transitionWitnesses(def.name, rt.store.history.list(routineId, 1_000_000).reverse(), `explore ${def.name}/${entry} [${choices.map((c) => c.pick).join(",")}]`);
    transitions = "state" in start ? witnesses.slice(0, 1) : witnesses;
    const now = rt.store.routines.get(routineId)?.data ?? null;
    const was = "state" in start ? (choices.length ? (start.entries[choices[0]?.pick ?? 0]?.data ?? null) : null) : null;
    if (isRecord(now)) patched = Object.fromEntries(Object.entries(now).filter(([k, v]) => !isRecord(was) || JSON.stringify(was[k]) !== JSON.stringify(v)));
    await rt.stop().catch(() => undefined);
    rmSync(workRoot, { recursive: true, force: true });
  }
  if (exec.unanswered.length) outcome = { kind: "error", message: exec.unanswered.join("\n") };
  const calls = exec.calls.map((c) => [c.command, ...c.args].join(" ") + (c.input === undefined ? "" : `⏎${c.input}`));
  return { steps, outcome, transitions, choices, calls, patched, agents: [...runner.started] };
}

/** A fake ended session under each session id the entry data names, so the state can resume or fork it. */
function seedSessions(rt: ReturnType<typeof testRuntime>, routineId: string, data: Json, named: string[], now: number) {
  if (!isRecord(data)) return;
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== "string" || !value || !(named.includes(key) || key === "session" || /Session$/.test(key))) continue;
    if (rt.store.sessions.get(value)) continue;
    rt.store.sessions.insert({
      id: value, routineId, visit: 0, runner: "fake", ref: { id: `seeded-${value}` }, description: `seeded ${key}`, mode: "batch", status: "ended",
      exitCode: 0, attention: null, attentionAt: null, attachHint: null, startedAt: now, updatedAt: now, resumes: null, takeover: false, forkOf: null,
      profile: "", model: null, modelRequested: null, cwd: null, usage: null, tags: {},
    });
  }
}

function bounded(def: AnyWorkflow, maxTransitions: number): AnyWorkflow {
  // Park before running another state's code, even if it would otherwise move on without any external input.
  const states = Object.fromEntries(Object.entries(def.states).map(([name, st]) => [name, st.terminal ? st : {
    ...st,
    async onEnter(ctx: StateContext<string, unknown, unknown>) {
      if (ctx.routine.visit > maxTransitions) await ctx.wait.sleep("1d");
      else await st.onEnter?.(ctx);
    },
  }]));
  return { ...def, states };
}

function checkChildren(def: AnyWorkflow, o: Resolved, state?: string) {
  for (const s of state === undefined ? Object.values(def.states) : [def.states[state]]) {
    const child = s?.contract?.fanOut?.workflow;
    if (child && !o.children.some((c) => c.name === child)) throw new Error(`${def.name} starts ${child} (fanOut); pass it in children`);
  }
}

export async function exploreState(def: AnyWorkflow, state: string, opts: ExploreOptions = {}): Promise<StateReport> {
  const o = resolveOptions(opts);
  const st = def.states[state];
  if (!st) throw new Error(`unknown state ${state}`);
  checkChildren(def, o, state);
  let ways: Entry[];
  try {
    ways = await entries(def, state, opts.entries?.[state], opts.entriesFrom ?? "requires");
  } catch (e) {
    const failure: PathResult = { steps: [], transitions: [], calls: [], patched: {}, agents: [], outcome: { kind: "error", message: e instanceof Error ? e.message : String(e) } };
    return { state, contracted: Boolean(st.contract) || !st.run, paths: [failure], taken: {}, unreached: [], failures: [failure], truncated: 0, incomplete: false, pruned: 0 };
  }
  if (!ways.length) {
    const failure: PathResult = { steps: [], transitions: [], calls: [], patched: {}, agents: [], outcome: { kind: "error", message: "no way in: no sampled input and data satisfy the schemas and this state's requires" } };
    return { state, contracted: Boolean(st.contract) || !st.run, paths: [failure], taken: {}, unreached: [], failures: [failure], truncated: 0, incomplete: false, pruned: 0 };
  }
  const result = await walkPaths(def, { state, entries: ways }, o);
  const counts = new Map<string, number>();
  for (const p of result.paths) {
    if (p.outcome.kind !== "exit") continue;
    const k = st.contract ? p.outcome.exit : p.outcome.to;
    if (k !== null) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const taken = Object.fromEntries(counts);
  const declared = st.contract ? st.contract.exits.map((x) => x.name) : (st.next ?? []);
  return {
    state,
    contracted: Boolean(st.contract) || !st.run,
    ...result,
    taken,
    unreached: declared.filter((x) => !Object.hasOwn(taken, x)),
  };
}

async function walkPaths(def: AnyWorkflow, start: RunStart, o: Resolved) {
  const paths: PathResult[] = [];
  const todo: number[][] = [[]];
  while (todo.length && paths.length < o.maxPaths) {
    // Keep the existing depth-first ordering for state suites. From the start, try earlier forks first.
    const prefix = ("state" in start ? todo.pop() : todo.shift()) ?? [];
    const { choices, ...path } = await runPath(def, start, prefix, o);
    paths.push(path);
    const more: number[][] = [];
    for (let j = prefix.length; j < choices.length; j++) {
      const c = choices[j];
      if (!c) continue;
      for (let k = 1; k < c.arity; k++) more.push([...choices.slice(0, j).map((x) => x.pick), k]);
    }
    todo.push(...("state" in start ? more.reverse() : more));
  }
  return {
    paths,
    failures: paths.filter((p) => p.outcome.kind !== "exit" && p.outcome.kind !== "finished" && p.outcome.kind !== "truncated" && p.outcome.kind !== "pruned" && p.outcome.kind !== "retried"),
    pruned: paths.filter((p) => p.outcome.kind === "pruned").length,
    truncated: paths.filter((p) => p.outcome.kind === "truncated").length,
    incomplete: todo.length > 0,
  };
}

export interface FromStartOptions extends Omit<ExploreOptions, "states" | "entries"> {
  space?: string | null;
  /** Stop after this many transitions, even on a path that needs no external input. Defaults to 12. */
  maxTransitions?: number;
}

/** Explore a real start through several visits, carrying forward the data actually written by each one. */
export async function exploreFromStart<S extends string, I, D, IIn>(def: WorkflowDef<S, I, D, IIn>, input: NoInfer<IIn>, opts: FromStartOptions = {}) {
  const erased = def as unknown as AnyWorkflow;
  const o = resolveOptions(opts);
  checkChildren(erased, o);
  const maxTransitions = opts.maxTransitions ?? 12;
  if (!Number.isSafeInteger(maxTransitions) || maxTransitions < 1) throw new Error("maxTransitions must be a positive integer");
  const space = opts.space === undefined ? def.spaces?.[0] ?? null : opts.space;
  const result = await walkPaths(erased, { input, space, maxTransitions }, o);
  return { ...result, coverage: exitCoverage(erased, result.paths.flatMap((p) => p.transitions)) };
}

export async function exploreWorkflow(def: AnyWorkflow, opts: ExploreOptions = {}): Promise<StateReport[]> {
  const names = opts.states ?? Object.entries(def.states).filter(([, s]) => !s.terminal && s.run).map(([n]) => n);
  const out: StateReport[] = [];
  for (const n of names) out.push(await exploreState(def, n, opts));
  return out;
}

/** True when every state is contracted, no search budget was exhausted, and every declared exit is taken. */
export function clean(reports: StateReport[]): boolean {
  return reports.every((r) => r.contracted && !r.failures.length && !r.unreached.length && !r.incomplete && !r.truncated);
}

export function formatReport(reports: StateReport[]): string {
  const lines: string[] = [];
  for (const r of reports) {
    const ok = clean([r]);
    const taken = Object.entries(r.taken).map(([k, n]) => `${k} ×${String(n)}`).join(", ") || "none";
    lines.push(`${ok ? "✓" : "✗"} ${r.state.padEnd(14)} ${String(r.paths.length).padStart(3)} paths${r.incomplete ? "+" : ""} · exits taken: ${taken}`);
    if (!r.contracted) lines.push("    no contract: this state is code without a declaration");
    if (r.incomplete) lines.push("    stopped at maxPaths; untried paths remain");
    for (const u of r.unreached) lines.push(`    exit "${u}" has no witness${r.incomplete || r.truncated ? " within the search budget" : " in the explored paths"}`);
    if (r.truncated) lines.push(`    ${String(r.truncated)} path(s) cut off at maxDepth: not failures, not covered past that depth`);
    for (const f of r.failures) {
      const o = f.outcome;
      const what = o.kind === "violation" || o.kind === "error" ? o.message : o.kind === "stuck" ? `stuck, waiting for: ${o.waiting.join("; ") || "nothing"}` : o.kind;
      lines.push(`    ${o.kind}: ${what.split("\n").join("\n      ")}`);
      for (const s of f.steps) lines.push(`      · ${s}`);
    }
  }
  return lines.join("\n");
}
