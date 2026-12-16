import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const source = (path: string) => readFileSync(path, "utf8");
function coreFiles(dir = "src/core"): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? coreFiles(path) : path.endsWith(".ts") ? [path] : [];
  }).sort();
}

it.fails("Engine is split along its seams", () => {
  const seams = { driver: "RoutineDriver", lifecycle: "RoutineLifecycle", waits: "WaitRegistry", sessions: "SessionManager", admission: "Admission" };
  const files = Object.keys(seams).map((part) => `src/core/engine/${part}.ts`)
    .concat(["index", "journal", "waits", "agent", "artifacts", "sessions", "routines"].map((facet) => `src/core/engine/ctx/${facet}.ts`));
  expect(files.filter((file) => !existsSync(file)), "missing engine parts").toEqual([]);
  for (const [part, name] of Object.entries(seams)) expect(source(`src/core/engine/${part}.ts`)).toMatch(new RegExp(`export class ${name}\\b`));
  expect(source("src/core/engine.ts")).not.toMatch(/\bclass Ctx\b/);
});

it("one path starts a session", () => {
  const sessions = "src/core/engine/sessions.ts";
  const files = coreFiles();
  const matches = (pattern: RegExp) => files.flatMap((file) => [...source(file).matchAll(pattern)].map(() => file));
  expect(matches(/\brunner\.start\(/g)).toEqual([sessions]);
  expect([...new Set(matches(/start-invoked:|\bstartInvokedKey\b/g))]).toEqual([sessions]);
  expect(matches(/\bfunction isModelUnavailable\(/g)).toEqual([sessions]);
  expect(source(sessions)).toMatch(/\bexport function isModelUnavailable\(/);
  const retry = files.filter((file) => /\basync afterFailure\(/.test(source(file)));
  expect(retry).toHaveLength(1);
  expect(matches(/(?<!function )\bisModelUnavailable\(/g).filter((file) => file !== sessions)).toEqual(retry);
  const body = source(retry[0]!).split(/\basync afterFailure\(/)[1]?.split(/^ {2}\}/m)[0];
  expect(body).toMatch(/\bisModelUnavailable\(/);
});

it.fails("no file in src/core over 520 lines", () => {
  const counts = coreFiles().map((file) => ({ file, lines: source(file).trimEnd().split("\n").length }));
  expect(counts.filter(({ lines }) => lines > 520)).toEqual([]);
});

it("engine modules form a one-way layering", () => {
  const json = execFileSync("node_modules/.bin/depcruise", ["src/core", "--config", ".dependency-cruiser.cjs", "--output-type", "json"], { encoding: "utf8" });
  const graph = JSON.parse(json) as { modules: { source: string }[]; summary: { violations: unknown[] } };
  const parts = ["kit", "writers", "waits", "sessions", "admission", "lifecycle", "driver", "ctx/index"];
  const files = new Set(graph.modules.map((m) => m.source));
  expect(parts.filter((part) => !files.has(`src/core/engine/${part}.ts`)), "missing layers").toEqual([]);
  expect(graph.summary.violations).toEqual([]);
});
