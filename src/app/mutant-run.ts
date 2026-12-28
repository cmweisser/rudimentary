// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { appendFileSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { takeCoverage } from "node:v8";

/**
 * The test side of `rudimentary mutate`: what a suite's tests do differently when mutate runs them. mutate talks to
 * the test command through the environment, so it works whatever runs the tests.
 *
 * - On the unmutated run, `RUDIMENTARY_MUTATE_COVERAGE` (and `NODE_V8_COVERAGE`, the same directory) is set: each
 *   test takes V8's coverage before and after it runs, so its own lines land in a file of their own, listed with the
 *   test's name in `tests.jsonl`. Everything else in the directory (loading, between tests, other processes) ran
 *   outside any test.
 *   V8's offsets are those of the code that ran. When the tests run transformed code (Vitest, tsx: anything that
 *   compiles TypeScript or rewrites imports), that code is saved too, with its source map, listed in `sources.jsonl`;
 *   mutate maps V8's ranges through it to the file's lines, or selects nothing when there is no map.
 * - On a mutant's run, `RUDIMENTARY_MUTANT_TESTS` lists (as JSON) the tests that ran the mutated line: the others
 *   pass without running. A test that never runs a line cannot notice it changed. `*` is every test.
 * - With `RUDIMENTARY_MUTANT_TESTS` set, once one test fails the rest pass without running: one failure kills it.
 * - Without it (`mutate --all-tests`), every test runs as usual.
 */
export const MUTATE_ENV = {
  coverage: "RUDIMENTARY_MUTATE_COVERAGE",
  tests: "RUDIMENTARY_MUTANT_TESTS",
  mutant: "RUDIMENTARY_MUTANT",
} as const;

/** The index of test coverage files: one JSON line `{ name, file }` per test run. */
export const TESTS_INDEX = "tests.jsonl";
/** The index of transformed code that ran: one JSON line `{ url, file, map? }` per script that is not its file. */
export const SOURCES_INDEX = "sources.jsonl";
/**
 * Written when a test's coverage could not be told apart (two tests ran at once, or V8 wrote no file): mutate then
 * selects nothing, and every mutant runs every test.
 */
export const UNUSABLE_MARK = "unusable";

let taken = 0;
let running = 0;
let failed = false;

/** The project's scripts parsed so far, by V8 script id: their url, until looked at. */
const unseen = new Map<string, string>();
const seenUrls = new Set<string>();
let session: Session | undefined;

/** A module's source map as Vitest's module runner holds it, when the tests run under Vitest; plain otherwise. */
function runnerMap(path: string): { sources: string[]; mappings: string } | undefined {
  type Mapped = { map?: { sources?: string[]; mappings?: unknown }; sources?: string[]; _encoded?: unknown };
  const modules = (globalThis as { __vitest_worker__?: { evaluatedModules?: { fileToModulesMap?: Map<string, Set<{ id: string }>>; getModuleSourceMapById?: (id: string) => Mapped | null } } }).__vitest_worker__?.evaluatedModules;
  for (const m of modules?.fileToModulesMap?.get(path) ?? []) {
    const sm = modules?.getModuleSourceMapById?.(m.id);
    const sources = sm?.map?.sources ?? sm?.sources;
    const mappings = typeof sm?.map?.mappings === "string" ? sm.map.mappings : sm?._encoded;
    if (sources && typeof mappings === "string") return { sources, mappings };
  }
  return undefined;
}

/**
 * Saves the code of each project script that ran something other than its file (transformed), with its source map
 * when there is one to find: inline, or held by Vitest's module runner. An in-thread inspector session answers at once.
 */
function saveSources(dir: string): void {
  if (!session) {
    session = new Session();
    session.connect();
    session.on("Debugger.scriptParsed", ({ params: p }) => {
      if (p.url.startsWith("file:") && !p.url.includes("/node_modules/") && !seenUrls.has(p.url)) unseen.set(p.scriptId, p.url);
    });
    session.post("Debugger.enable");
  }
  for (const [scriptId, url] of unseen) {
    unseen.delete(scriptId);
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    session.post("Debugger.getScriptSource", { scriptId }, (err, r) => {
      if (err) return;
      const path = fileURLToPath(url);
      let original: string | undefined;
      try {
        original = readFileSync(path, "utf8");
      } catch {
        return;
      }
      if (r.scriptSource === original) return;
      const file = join(dir, `source-${String(process.pid)}-${String(seenUrls.size)}.txt`);
      writeFileSync(file, r.scriptSource);
      const map = runnerMap(path);
      appendFileSync(join(dir, SOURCES_INDEX), `${JSON.stringify({ url, file, ...(map ? { map } : {}) })}\n`);
    });
  }
}

/** Takes V8's coverage (resetting its counters) and names this process's new file `<tag>-…`; its path. */
function take(dir: string, tag: string): string | undefined {
  takeCoverage();
  let out: string | undefined;
  for (const f of readdirSync(dir)) {
    if (!f.startsWith(`coverage-${String(process.pid)}-`)) continue;
    // Renamed at once: V8 names files by the millisecond, and the next take in the same one would overwrite it.
    out = join(dir, `${tag}-${String(process.pid)}-${String(taken++)}.json`);
    renameSync(join(dir, f), out);
  }
  return out;
}

/** `run`, as mutate needs it run: recording its coverage, skipped when it cannot notice the mutant, or after a failure. */
export function mutantAware<A extends unknown[]>(name: string, run: (...a: A) => Promise<void>): (...a: A) => Promise<void> {
  return async (...a) => {
    const env = process.env;
    const dir = env[MUTATE_ENV.coverage];
    if (dir !== undefined && env["NODE_V8_COVERAGE"] === dir) {
      if (running > 0) writeFileSync(join(dir, UNUSABLE_MARK), `${name}: ran alongside another test`);
      running++;
      take(dir, "outside");
      try {
        await run(...a);
      } finally {
        running--;
        const file = take(dir, "test");
        saveSources(dir);
        if (file) appendFileSync(join(dir, TESTS_INDEX), `${JSON.stringify({ name, file })}\n`);
        else writeFileSync(join(dir, UNUSABLE_MARK), `${name}: V8 wrote no coverage`);
      }
      return;
    }
    const selected = env[MUTATE_ENV.tests];
    if (selected === undefined) return run(...a);
    if (failed || (selected !== "*" && !(JSON.parse(selected) as string[]).includes(name))) return;
    try {
      await run(...a);
    } catch (e) {
      failed = true;
      throw e;
    }
  };
}
