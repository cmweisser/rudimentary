// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnyWorkflow, Config } from "../core/define.ts";
import { clean, exploreState, type PathResult, type StateReport } from "./explore.ts";
import { codedStates } from "./suite.ts";

/**
 * `rudimentary test`: the contract explorer over every installed workflow, with no hand-written fixture, and a
 * suite skeleton per workflow (`--scaffold`) that lists every gap as a TODO. The CLI wires it; this module holds the
 * logic so tests can call it without a process.
 */

export interface InstallationOptions {
  /** Only these workflows (by name); default all installed ones. */
  workflows?: string[];
  /** `"predecessors"`: enter each state with what its incoming exits guarantee (audits preconditions). */
  entriesFrom?: "requires" | "predecessors";
  /** Called before each state is explored, for progress output. */
  onState?: (workflow: string, state: string) => void;
}

export interface WorkflowResult {
  workflow: string;
  states: StateReport[];
}

/** Every workflow the config installs: its modules' workflows, in order. */
export function installedWorkflows(config: Pick<Config, "modules">): AnyWorkflow[] {
  return config.modules.flatMap((m) => (m.workflows ?? []) as unknown as AnyWorkflow[]);
}

const errorReport = (state: string, message: string): StateReport => {
  const failure: PathResult = { steps: [], transitions: [], calls: [], patched: {}, agents: [], outcome: { kind: "error", message } };
  return { state, contracted: true, paths: [failure], taken: {}, unreached: [], failures: [failure], truncated: 0, incomplete: false, pruned: 0 };
};

/**
 * Explores each state with code of each installed workflow. Commands succeed with no output (strictExec off), so
 * the report shows what breaks when nothing is said about the world. Every other installed workflow stands in as a
 * child for fanOut states. A state the explorer cannot even start (a child that is not installed) is reported as an
 * error path rather than aborting the run.
 */
export async function exploreInstallation(config: Config, opts: InstallationOptions = {}): Promise<WorkflowResult[]> {
  const all = installedWorkflows(config);
  const names = all.map((w) => w.name);
  for (const n of opts.workflows ?? []) if (!names.includes(n)) throw new Error(`no installed workflow ${n}; installed: ${names.join(", ") || "none"}`);
  const chosen = opts.workflows?.length ? all.filter((w) => opts.workflows?.includes(w.name)) : all;
  const out: WorkflowResult[] = [];
  for (const w of chosen) {
    // A stub with the explored workflow's own name would clash with it in the registry.
    const children = all.filter((c) => c.name !== w.name);
    const states: StateReport[] = [];
    for (const state of codedStates(w)) {
      opts.onState?.(w.name, state);
      try {
        states.push(
          await exploreState(w, state, {
            config: { modules: config.modules, ...(config.pools ? { pools: config.pools } : {}), ...(config.spaces ? { spaces: config.spaces } : {}) },
            children,
            strictExec: false,
            ...(opts.entriesFrom ? { entriesFrom: opts.entriesFrom } : {}),
          }),
        );
      } catch (e) {
        states.push(errorReport(state, e instanceof Error ? e.message : String(e)));
      }
    }
    out.push({ workflow: w.name, states });
  }
  return out;
}

/** True when every explored state is clean (contracted, no failures, every exit taken, within budget). */
export function installationClean(results: WorkflowResult[]): boolean {
  return results.every((r) => clean(r.states));
}

const messageOf = (p: PathResult): string => {
  const o = p.outcome;
  if (o.kind === "error" || o.kind === "violation") return o.message;
  if (o.kind === "stuck") return `stuck, waiting for: ${o.waiting.join("; ") || "nothing"}`;
  return o.kind;
};

export interface FailureGroup {
  kind: PathResult["outcome"]["kind"];
  message: string;
  count: number;
  /** The first path that failed this way: its steps and the commands it ran. */
  example: PathResult;
}

/** Failures grouped by kind and message, so 40 paths that hit one parse error read as one line. */
export function failureGroups(r: StateReport): FailureGroup[] {
  const groups = new Map<string, FailureGroup>();
  for (const f of r.failures) {
    const message = messageOf(f);
    const key = `${f.outcome.kind}\0${message}`;
    const g = groups.get(key);
    if (g) g.count++;
    else groups.set(key, { kind: f.outcome.kind, message, count: 1, example: f });
  }
  return [...groups.values()];
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** One line per state, then what is wrong with it: exits never taken and failures, each with the path that showed it. */
export function renderReport(results: WorkflowResult[]): string {
  const lines: string[] = [];
  let states = 0;
  let dirty = 0;
  for (const w of results) {
    lines.push(w.workflow);
    if (!w.states.length) lines.push("  (no states with code)");
    for (const r of w.states) {
      states++;
      const ok = clean([r]);
      if (!ok) dirty++;
      const taken = Object.entries(r.taken).map(([k, n]) => `${k} ×${String(n)}`).join(", ") || "none";
      const extra = [r.pruned ? `${String(r.pruned)} pruned` : "", r.truncated ? `${String(r.truncated)} truncated` : ""].filter(Boolean).join(", ");
      lines.push(`  ${ok ? "✓" : "✗"} ${r.state.padEnd(16)} ${String(r.paths.length).padStart(3)} paths${r.incomplete ? "+" : ""} · exits taken: ${taken}${extra ? ` · ${extra}` : ""}`);
      if (!r.contracted) lines.push("      no contract: this state is code without a declaration");
      if (r.incomplete) lines.push("      stopped at maxPaths; untried paths remain");
      if (r.unreached.length) lines.push(`      never taken: ${r.unreached.join(", ")}`);
      if (r.truncated) lines.push(`      ${String(r.truncated)} path(s) cut off at maxDepth`);
      for (const g of failureGroups(r)) {
        const first = g.message.split("\n")[0] ?? "";
        lines.push(`      ${g.kind}${g.count > 1 ? ` ×${String(g.count)}` : ""}: ${cut(first, 200)}`);
        for (const s of g.example.steps) lines.push(`        · ${cut(s, 160)}`);
        if (g.example.calls.length) lines.push(`        ran: ${cut(g.example.calls.join("; "), 160)}`);
      }
    }
  }
  lines.push("");
  lines.push(dirty ? `${String(dirty)} of ${String(states)} state(s) not clean` : `all ${String(states)} state(s) clean`);
  return [...commonFailures(results), ...lines].join("\n");
}

/** What a failure that many states share usually means, and what to do about it. */
const HINTS: [RegExp, string][] = [
  [/^no way in/, "no sampled entry gets in: give the input fields the code checks (URLs, names) `.meta({ examples })`, or write cases with their entry"],
  [/\bx\b/, "a sampled string (\"x\") names something the installation must know (a workspace, a repo): give that input field `.meta({ examples })`"],
  [/Unexpected end of JSON input|is not valid JSON|JSON/, "a command answered nothing, as every command does here: say what it answers in cases (`commands()`, `githubWorld`) and give the state a `sampled` reason"],
  [/^guard of \S+ refused/, "a path left for a state with data that state's `requires` refuses: make the exit's `ensures` promise it, or (in samples) give this state a `requires` of its own"],
  [/unknown pool|unknown space|unknown topic/, "the explorer did not get the installation's pools, spaces or topics: pass `config` in the suite's options"],
];

/** The failures several states share, most common first, each with a hint: the report's first lines. */
function commonFailures(results: WorkflowResult[]): string[] {
  const counts = new Map<string, { states: number; hint: string | undefined }>();
  for (const w of results) {
    for (const r of w.states) {
      for (const message of new Set(failureGroups(r).map((g) => (g.message.split("\n")[0] ?? "").replace(/\s+/g, " ").trim()))) {
        const c = counts.get(message) ?? { states: 0, hint: HINTS.find(([re]) => re.test(message))?.[1] };
        c.states++;
        counts.set(message, c);
      }
    }
  }
  const shared = [...counts].filter(([, c]) => c.states > 1).sort((a, b) => b[1].states - a[1].states);
  if (!shared.length) return [];
  const out = ["failures several states share (fix these first):"];
  for (const [message, c] of shared.slice(0, 8)) {
    out.push(`  ${String(c.states).padStart(3)} states: ${cut(message, 110)}`);
    if (c.hint) out.push(`              → ${c.hint}`);
  }
  out.push("");
  return out;
}

/* --------------------------------------------------------------- scaffold */

const IDENT = /^[A-Za-z_$][\w$]*$/;
const key = (k: string) => (IDENT.test(k) ? k : JSON.stringify(k));
/** A regex literal's source matching `text` literally (slashes too, so it can sit between `/…/`). */
export function regexSource(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
/** Text safe inside a `//` comment: one line. */
const oneLine = (s: string, max = 140) => cut(s.replace(/\s+/g, " ").trim(), max);

/** Failures that came after the state ran commands: the fake answered them with nothing, which the state did not expect. */
const failedOnCommands = (r: StateReport) => r.failures.filter((f) => f.outcome.kind === "error" && f.calls.length > 0);

/**
 * Suite skeletons, one per workflow: `<workflow>.suite.ts` → its text. Each has a `cases` entry per state with
 * code (empty, with a TODO listing the exits not taken and the failures seen), a `sampled` reason to write for
 * states whose sampled run failed on commands, and `waive` empty with the exceptions the report suggests as
 * comments. It compiles as it is: the workflow comes in through `suite(workflow)`, since its import path is not
 * known here.
 */
export function scaffold(results: WorkflowResult[]): Record<string, string> {
  const files: Record<string, string> = {};
  for (const w of results) files[`${w.workflow}.suite.ts`] = scaffoldOne(w);
  return files;
}

function scaffoldOne(w: WorkflowResult): string {
  const L: string[] = [];
  L.push(`// A suite for ${w.workflow}, written by \`rudimentary test --scaffold\` as a starting point.`);
  L.push("// Each state's report from the explorer is under its cases. Turn every TODO into a case or an exception with why.");
  L.push('import { workflowSuite, type ExploreOptions } from "rudimentary/testing/contracts";');
  L.push("// Cases often need these too: commands({ \"gh pr view\": json(pr) }) says what a command answers.");
  L.push('// import { commands, json } from "rudimentary/testing/contracts";');
  L.push("");
  L.push("// TODO: import the workflow and run the suite with your test runner, e.g. with vitest:");
  L.push(`//   import { flow } from "../workflows/${w.workflow}.ts";`);
  L.push("//   for (const t of suite(flow, { config }).tests()) it.skipIf(t.skip !== undefined)(t.name, () => t.run(), 60_000);");
  L.push("// `options` is what `rudimentary test` explored with: your config's modules, pools and spaces (`config`), and the");
  L.push("// workflows a state starts as children (`children`). Without them, states that use a pool or a space fail.");
  L.push("export function suite(workflow: unknown, options: ExploreOptions = {}) {");
  L.push("  return workflowSuite(workflow, {");
  L.push("    options,");
  L.push("    cases: {");
  for (const r of w.states) {
    const todo: string[] = [];
    const taken = Object.keys(r.taken);
    if (taken.length) todo.push(`exits taken from samples: ${taken.join(", ")}; say what must happen for each.`);
    if (r.unreached.length) todo.push(`exits no explored path took: ${r.unreached.join(", ")}; add a case that takes each, or waive it.`);
    for (const g of failureGroups(r)) todo.push(`${g.kind}${g.count > 1 ? ` ×${String(g.count)}` : ""}: ${oneLine(g.message)}${g.example.calls.length ? ` (after ${oneLine(g.example.calls.join("; "), 80)})` : ""}`);
    L.push(`      ${key(r.state)}: [`);
    L.push(`        // TODO: ${todo[0] ?? "what must happen."}`);
    for (const t of todo.slice(1)) L.push(`        //   ${t}`);
    const example = r.unreached[0] ?? taken[0];
    L.push(`        // { name: "…", data: {}, expect: ${JSON.stringify(example ?? "exitName")} },`);
    L.push("      ],");
  }
  L.push("    },");
  const sampled = w.states.filter((r) => failedOnCommands(r).length > 0);
  L.push("    sampled: {");
  for (const r of sampled) {
    const calls = [...new Set(failedOnCommands(r).flatMap((f) => f.calls.map((c) => c.split(" ").slice(0, 3).join(" "))))];
    L.push(`      // Its sampled run failed after ${oneLine(calls.join(", "), 80)}, which answered nothing. Say why samples cannot run it,`);
    L.push("      // and give the world in its cases; or delete this line and keep the sampled run.");
    L.push(`      ${key(r.state)}: "TODO: why samples cannot run it (e.g. it asks GitHub: the cases say what GitHub answers)",`);
  }
  L.push("    },");
  L.push("    waive: {");
  const fails = w.states.flatMap((r) => failureGroups(r).filter((g) => g.kind === "error").map((g) => ({ state: r.state, g })));
  if (fails.length) {
    L.push("      // Errors a state raises on purpose. Only for those; a sampled run that fails on commands needs cases instead.");
    L.push("      // fails: {");
    for (const [state, gs] of Map.groupBy(fails, (f) => f.state)) {
      L.push(`      //   ${key(state)}: [`);
      for (const { g } of gs) L.push(`      //     { match: /${regexSource(oneLine(g.message.split("\n")[0] ?? "", 100))}/, why: "TODO" },`);
      L.push("      //   ],");
    }
    L.push("      // },");
  }
  const unreached = w.states.filter((r) => r.unreached.length);
  if (unreached.length) {
    L.push("      // Exits no path the explorer can drive takes, once cases have tried:");
    L.push("      // unreachable: {");
    for (const r of unreached) L.push(`      //   ${key(r.state)}: { ${r.unreached.map((x) => `${key(x)}: "TODO: why"`).join(", ")} },`);
    L.push("      // },");
  }
  const partial = w.states.filter((r) => r.incomplete);
  if (partial.length) {
    L.push("      // More paths than maxPaths (loops whose branches multiply):");
    L.push(`      // partial: { ${partial.map((r) => `${key(r.state)}: "TODO: why"`).join(", ")} },`);
  }
  const truncates = w.states.filter((r) => r.truncated);
  if (truncates.length) {
    L.push("      // Paths cut off at maxDepth (a person can loop there on purpose):");
    L.push(`      // truncates: { ${truncates.map((r) => `${key(r.state)}: "TODO: why"`).join(", ")} },`);
  }
  const bare = w.states.filter((r) => !r.contracted);
  if (bare.length) L.push(`      // uncontracted: { states: [${bare.map((r) => JSON.stringify(r.state)).join(", ")}], why: "TODO" },`);
  L.push("    },");
  L.push("  });");
  L.push("}");
  L.push("");
  return L.join("\n");
}

/* ---------------------------------------------------------------- scratch */

/**
 * Runs `fn` in a fresh temporary directory with `RUDIMENTARY_HOME` pointing at another one, and restores both
 * afterwards. Workflow states may use node:fs with relative paths, and configs may read the home at import, so the
 * config should be imported inside `fn`. Needs a process whose cwd can change (not a worker thread).
 */
export async function inScratch<T>(fn: (dirs: { cwd: string; home: string }) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "rudimentary-test-"));
  const cwd = join(root, "cwd");
  const home = join(root, "home");
  mkdirSync(cwd);
  mkdirSync(home);
  // Workflows and configs derive default paths from these (os.homedir() reads HOME): all of them point into the
  // scratch directory, so a state that writes under a default path writes there, not in the user's files.
  const vars = ["RUDIMENTARY_HOME", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];
  const before = { cwd: process.cwd(), env: Object.fromEntries(vars.map((v) => [v, process.env[v]])) };
  process.env["RUDIMENTARY_HOME"] = home;
  process.env["HOME"] = home;
  for (const [v, sub] of [["XDG_CONFIG_HOME", ".config"], ["XDG_DATA_HOME", ".local/share"], ["XDG_STATE_HOME", ".local/state"], ["XDG_CACHE_HOME", ".cache"]] as const) {
    process.env[v] = join(home, sub);
  }
  process.chdir(cwd);
  try {
    return await fn({ cwd, home });
  } finally {
    process.chdir(before.cwd);
    for (const [v, value] of Object.entries(before.env)) {
      if (value === undefined) Reflect.deleteProperty(process.env, v);
      else process.env[v] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

/** Writes the scaffold's files into `dir`, never over an existing file. */
export function writeScaffold(dir: string, files: Record<string, string>): { written: string[]; skipped: string[] } {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const skipped: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    if (existsSync(path)) {
      skipped.push(path);
      continue;
    }
    writeFileSync(path, text, { flag: "wx" });
    written.push(path);
  }
  return { written, skipped };
}
