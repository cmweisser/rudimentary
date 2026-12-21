import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineModule, defineSignal, defineWorkflow, type AnyWorkflow, type Config, type StateContext } from "../core/define.ts";
import { field, isRecord, type Json } from "../core/json.ts";
import type { WaitRecord } from "../core/model.ts";
import { versionOf, VERSION_KEY } from "../core/replay.ts";
import type { ExecResult, FileSystem } from "../ports/system.ts";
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
  children?: AnyWorkflow[];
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
}

export type PathOutcome =
  | { kind: "exit"; exit: string | null; to: string }
  | { kind: "violation"; message: string }
  | { kind: "error"; message: string }
  | { kind: "stuck"; waiting: string[] }
  | { kind: "truncated" };

export interface PathResult {
  /** What happened at each branch point, in order: the readable form of the generated test. */
  steps: string[];
  outcome: PathOutcome;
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
}

const ROUTINE = "explored";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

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

async function entries(def: AnyWorkflow, state: string, given?: { input?: Record<string, Json>; data?: Record<string, Json> }[]): Promise<Entry[]> {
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
      if (!input.success) throw new Error(`entry ${String(i + 1)} of ${state}: input does not match the input schema`);
      if (!data.success) throw new Error(`entry ${String(i + 1)} of ${state}: data does not match the data schema`);
      const ok = await admitted(input.data as Json, data.data as Json);
      if (ok !== true) throw new Error(`entry ${String(i + 1)} of ${state} is refused by its requires: ${ok}`);
      out.push({ label: `enter with input ${short(input.data as Json, 60)}, data ${short(diff(base, data.data as Json), 60)}`, act: () => undefined, input: input.data as Json, data: data.data as Json });
    }
    return out;
  }
  const ins = sampledInputs.map(parseInput).filter((r) => r.success).map((r) => r.data as Json);
  const req = st?.contract?.requires ?? null;
  const datas = (req ? samples(req, 6).map((v) => ({ ...base, ...(isRecord(v) ? v : {}) })) : [base])
    .map(parseData)
    .filter((r) => r.success)
    .map((r) => r.data as Json);
  for (const input of ins.length ? ins : [null]) {
    for (const data of datas) {
      if ((await admitted(input, data)) !== true) continue;
      out.push({ label: `enter with input ${short(input, 60)}, data ${short(diff(base, data), 60)}`, act: () => undefined, input, data });
      if (out.length >= 8) return out;
    }
  }
  return out;
}

function diff(base: Record<string, Json>, data: Json): Json {
  if (!isRecord(data)) return data;
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => JSON.stringify(base[k]) !== JSON.stringify(v)));
}

/** Run one path: `prefix` picks the option at each branch point (0 past its end). */
type Resolved = Required<Omit<ExploreOptions, "states" | "files" | "config" | "entries" | "exec">> & Pick<ExploreOptions, "entries" | "exec"> & { files: Record<string, string>; config: Partial<Config> };

/**
 * The workflow as explored: the state under test as written, every other
 * state a manual stand-in (no code, its guard kept), so the routine stops
 * where it leaves and the next state's own behaviour is not charged to this
 * one. No retry policies: a throw fails the path at once instead of waiting
 * out a backoff.
 */
function explored(def: AnyWorkflow, state: string): AnyWorkflow {
  const states = Object.fromEntries(
    Object.entries(def.states).map(([n, st]) => {
      if (n === state || st.terminal) return [n, withoutRetry(st)];
      return [n, { title: st.title ?? n, next: [], ...(st.guard ? { guard: st.guard } : {}), ...(st.contract ? { contract: st.contract } : {}) }];
    }),
  );
  return { ...withoutRetry(def), states };
}

function withoutRetry<T extends { retry?: unknown }>(x: T): T {
  const copy = { ...x };
  delete copy.retry;
  return copy;
}

function configFor(def: AnyWorkflow, o: Resolved): Config {
  const stubs = o.children.map((c) => stubFor(c, o.faults));
  const kept = (o.config.modules ?? []).map((m) => ({ ...m, workflows: [], jobs: [], runners: [] }));
  return { ...o.config, jobs: [], triggers: [], modules: [...kept, defineModule({ name: "explore", workflows: [def, ...stubs] })], defaultRunner: "fake" };
}

async function runPath(def: AnyWorkflow, state: string, prefix: number[], o: Resolved) {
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

  const start = choose({ label: "entry", options: await entries(def, state, o.entries?.[state]) }) as Entry;
  const runner = new FakeRunner();
  // Each path gets its own work directory, removed afterwards.
  const workRoot = mkdtempSync(join(tmpdir(), "rudimentary-explore-"));
  const rt = testRuntime(configFor(explored(def, state), o), { workRoot, tickMs: 5, sessionPollMs: 5, adapters: { runners: [runner], fs: memoryFs(o.files), exec: new FakeExec(o.exec) } });
  const now = Date.now();
  rt.store.routines.insert({
    id: ROUTINE, workflow: def.name, key: null, title: `explore ${state}`, status: "active", state, visit: 1,
    input: start.input, data: start.data, progress: null, control: { step: false, breakpoints: [] }, agentOverrides: {},
    attempts: 0, error: null, priority: 0, parentId: null, space: def.spaces?.find((x) => x !== null) ?? null, createdAt: now, updatedAt: now,
  });
  rt.store.journal.put({ routineId: ROUTINE, visit: 1, key: "__seq", result: rt.store.events.lastSeq(), at: now });
  rt.store.journal.put({ routineId: ROUTINE, visit: 1, key: VERSION_KEY, result: versionOf(def), at: now });
  rt.store.history.append({ routineId: ROUTINE, at: now, kind: "start", from: null, to: state, message: "explore", by: "explore" }, start.data);

  const snapshot = () =>
    JSON.stringify([
      rt.store.waits.pending({}).map((w) => w.id),
      rt.store.routines.list({ limit: 1000 }).map((r) => [r.id, r.status, r.state, r.visit]),
      runner.started.length,
      rt.store.sessions.list({}).map((s) => s.status),
    ]);
  const settle = async () => {
    let last = "";
    let same = 0;
    const end = Date.now() + 5000;
    for (;;) {
      await rt.engine.idle();
      // The session provider polls once a second; answer for it as soon as the store has the session ended, the same way.
      for (const w of rt.store.waits.pending({ kind: "session" })) {
        const sess = rt.store.sessions.get(field(w.spec, "sessionId"));
        if (sess?.status === "ended") rt.engine.resolveWait(w.id, { timedOut: false, value: { sessionId: sess.id, status: sess.status, exitCode: sess.exitCode } });
      }
      await sleep(4);
      const s = snapshot();
      if (s === last) {
        if (++same >= 4) return;
      } else {
        same = 0;
        last = s;
      }
      if (Date.now() > end) throw new Error("the runtime did not settle within 5s");
    }
  };

  const who = (routineId: string) => (routineId === ROUTINE ? state : `child ${rt.store.routines.get(routineId)?.workflow ?? routineId}`);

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
      return samples(schema).map((v) => ({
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
              options: attention.options.map((d) => ({ label: d, act: () => rt.engine.answer(attention.id, { decision: d, comment: "explorer comment", threads: [] }, "explore") })),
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
          else if (w.dueAt !== null) out.push({ routineId: w.routineId, label: `${who(w.routineId)} · ${w.kind} ${w.key}`, options: [{ label: "times out", act: () => void rt.engine.resolveWait(w.id, { timedOut: true }) }] });
      }
    }
    return out;
  };

  let outcome: PathOutcome = { kind: "truncated" };
  try {
    rt.start();
    for (let depth = 0; depth < o.maxDepth; depth++) {
      await settle();
      const r = rt.store.routines.get(ROUTINE);
      if (!r) throw new Error("routine vanished");
      if (r.status === "failed" || (r.status === "active" && r.attempts > 0 && r.error)) {
        const msg = r.error ?? "failed";
        outcome = /contract: |guard of .* refused/.test(msg) ? { kind: "violation", message: msg } : { kind: "error", message: msg };
        break;
      }
      if (r.visit !== 1 || r.status !== "active") {
        const t = rt.store.history.list(ROUTINE).find((h) => h.kind === "transition" && h.from === state);
        const contracted = Boolean(def.states[state]?.contract);
        outcome = { kind: "exit", exit: contracted ? (t?.message.split(":")[0] ?? null) : null, to: t?.to ?? r.state };
        break;
      }
      const p = nextPoint(points());
      if (!p) {
        outcome = { kind: "stuck", waiting: rt.store.waits.pending({}).map((w) => `${who(w.routineId)}: ${w.kind} ${w.key}`) };
        break;
      }
      try {
        await choose(p).act();
      } catch (e) {
        outcome = { kind: "error", message: `explorer could not answer: ${e instanceof Error ? e.message : String(e)}` };
        break;
      }
    }
  } catch (e) {
    outcome = { kind: "error", message: e instanceof Error ? e.message : String(e) };
  } finally {
    await rt.stop().catch(() => undefined);
    rmSync(workRoot, { recursive: true, force: true });
  }
  return { steps, outcome, choices };
}

export async function exploreState(def: AnyWorkflow, state: string, opts: ExploreOptions = {}): Promise<StateReport> {
  const o: Resolved = { children: opts.children ?? [], faults: opts.faults ?? false, maxPaths: opts.maxPaths ?? 64, maxDepth: opts.maxDepth ?? 24, files: opts.files ?? {}, config: opts.config ?? {}, ...(opts.entries ? { entries: opts.entries } : {}), ...(opts.exec ? { exec: opts.exec } : {}) };
  const st = def.states[state];
  if (!st) throw new Error(`unknown state ${state}`);
  for (const w of new Set(Object.values(def.states).flatMap((s) => (s.contract?.fanOut ? [s.contract.fanOut.workflow] : [])))) {
    if (!o.children.some((c) => c.name === w)) throw new Error(`${def.name} starts ${w} (fanOut); pass it in children`);
  }
  const paths: PathResult[] = [];
  let ways: Entry[];
  try {
    ways = await entries(def, state, o.entries?.[state]);
  } catch (e) {
    const failure: PathResult = { steps: [], outcome: { kind: "error", message: e instanceof Error ? e.message : String(e) } };
    return { state, contracted: Boolean(st.contract) || !st.run, paths: [failure], taken: {}, unreached: [], failures: [failure], truncated: 0, incomplete: false };
  }
  if (!ways.length) {
    const failure: PathResult = { steps: [], outcome: { kind: "error", message: "no way in: no sampled input and data satisfy the schemas and this state's requires" } };
    return { state, contracted: Boolean(st.contract) || !st.run, paths: [failure], taken: {}, unreached: [], failures: [failure], truncated: 0, incomplete: false };
  }
  const todo: number[][] = [[]];
  let incomplete = false;
  while (todo.length) {
    if (paths.length >= o.maxPaths) {
      incomplete = true;
      break;
    }
    const prefix = todo.pop() ?? [];
    const { steps, outcome, choices } = await runPath(def, state, prefix, o);
    paths.push({ steps, outcome });
    // Every untried option at a branch past the prefix is a path still to run.
    for (let j = choices.length - 1; j >= prefix.length; j--) {
      const c = choices[j];
      if (!c) continue;
      for (let k = c.arity - 1; k >= 1; k--) todo.push([...choices.slice(0, j).map((x) => x.pick), k]);
    }
  }
  const taken: Record<string, number> = {};
  for (const p of paths) {
    if (p.outcome.kind !== "exit") continue;
    const k = p.outcome.exit ?? p.outcome.to;
    taken[k] = (taken[k] ?? 0) + 1;
  }
  const declared = st.contract ? st.contract.exits.map((x) => x.name) : (st.next ?? []);
  return {
    state,
    contracted: Boolean(st.contract) || !st.run,
    paths,
    taken,
    unreached: incomplete ? [] : declared.filter((x) => !(x in taken)),
    failures: paths.filter((p) => p.outcome.kind !== "exit" && p.outcome.kind !== "truncated"),
    truncated: paths.filter((p) => p.outcome.kind === "truncated").length,
    incomplete,
  };
}

export async function exploreWorkflow(def: AnyWorkflow, opts: ExploreOptions = {}): Promise<StateReport[]> {
  const names = opts.states ?? Object.entries(def.states).filter(([, s]) => !s.terminal && s.run).map(([n]) => n);
  const out: StateReport[] = [];
  for (const n of names) out.push(await exploreState(def, n, opts));
  return out;
}

/** True when every state is contracted, every path exits cleanly, and every declared exit is taken. */
export function clean(reports: StateReport[]): boolean {
  return reports.every((r) => r.contracted && !r.failures.length && !r.unreached.length);
}

export function formatReport(reports: StateReport[]): string {
  const lines: string[] = [];
  for (const r of reports) {
    const ok = r.contracted && !r.failures.length && !r.unreached.length;
    const taken = Object.entries(r.taken).map(([k, n]) => `${k} ×${String(n)}`).join(", ") || "none";
    lines.push(`${ok ? "✓" : "✗"} ${r.state.padEnd(14)} ${String(r.paths.length).padStart(3)} paths${r.incomplete ? "+" : ""} · exits taken: ${taken}`);
    if (!r.contracted) lines.push("    no contract: this state is code without a declaration");
    for (const u of r.unreached) lines.push(`    exit "${u}" is declared but no path takes it`);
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
