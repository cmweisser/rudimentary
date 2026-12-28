// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { appendFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { takeCoverage } from "node:v8";

/**
 * The test side of `rudimentary mutate`: what a suite's tests do differently when mutate runs them. mutate talks to
 * the test command through the environment, so it works whatever runs the tests.
 *
 * - On the unmutated run, `RUDIMENTARY_MUTATE_COVERAGE` (and `NODE_V8_COVERAGE`, the same directory) is set: each
 *   test takes V8's coverage before and after it runs, so its own lines land in a file of their own, listed with the
 *   test's name in `tests.jsonl`. Everything else in the directory (loading, between tests, other processes) ran
 *   outside any test.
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
/**
 * Written when a test's coverage could not be told apart (two tests ran at once, or V8 wrote no file): mutate then
 * selects nothing, and every mutant runs every test.
 */
export const UNUSABLE_MARK = "unusable";

let taken = 0;
let running = 0;
let failed = false;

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
