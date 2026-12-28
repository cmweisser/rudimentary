// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import type { AnyWorkflow } from "../core/define.ts";
import type { Json } from "../core/json.ts";
import type { ExecResult } from "../ports/system.ts";
import { exitCoverage, type TransitionWitness } from "./coverage.ts";
import { exploreState, formatReport, type ExploreOptions, type PathResult, type StateReport } from "./explore.ts";
import { mutantAware } from "./mutant-run.ts";

/**
 * Workflow suites (`rudimentary/testing/contracts`): one test per state, built from the contract explorer, a
 * table of cases that say what must happen, and reasoned exceptions for what the explorer cannot do.
 * See docs/testing.md for how to write one and docs/design-testing.md for why it looks like this.
 */

/** What commands answer: `ExploreOptions["exec"]`. */
export type ExecFake = NonNullable<ExploreOptions["exec"]>;

/**
 * What every explored path of a case must do. A string or a list is shorthand for `{ exit }`.
 *
 * - `exit`: the exit it leaves through (one of them, for a list);
 * - `runs`: commands it ran, each matched by prefix (a string) or a pattern, against `command arg arg…`
 *   (stdin follows a `⏎`);
 * - `never`: commands it must not run;
 * - `patched`: data fields it changed, and their values (a subset of what it changed).
 *
 * Paths that end in an error are judged by the suite's `fails` exceptions, not here; pruned, retried and
 * truncated paths are not paths the workflow can take to an exit, and are not judged either.
 */
export type Expect = string | string[] | ExpectSpec;
export interface ExpectSpec {
  exit: string | string[];
  runs?: (string | RegExp)[];
  never?: (string | RegExp)[];
  patched?: Record<string, Json>;
}

/** One row of a state's table: where it starts, what the world and the agents say, and what must happen. */
export interface Case {
  /** What it shows, in a few words: the row's name in the report. */
  name: string;
  /** Input fields, merged over a sampled input. */
  input?: Record<string, Json>;
  /** Entry data, merged over the data defaults; it must satisfy the data schema and the state's `requires`. */
  data?: Record<string, Json>;
  /** What agents send, by signal name: one value or several (each a branch). "Given the agent says …". */
  answers?: Record<string, Json | Json[]>;
  /** The options a person picks on cards: only these. */
  decisions?: string[];
  /** What commands answer (see `commands`). With `exec`, an unanswered command fails the path unless `strictExec: false`. */
  exec?: ExecFake;
  strictExec?: boolean;
  /** Events offered to the state's event waits. */
  events?: ExploreOptions["events"];
  /** Files the state finds. */
  files?: Record<string, string>;
  /** Run before exploring the case (to set what a fake the workflow closes over returns). */
  setup?: () => void;
  /** Explore the case on another build of the workflow (other settings), with the same name. */
  workflow?: unknown;
  /** Anything else the explorer takes, over the suite's options. */
  options?: ExploreOptions;
  /** What must happen. Without it, the case only adds paths and exit witnesses. */
  expect?: Expect;
  /**
   * A check of your own, after the case is explored: what went wrong, one line each (empty: fine). For effects that
   * do not go through commands, such as writes to a fake the workflow closes over (reset it in `setup`).
   */
  check?: (paths: PathResult[]) => string[];
}

/** What the explorer cannot do for a workflow, each with why. Every exception is checked for staleness. */
export interface Waivers {
  /** States not explored at all: state → why. */
  skip?: Record<string, string>;
  /** Errors a state raises on purpose: state → what the message matches, and why. Unused ones fail as stale. */
  fails?: Record<string, { match: RegExp; why: string }[]>;
  /** Declared exits no path the explorer can drive takes: state → exit → why. Taken ones fail as stale. */
  unreachable?: Record<string, Record<string, string>>;
  /** States explored only up to `maxPaths` (critique loops, whose branches multiply): state → why. */
  partial?: Record<string, string>;
  /** States a person can keep in a loop on purpose, cut at `maxDepth`: state → why. */
  truncates?: Record<string, string>;
  /** States with code but no contract yet, and why. Each must still be uncontracted. */
  uncontracted?: { states: string[]; why: string };
}

export interface SuiteSpec {
  /** Explorer options for every state and case (config, children, …). */
  options?: ExploreOptions;
  /** Per state, its table of cases. */
  cases?: Record<string, Case[]>;
  /**
   * Per state, why it is not also explored from sampled entries (the default: every state is, besides its
   * cases). Give a reason when samples cannot run it, e.g. "it needs a published PR to poll; the cases give one".
   */
  sampled?: Record<string, string>;
  /** Per state, explorer options for its sampled exploration only (a larger maxPaths, say). */
  sampledOptions?: Record<string, ExploreOptions>;
  waive?: Waivers;
}

export interface SuiteTest {
  name: string;
  /** Set when the test is skipped: why. */
  skip?: string;
  /** Throws an `Error` with the report when the state fails; `log` receives one line per case. */
  run: (log?: (line: string) => void) => Promise<void>;
}

export interface WorkflowSuite {
  workflow: AnyWorkflow;
  /** The tests, for any runner: `for (const t of suite.tests()) test(t.name, { skip: t.skip }, () => t.run())`. */
  tests(): SuiteTest[];
}

const asList = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);
const spec = (e: Expect): ExpectSpec => (typeof e === "string" || Array.isArray(e) ? { exit: e } : e);
const hit = (pat: string | RegExp, call: string) => (typeof pat === "string" ? call.startsWith(pat) : pat.test(call));
const messageOf = (p: PathResult) => (p.outcome.kind === "error" || p.outcome.kind === "violation" ? p.outcome.message : "");

/** The expectation's breaches on these paths, one line each, with the path that broke it. */
export function checkExpect(e: Expect, paths: PathResult[]): string[] {
  const x = spec(e);
  const exits = asList(x.exit);
  const out: string[] = [];
  for (const p of paths) {
    if (["error", "pruned", "retried", "truncated"].includes(p.outcome.kind)) continue;
    const where = `\n      path: ${p.steps.join(" · ") || "(no branch points)"}`;
    const took = p.outcome.kind === "exit" ? p.outcome.exit : null;
    if (took === null || !exits.includes(took)) {
      const got = p.outcome.kind === "exit" ? `exit ${String(p.outcome.exit)}` : p.outcome.kind === "violation" ? `a contract violation: ${p.outcome.message}` : p.outcome.kind;
      out.push(`expected exit ${exits.join(" | ")}, got ${got}${where}`);
    }
    for (const r of x.runs ?? []) if (!p.calls.some((c) => hit(r, c))) out.push(`expected a command matching ${String(r)}; ran ${p.calls.join("; ") || "nothing"}${where}`);
    for (const r of x.never ?? []) for (const c of p.calls.filter((c) => hit(r, c))) out.push(`ran \`${c}\`, which it must never (${String(r)})${where}`);
    for (const [k, v] of Object.entries(x.patched ?? {})) {
      if (JSON.stringify(p.patched[k]) !== JSON.stringify(v)) out.push(`expected data.${k} = ${JSON.stringify(v)}, got ${JSON.stringify(p.patched[k] ?? null)}${where}`);
    }
  }
  return out;
}

/**
 * Why an expectation would pass without saying anything: no path it judges (every one pruned, retried, failed or
 * cut off), or a list of every exit the state has with nothing else checked.
 */
function hollow(c: Case, e: Expect, paths: PathResult[], declared: string[]): string[] {
  const out: string[] = [];
  const judged = paths.filter((p) => !["error", "pruned", "retried", "truncated"].includes(p.outcome.kind));
  if (!judged.length) {
    const why = paths.map((p) => (p.outcome.kind === "pruned" || p.outcome.kind === "retried" || p.outcome.kind === "error" ? `${p.outcome.kind}: ${p.outcome.message}` : p.outcome.kind));
    out.push(`no path reached what the expectation speaks about (${why.join("; ") || "no paths"})`);
  }
  const x = spec(e);
  const exits = asList(x.exit);
  const checksMore = Boolean(x.runs?.length || x.never?.length || (x.patched && Object.keys(x.patched).length) || c.check);
  if (declared.length > 1 && declared.every((d) => exits.includes(d)) && !checksMore) {
    out.push("the expectation lists every exit of the state and checks nothing else: say what must happen, or drop `expect` and let the name say which paths the case adds");
  }
  return out;
}

/** A value the case itself gave an agent that the signal's schema refuses: the case is wrong, not a sample. */
function refusedAnswers(answers: Record<string, unknown>, paths: PathResult[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (p.outcome.kind !== "pruned") continue;
    const m = /^signal (\S+) refused: /.exec(p.outcome.message);
    const name = m?.[1];
    if (name !== undefined && (name in answers || name.replace(/-\d+$/, "") in answers)) out.add(`the answer the case gives ${name} is refused by its schema: ${p.outcome.message}`);
  }
  return [...out];
}

function caseOptions(state: string, base: ExploreOptions, c: Case): ExploreOptions {
  const o: ExploreOptions = { ...base, ...c.options };
  if (c.input !== undefined || c.data !== undefined) o.entries = { ...o.entries, [state]: [{ ...(c.input ? { input: c.input } : {}), ...(c.data ? { data: c.data } : {}) }] };
  if (c.answers) o.answers = { ...o.answers, ...Object.fromEntries(Object.entries(c.answers).map(([k, v]) => [k, asList(v)])) };
  if (c.decisions) o.decisions = c.decisions;
  if (c.exec) {
    o.exec = c.exec;
    o.strictExec = c.strictExec ?? true;
  } else if (c.strictExec !== undefined) o.strictExec = c.strictExec;
  if (c.events) o.events = c.events;
  if (c.files) o.files = { ...o.files, ...c.files };
  return o;
}

/** The states of `workflow` with code: what a suite tests. */
export function codedStates(workflow: AnyWorkflow): string[] {
  return Object.entries(workflow.states).filter(([, s]) => !s.terminal && s.run).map(([n]) => n);
}

/**
 * A workflow's suite: per state with code, its sampled exploration and its cases, then the exceptions checked.
 * A state fails when a path breaks its contract, throws (unless `fails` says it may), gets stuck, runs past
 * `maxPaths` (unless `partial`) or `maxDepth` (unless `truncates`); when a case's expectation does not hold; when
 * the exits taken by all its paths together differ from the declared ones less `unreachable`; or when an exception
 * no longer applies.
 */
export function workflowSuite(workflow: unknown, s: SuiteSpec = {}): WorkflowSuite {
  const flow = workflow as AnyWorkflow;
  const w = s.waive ?? {};
  const coded = codedStates(flow);
  for (const state of [...Object.keys(s.cases ?? {}), ...Object.keys(s.sampled ?? {}), ...Object.keys(w.skip ?? {}), ...Object.keys(w.fails ?? {}), ...Object.keys(w.unreachable ?? {}), ...Object.keys(w.partial ?? {}), ...Object.keys(w.truncates ?? {})]) {
    if (!coded.includes(state)) throw new Error(`${flow.name}: the suite names ${state}, which is not a state with code`);
  }
  for (const [state, exits] of Object.entries(w.unreachable ?? {})) {
    const declared = flow.states[state]?.contract?.exits.map((x) => x.name) ?? [];
    for (const exit of Object.keys(exits)) if (!declared.includes(exit)) throw new Error(`${flow.name}: unreachable names ${state}.${exit}, which is not a declared exit`);
  }
  const pending = new Set(w.uncontracted?.states ?? []);

  async function runState(state: string, log: (line: string) => void) {
    const declared = flow.states[state]?.contract?.exits.map((x) => x.name) ?? [];
    const problems: string[] = [];
    const reports: string[] = [];
    const witnesses: TransitionWitness[] = [];
    const meant = w.fails?.[state] ?? [];
    const used = new Set<number>();
    const tally = { incomplete: false, truncated: 0 };
    const judge = (label: string, r: StateReport, c?: Case) => {
      if (!r.contracted) problems.push(`${label}: the state has code but no contract`);
      const failures = r.failures.filter((p) => {
        if (p.outcome.kind === "error") {
          const i = meant.findIndex((m) => m.match.test(messageOf(p)));
          if (i >= 0) {
            used.add(i);
            return false;
          }
        }
        return true;
      });
      if (failures.length) problems.push(`${label}:\n${formatReport([{ ...r, failures, unreached: [] }])}`);
      if (c?.expect !== undefined) {
        for (const line of checkExpect(c.expect, r.paths)) problems.push(`${label}: ${line}`);
        for (const line of hollow(c, c.expect, r.paths, declared)) problems.push(`${label}: ${line}`);
      }
      if (c?.answers) for (const line of refusedAnswers(c.answers, r.paths)) problems.push(`${label}: ${line}`);
      if (c?.check) for (const line of c.check(r.paths)) problems.push(`${label}: ${line}`);
      tally.incomplete ||= r.incomplete;
      tally.truncated += r.truncated;
      witnesses.push(...r.paths.flatMap((p) => p.transitions));
      const taken = Object.entries(r.taken).map(([k, n]) => `${k} ×${String(n)}`).join(", ") || "none";
      const extra = [r.pruned ? `${String(r.pruned)} pruned` : "", r.truncated ? `${String(r.truncated)} truncated` : "", r.incomplete ? "more than maxPaths" : ""].filter(Boolean).join(", ");
      const line = `${label}: ${String(r.paths.length)} path(s) · exits ${taken}${extra ? ` · ${extra}` : ""}`;
      reports.push(line);
      log(line);
    };
    const why = s.sampled?.[state];
    if (why === undefined) judge("sampled entries", await exploreState(flow, state, { ...s.options, ...s.sampledOptions?.[state] }));
    for (const c of s.cases?.[state] ?? []) {
      c.setup?.();
      const on = (c.workflow as AnyWorkflow | undefined) ?? flow;
      if (on.name !== flow.name) throw new Error(`case "${c.name}" explores ${on.name}, not ${flow.name}`);
      judge(`case "${c.name}"`, await exploreState(on, state, caseOptions(state, s.options ?? {}, c)), c);
    }
    meant.forEach((m, i) => {
      if (!used.has(i)) problems.push(`stale exception: fails ${String(m.match)} (${m.why}) matched no path`);
    });
    const { incomplete, truncated } = tally;
    if (incomplete && w.partial?.[state] === undefined) problems.push("more paths than maxPaths: raise it, narrow the case, or list the state in partial with why");
    if (!incomplete && w.partial?.[state] !== undefined) problems.push(`stale exception: partial (${w.partial[state]}) but every path was explored`);
    if (truncated && w.truncates?.[state] === undefined) problems.push(`${String(truncated)} path(s) cut off at maxDepth: list the state in truncates with why, if a person can loop there on purpose`);
    if (!truncated && w.truncates?.[state] !== undefined) problems.push(`stale exception: truncates (${w.truncates[state]}) but no path was cut off`);
    const { missing } = exitCoverage(flow, witnesses, { states: [state] });
    const unreached = new Set(missing.map((m) => m.exit));
    const listed = w.unreachable?.[state] ?? {};
    for (const exit of unreached) if (listed[exit] === undefined) problems.push(`exit ${exit} is never taken: add a case that takes it, or list it in unreachable with why`);
    for (const [exit, reason] of Object.entries(listed)) if (!unreached.has(exit)) problems.push(`stale exception: unreachable ${exit} (${reason}) is taken`);
    if (problems.length) throw new Error(`${flow.name} · ${state}\n${reports.map((r) => `  ${r}`).join("\n")}\n\n${problems.join("\n\n")}`);
  }

  return {
    workflow: flow,
    tests(): SuiteTest[] {
      const out: SuiteTest[] = [
        {
          name: `${flow.name} · every state with code declares its contract`,
          run: () => {
            const bare = coded.filter((n) => !flow.states[n]?.contract).sort();
            const listed = [...pending].sort();
            if (JSON.stringify(bare) !== JSON.stringify(listed)) {
              return Promise.reject(new Error(`uncontracted states ${JSON.stringify(bare)}, listed ${JSON.stringify(listed)}${w.uncontracted ? ` (${w.uncontracted.why})` : ""}`));
            }
            return Promise.resolve();
          },
        },
      ];
      for (const state of coded) {
        if (pending.has(state)) continue;
        const skip = w.skip?.[state];
        out.push(skip !== undefined ? { name: `${flow.name} · ${state}`, skip, run: () => Promise.resolve() } : { name: `${flow.name} · ${state}`, run: (log) => runState(state, log ?? (() => undefined)) });
      }
      // Under `rudimentary mutate`: coverage per test, and only the tests that run a mutated line (see mutant-run.ts).
      return out.map((t) => ({ ...t, run: mutantAware(t.name, t.run) }));
    },
  };
}

/**
 * What is missing for the installed `workflows` to be covered by `suites`: a workflow without a suite, a state with
 * code the suite's build lacks, or a contracted exit (name and target) absent from it. Suites may build a workflow
 * with other settings; the shape must match. `ignore` lists workflows covered elsewhere.
 */
export function suiteCoverage(workflows: readonly unknown[], suites: readonly WorkflowSuite[], ignore: readonly string[] = []): string[] {
  const byName = new Map(suites.map((x) => [x.workflow.name, x.workflow]));
  const missing: string[] = [];
  for (const w of workflows as AnyWorkflow[]) {
    if (ignore.includes(w.name)) continue;
    const built = byName.get(w.name);
    if (!built) {
      missing.push(`${w.name}: no suite`);
      continue;
    }
    for (const [name, st] of Object.entries(w.states)) {
      if (!st.run || st.terminal) continue;
      const mine = built.states[name];
      if (!mine?.run) {
        missing.push(`${w.name}/${name}: not a state with code in the suite's build`);
        continue;
      }
      for (const x of st.contract?.exits ?? []) {
        if (!mine.contract?.exits.some((e) => e.name === x.name && e.to === x.to)) missing.push(`${w.name}/${name}.${x.name} → ${x.to}: not in the suite's build`);
      }
    }
  }
  return missing;
}

type Answer = Partial<ExecResult> | ((line: string, input?: string) => Partial<ExecResult> | undefined);

/**
 * Command answers by prefix: keys are matched against `command arg arg…`, the longest matching key wins. A value
 * is the result (`{ stdout, code, stderr }`) or a function of the whole line and stdin. Unmatched commands get
 * `undefined` (with `strictExec`, a failure that names the command).
 *
 *     commands({ "gh pr view": json(pr), "gh pr merge": { code: 1, stderr: "branch protection" }, "git push": {} })
 */
export function commands(table: Record<string, Answer>, fallback?: ExecFake): ExecFake {
  const keys = Object.keys(table).sort((a, b) => b.length - a.length);
  return (command, args, input) => {
    const line = [command, ...args].join(" ");
    const key = keys.find((k) => line === k || line.startsWith(`${k} `));
    if (key === undefined) return fallback?.(command, args, input);
    const a = table[key];
    return typeof a === "function" ? a(line, input) : a;
  };
}

/** A command result whose stdout is `value` as JSON. */
export function json(value: unknown): Partial<ExecResult> {
  return { stdout: JSON.stringify(value) };
}

/** A copy of `workflow` that runs in space `name` (for `ctx.space.settings`); give the space in the config. */
export function inSpace<W>(workflow: W, name: string): W {
  return { ...(workflow as object), spaces: [name] } as W;
}
