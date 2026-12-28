// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Constantin Michael Weisser
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { cp, glob, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MUTATE_ENV, SOURCES_INDEX, TESTS_INDEX, UNUSABLE_MARK } from "./mutant-run.ts";

/**
 * `rudimentary mutate`: mutation testing for workflow code. It plants one-line bugs (a flipped comparison, a
 * swapped boolean operator, a dropped negation or early return, another exit's name) in a copy of the project and
 * runs the test command against each. A mutant the command still passes on survives: no case says what must
 * happen there. Generation is pure and line-based; the runner is separate.
 */

export type Operator = "comparison" | "boolean" | "negation" | "early-return" | "exit-name";

export interface Mutant {
  id: number;
  /** Relative to the project root, with forward slashes. */
  file: string;
  /** 1-based. */
  line: number;
  operator: Operator;
  /** The line as it is, and the line the mutant puts in its place ("" removes it, keeping line numbers). */
  original: string;
  replacement: string;
  /** What changes, in a few characters: `>= → >`, `ctx.exit("a" → ctx.exit("b"`, `line removed`. */
  change: string;
}

/* ---------------------------------------------------------------- masking */

interface ScanState {
  block: boolean;
  template: boolean;
}

// A `/` after one of these (or at the start) begins a regex literal, not a division.
const REGEX_AFTER = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";"]);

/**
 * The line with everything that is not code blanked, same length: comments become spaces, the insides of strings,
 * template literals and regex literals become `_` (their delimiters stay). Operators are only looked for in what
 * is left. Block comments and template literals may span lines: `st` carries that over.
 */
export function maskLine(line: string, st: ScanState): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i] ?? "";
    if (st.block) {
      if (line.startsWith("*/", i)) {
        out += "  ";
        i += 2;
        st.block = false;
      } else {
        out += " ";
        i++;
      }
      continue;
    }
    if (st.template) {
      // ${…} inside a template is code, but treating it as text only means fewer mutants.
      if (ch === "\\") {
        out += "__";
        i += 2;
      } else if (ch === "`") {
        out += "`";
        i++;
        st.template = false;
      } else {
        out += "_";
        i++;
      }
      continue;
    }
    if (line.startsWith("//", i)) {
      out += " ".repeat(line.length - i);
      break;
    }
    if (line.startsWith("/*", i)) {
      out += "  ";
      i += 2;
      st.block = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      out += ch;
      i++;
      while (i < line.length && line[i] !== ch) {
        out += line[i] === "\\" ? "__" : "_";
        i += line[i] === "\\" ? 2 : 1;
      }
      if (i < line.length) {
        out += ch;
        i++;
      }
      continue;
    }
    if (ch === "`") {
      out += "`";
      i++;
      st.template = true;
      continue;
    }
    if (ch === "/") {
      const before = out.trimEnd();
      const prev = before.slice(-1);
      if (REGEX_AFTER.has(prev) || /\b(return|typeof|case)$/.test(before)) {
        out += "/";
        i++;
        let inClass = false;
        while (i < line.length && (inClass || line[i] !== "/")) {
          if (line[i] === "\\") {
            out += "__";
            i += 2;
            continue;
          }
          if (line[i] === "[") inClass = true;
          else if (line[i] === "]") inClass = false;
          out += "_";
          i++;
        }
        if (i < line.length) {
          out += "/";
          i++;
        }
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out.slice(0, line.length);
}

/* ------------------------------------------------------------- generation */

const FLIP: Record<string, string> = { ">=": ">", ">": ">=", "<=": "<", "<": "<=", "===": "!==", "!==": "===", "&&": "||", "||": "&&" };
// Only operators with a space on both sides: `=>` arrows and `Array<T>` generics never match.
const COMPARISON = /(?<= )(===|!==|>=|<=|<|>)(?= )/g;
const BOOLEAN = /(?<= )(&&|\|\|)(?= )/g;
const NEGATION = /\bif \(!(?![=!])/g;
const EXIT_CALL = /\bctx\.exit\((["'])|\bexit: (["'])/g;
const FUNCTION_START = /\b(?:async\s+)?run\s*\(|\bthen\s*:|\bfunction\b/;
// Lines that declare types or import, and doc comment lines outside a seen `/*`: nothing there runs.
const NOT_CODE = /^(\*|import\b|export\s+(type|interface|declare)\b|type\s|interface\s|declare\s)/;

const tally = (m: string, c: string) => m.split(c).length - 1;
const balanced = (m: string) => tally(m, "(") === tally(m, ")") && tally(m, "{") === tally(m, "}");

/** The quoted name at masked position `q` (the opening quote), read from the raw line. */
function quoted(raw: string, masked: string, q: number): { name: string; end: number } | null {
  const quote = masked[q];
  if (!quote) return null;
  const end = masked.indexOf(quote, q + 1);
  if (end < 0) return null;
  const name = raw.slice(q + 1, end);
  return /^[\w-]+$/.test(name) ? { name, end } : null;
}

/** The mutants of one file's source, in line order. `id`s count from `firstId`. */
export function mutantsOf(file: string, source: string, firstId = 0): Mutant[] {
  const lines = source.split("\n");
  const st: ScanState = { block: false, template: false };
  const masked = lines.map((l) => maskLine(l, st));
  const out: Omit<Mutant, "id">[] = [];
  const add = (line: number, operator: Operator, replacement: string, change: string) => {
    out.push({ file, line: line + 1, operator, original: lines[line] ?? "", replacement, change });
  };

  // Exit names, by line: a swapped name must be one the same state could take, or the contract check kills the
  // mutant for free. The state is approximated by the function the line is in (`run(`, `then:`), else the file.
  const usedAt: { line: number; name: string }[] = [];
  masked.forEach((m, n) => {
    for (const x of m.matchAll(EXIT_CALL)) {
      const got = quoted(lines[n] ?? "", m, x.index + x[0].length - 1);
      if (got) usedAt.push({ line: n, name: got.name });
    }
  });
  const depth: number[] = [];
  masked.reduce((d, m, n) => {
    depth[n] = d;
    return d + tally(m, "{") - tally(m, "}");
  }, 0);
  const siblings = (n: number): string[] => {
    let from = n;
    while (from >= 0 && !FUNCTION_START.test(masked[from] ?? "")) from--;
    let to = from + 1;
    while (from >= 0 && to < masked.length && (depth[to] ?? 0) > (depth[from] ?? 0)) to++;
    const inside = from >= 0 && n < to;
    return [...new Set(usedAt.filter((u) => !inside || (u.line >= from && u.line < to)).map((u) => u.name))].sort();
  };

  masked.forEach((m, n) => {
    const raw = lines[n] ?? "";
    const code = m.trim();
    if (!code || NOT_CODE.test(code)) return;
    const swap = (at: number, len: number, by: string) => raw.slice(0, at) + by + raw.slice(at + len);

    for (const re of [COMPARISON, BOOLEAN]) {
      for (const x of m.matchAll(re)) {
        const op = x[1] ?? "";
        const by = FLIP[op];
        if (by) add(n, re === COMPARISON ? "comparison" : "boolean", swap(x.index, op.length, by), `${op} → ${by}`);
      }
    }
    for (const x of m.matchAll(NEGATION)) add(n, "negation", swap(x.index + x[0].length - 1, 1, ""), "if (!… → if (…");

    // An early way out: dropping it lets the code fall through to what comes after.
    const nextCode = masked.slice(n + 1).find((l) => l.trim() !== "")?.trim() ?? "";
    const earlyReturn = /^return ctx\.exit\(.*\);?$/.test(code) && !nextCode.startsWith("}");
    const guard = /^if \(.*\) return\b.*;$/.test(code);
    if ((earlyReturn || guard) && balanced(code)) add(n, "early-return", "", "line removed");

    for (const x of m.matchAll(EXIT_CALL)) {
      const q = x.index + x[0].length - 1;
      const got = quoted(raw, m, q);
      if (!got) continue;
      for (const other of siblings(n)) {
        if (other === got.name) continue;
        const head = x[0].slice(0, -1);
        add(n, "exit-name", raw.slice(0, q + 1) + other + raw.slice(got.end), `${head}"${got.name}" → ${head}"${other}"`);
      }
    }
  });
  return out.map((x, i) => ({ id: firstId + i, ...x }));
}

/** The source with the mutant applied; throws when its line is no longer what it was. */
export function applyMutant(source: string, m: Mutant): string {
  const lines = source.split("\n");
  if (lines[m.line - 1] !== m.original) throw new Error(`${m.file}:${String(m.line)} changed since the mutant was made`);
  lines[m.line - 1] = m.replacement;
  return lines.join("\n");
}

/** `max` mutants spread evenly over the list, so a cap does not keep only the first file's. */
export function spread<T>(list: T[], max: number | undefined): T[] {
  if (max === undefined || list.length <= max) return list;
  return Array.from({ length: max }, (_, i) => list[Math.floor((i * list.length) / max)]).filter((x): x is T => x !== undefined);
}

/** Files named by paths or globs, relative to `root`, sorted and without node_modules. */
export async function expandFiles(patterns: string[], root: string): Promise<string[]> {
  const found = new Set<string>();
  for (const p of patterns) {
    if (!/[*?[{]/.test(p)) {
      if (!existsSync(resolve(root, p))) throw new Error(`no such file: ${p}`);
      found.add(relative(root, resolve(root, p)));
      continue;
    }
    let any = false;
    for await (const f of glob(p, { cwd: root, exclude: (name) => basename(name) === "node_modules" })) {
      found.add(relative(root, resolve(root, f)));
      any = true;
    }
    if (!any) throw new Error(`no file matches ${p}`);
  }
  return [...found].map((f) => f.split(sep).join("/")).sort();
}

/** The mutants of these files (relative to `root`). */
export async function generate(files: string[], root: string): Promise<Mutant[]> {
  const out: Mutant[] = [];
  for (const f of files) out.push(...mutantsOf(f, await readFile(join(root, f), "utf8"), out.length));
  return out;
}

/* --------------------------------------------------------- test coverage */

/** A V8 coverage range: `count` is how often the code in [startOffset, endOffset) ran. */
interface V8Range {
  startOffset: number;
  endOffset: number;
  count: number;
}
interface V8Script {
  url: string;
  functions: { ranges: V8Range[] }[];
}

/** How often each character of `code` ran: V8 lists nested ranges after the ones they are in, so later ones win. */
function paint(length: number, functions: V8Script["functions"]): Uint32Array {
  const counts = new Uint32Array(length);
  const ranges = functions.flatMap((f) => f.ranges).map((r, i) => ({ ...r, i }));
  ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset || a.i - b.i);
  for (const r of ranges) counts.fill(r.count, Math.max(0, r.startOffset), Math.min(length, r.endOffset));
  return counts;
}

/** Calls `ran(line, column)` (0-based) for each non-blank character of `code` that ran. */
function eachRun(code: string, counts: Uint32Array, ran: (line: number, col: number) => void): void {
  let line = 0;
  let start = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code.charCodeAt(i);
    if (ch === 10) {
      line++;
      start = i + 1;
    } else if (ch !== 32 && ch !== 9 && ch !== 13 && (counts[i] ?? 0) > 0) ran(line, i - start);
  }
}

/**
 * The 1-based lines of `source` that ran, by V8's block coverage of one script whose code is the file's own (plain
 * JavaScript, or TypeScript whose types were blanked in place); a line ran when any of its non-blank characters did.
 */
export function linesRun(source: string, functions: V8Script["functions"]): Set<number> {
  const out = new Set<number>();
  eachRun(source, paint(source.length, functions), (line) => out.add(line + 1));
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** A source map's `mappings`: per generated line, its segments as [column, source index, original line]. */
export function decodeMappings(mappings: string): [number, number, number][][] {
  const lines: [number, number, number][][] = [];
  let src = 0;
  let orig = 0;
  for (const text of mappings.split(";")) {
    const segs: [number, number, number][] = [];
    let col = 0;
    for (const seg of text.split(",")) {
      if (!seg) continue;
      const v: number[] = [];
      let n = 0;
      let shift = 0;
      for (const c of seg) {
        const d = B64.indexOf(c);
        n += (d & 31) << shift;
        if (d & 32) shift += 5;
        else {
          v.push(n & 1 ? -(n >>> 1) : n >>> 1);
          n = 0;
          shift = 0;
        }
      }
      col += v[0] ?? 0;
      if (v.length < 4) continue;
      src += v[1] ?? 0;
      orig += v[2] ?? 0;
      segs.push([col, src, orig]);
    }
    lines.push(segs);
  }
  return lines;
}

/** A source map, as far as mapping lines needs it. */
export interface LineMap {
  sources?: string[];
  mappings?: string;
}

/** The last inline source map in `code`, if any. */
function inlineMap(code: string): LineMap | undefined {
  const all = [...code.matchAll(/\/\/[#@] sourceMappingURL=data:application\/json[^,\n]*;base64,([A-Za-z0-9+/=]+)/g)];
  const b64 = all.at(-1)?.[1];
  return b64 === undefined ? undefined : (JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as LineMap);
}

/**
 * The 1-based lines of `file` that ran, when the script V8 covered is `code`, a transform of it: each character that
 * ran counts for the original line its source map segment points to. The map is `given`, else inline in `code`; null
 * when neither names the file.
 */
export function mappedLinesRun(code: string, file: string, functions: V8Script["functions"], given?: LineMap): Set<number> | null {
  const map = given ?? inlineMap(code);
  if (!map) return null;
  const sources = map.sources ?? [];
  const want = sources.length === 1 ? 0 : sources.findIndex((s) => s === file || s.endsWith(`/${file}`));
  if (want < 0 || map.mappings === undefined) return null;
  const segments = decodeMappings(map.mappings);
  const out = new Set<number>();
  let at = -1;
  let k = 0;
  eachRun(code, paint(code.length, functions), (line, col) => {
    const segs = segments[line] ?? [];
    if (line !== at) {
      at = line;
      k = 0;
    }
    while (k + 1 < segs.length && (segs[k + 1]?.[0] ?? Infinity) <= col) k++;
    const seg = segs[k];
    if (seg && seg[0] <= col && seg[1] === want) out.add(seg[2] + 1);
  });
  return out;
}

/** Which lines of the mutated files each test ran on the unmutated copy, and which ran outside any test. */
export interface TestCoverage {
  /** Test name → file (relative, as mutants name it) → lines. */
  tests: Map<string, Map<string, Set<number>>>;
  /** Lines that ran while no test was running: loading the modules, between tests, other processes. */
  outside: Map<string, Set<number>>;
}

/**
 * Reads the coverage `mutantAware` tests left in `dir` after a run in `copy` (see mutant-run.ts); `off`, with why,
 * when there is none to select by: no suite test recorded any, or two ran at once.
 */
export async function readTestCoverage(dir: string, copy: string, files: string[]): Promise<TestCoverage | { off: string }> {
  const names = await readdir(dir).catch(() => [] as string[]);
  if (names.includes(UNUSABLE_MARK)) return { off: (await readFile(join(dir, UNUSABLE_MARK), "utf8")).trim() };
  if (!names.includes(TESTS_INDEX)) return { off: "no workflowSuite test recorded its coverage" };
  const index = (await readFile(join(dir, TESTS_INDEX), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { name: string; file: string });
  const roots = [copy, await realpath(copy)];
  const sources = new Map<string, string>();
  for (const f of files) sources.set(f, await readFile(join(copy, f), "utf8"));
  const fileOf = (url: string): string | undefined => {
    if (!url.startsWith("file:")) return undefined;
    const path = fileURLToPath(url);
    for (const r of roots) {
      const rel = relative(r, path).split(sep).join("/");
      if (sources.has(rel)) return rel;
    }
    return undefined;
  };
  // The transformed code that ran, by url (mutant-run.ts): V8's offsets are into it, not into the file.
  const ran = new Map<string, { code: string; map?: LineMap }>();
  if (names.includes(SOURCES_INDEX)) {
    for (const l of (await readFile(join(dir, SOURCES_INDEX), "utf8")).split("\n").filter(Boolean)) {
      const { url, file, map } = JSON.parse(l) as { url: string; file: string; map?: LineMap };
      if (!ran.has(url)) ran.set(url, { code: await readFile(file, "utf8"), ...(map ? { map } : {}) });
    }
  }
  let unmapped: string | undefined;
  const read = async (path: string): Promise<Map<string, Set<number>>> => {
    const out = new Map<string, Set<number>>();
    const { result } = JSON.parse(await readFile(path, "utf8")) as { result: V8Script[] };
    for (const script of result) {
      const f = fileOf(script.url);
      const source = f === undefined ? undefined : sources.get(f);
      if (f === undefined || source === undefined) continue;
      const lines = out.get(f) ?? new Set<number>();
      const t = ran.get(script.url);
      const run = t === undefined ? linesRun(source, script.functions) : mappedLinesRun(t.code, f, script.functions, t.map);
      if (run === null) unmapped ??= `${f} ran transformed, without an inline source map naming it`;
      for (const l of run ?? []) lines.add(l);
      out.set(f, lines);
    }
    return out;
  };
  const merge = (into: Map<string, Set<number>>, from: Map<string, Set<number>>) => {
    for (const [f, lines] of from) {
      const have = into.get(f) ?? new Set<number>();
      for (const l of lines) have.add(l);
      into.set(f, have);
    }
  };
  const tests = new Map<string, Map<string, Set<number>>>();
  const claimed = new Set<string>();
  for (const { name, file } of index) {
    claimed.add(resolve(file));
    const into = tests.get(name) ?? new Map<string, Set<number>>();
    merge(into, await read(file));
    tests.set(name, into);
  }
  const outside = new Map<string, Set<number>>();
  for (const n of names) if (n.endsWith(".json") && !claimed.has(resolve(dir, n))) merge(outside, await read(join(dir, n)));
  if (unmapped !== undefined) return { off: unmapped };
  return { tests, outside };
}

/** The tests a mutant must run: those that ran its line. Null when every test must, because it ran outside them. */
export function testsFor(c: TestCoverage, m: Mutant): string[] | null {
  if (c.outside.get(m.file)?.has(m.line)) return null;
  return [...c.tests].filter(([, files]) => files.get(m.file)?.has(m.line)).map(([name]) => name);
}

/* ----------------------------------------------------------------- runner */

export type Status = "killed" | "survived" | "timeout" | "skipped";

export interface MutantResult extends Mutant {
  status: Status;
  ms: number;
  /** The tests it ran, picked by coverage; absent when it ran them all. */
  tests?: string[];
  /** Why it was skipped. */
  note?: string;
}

export interface MutationReport {
  command: string[];
  baselineMs: number;
  /** Mutants generated; `results` holds those that ran (fewer with `max`). */
  generated: number;
  results: MutantResult[];
  counts: Record<Status, number>;
  /** How each mutant's tests were picked: by the coverage of the unmutated run, or all of them (and why). */
  selection: "coverage" | { off: string };
}

export interface RunOptions {
  /** The project to copy: where the command runs. */
  root: string;
  mutants: Mutant[];
  command: string[];
  jobs?: number;
  timeoutMs?: number;
  /** Run each mutant's command with only the suite tests that ran its line (default true); see mutant-run.ts. */
  select?: boolean;
  /** Where the copies go; default the system's temp directory. */
  workDir?: string;
  onResult?: (r: MutantResult, done: number, total: number) => void;
  /** How many were generated before a cap picked `mutants`; for the report. */
  generated?: number;
}

interface CommandResult {
  code: number | null;
  timedOut: boolean;
  output: string;
}

/** Process groups of the test commands running now: killed when the run is interrupted. */
const running = new Set<number>();

function killGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Runs `command` in `cwd`; on timeout kills its whole process group, so test runners' workers go too. */
export function runCommand(command: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<CommandResult> {
  const [cmd, ...args] = command;
  if (!cmd) return Promise.reject(new Error("no command"));
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid !== undefined) running.add(child.pid);
    const done = () => {
      if (child.pid !== undefined) running.delete(child.pid);
    };
    let output = "";
    const keep = (b: Buffer) => {
      output = (output + b.toString()).slice(-4000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("error", (e) => {
      done();
      clearTimeout(timer);
      resolvePromise({ code: 127, timedOut, output: `${output}\n${e.message}` });
    });
    child.on("close", (code) => {
      done();
      clearTimeout(timer);
      resolvePromise({ code, timedOut, output });
    });
  });
}

/**
 * Copies the project to `dest` without `.git` and without node_modules. The top-level node_modules becomes a
 * directory of links to the original's entries, except packages that point back into the project (workspaces, a
 * package linked to itself): those point into the copy, so the mutant is what they load. Nested node_modules are
 * linked whole.
 */
export async function copyProject(root: string, dest: string, skip: string[] = []): Promise<void> {
  const realRoot = await realpath(root);
  const modules: string[] = [];
  await cp(root, dest, {
    recursive: true,
    filter: (src) => {
      if (src === root) return true;
      if (skip.some((s) => src === s || src.startsWith(s + sep))) return false;
      const name = basename(src);
      if (name === ".git") return false;
      if (name === "node_modules") {
        modules.push(src);
        return false;
      }
      return true;
    },
  });
  const inProject = (p: string) => p.startsWith(realRoot + sep) && !relative(realRoot, p).split(sep).includes("node_modules");
  const linkEntry = async (src: string, at: string) => {
    const real = await realpath(src).catch(() => src);
    await symlink(inProject(real) ? join(dest, relative(realRoot, real)) : src, at);
  };
  for (const src of modules) {
    const at = join(dest, relative(root, src));
    await mkdir(dirname(at), { recursive: true });
    if (dirname(src) !== root) {
      await symlink(src, at);
      continue;
    }
    await mkdir(at);
    for (const e of await readdir(src, { withFileTypes: true })) {
      if (e.name.startsWith("@") && e.isDirectory()) {
        await mkdir(join(at, e.name));
        for (const s of await readdir(join(src, e.name))) await linkEntry(join(src, e.name, s), join(at, e.name, s));
      } else await linkEntry(join(src, e.name), join(at, e.name));
    }
  }
}

async function inCopy<T>(root: string, work: string, prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(work, prefix));
  try {
    await copyProject(root, dir, [work]);
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Default `jobs`: half the cores, at most 6. Each job is a test process; mutate is not meant to take the machine. */
export function defaultJobs(cores = availableParallelism()): number {
  return Math.max(1, Math.min(6, Math.floor(cores / 2)));
}

/**
 * Runs the command once on an unmutated copy (it must pass: a failing baseline makes every mutant look killed),
 * then once per mutant, `jobs` at a time, each in its own fresh copy.
 *
 * The unmutated run records which lines each workflowSuite test runs (mutant-run.ts). A mutant then runs only the
 * tests that ran its line, and stops at its first failing test: a test that never reaches a line behaves the same
 * with it changed, and one failure kills a mutant, so the verdicts are those of running everything. A line that
 * also ran outside any test (when the module loaded) runs every test, up to the first failure. `select: false`
 * runs every test of every mutant.
 */
export async function runMutants(o: RunOptions): Promise<MutationReport> {
  const root = resolve(o.root);
  const timeoutMs = o.timeoutMs ?? 10 * 60_000;
  const jobs = Math.max(1, o.jobs ?? defaultJobs());
  const work = await mkdtemp(join(o.workDir ?? tmpdir(), "rudimentary-mutate-"));
  // Interrupted (Ctrl-C, a kill): the test commands run detached in their own process groups, so they would outlive
  // this process, and the copies would stay. Kill them, remove the copies, and exit as interrupted.
  const interrupted = (sig: NodeJS.Signals) => {
    for (const pid of running) killGroup(pid);
    rmSync(work, { recursive: true, force: true });
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    const started = Date.now();
    const coverageDir = join(work, "coverage");
    await mkdir(coverageDir);
    const files = [...new Set(o.mutants.map((m) => m.file))];
    const coverageEnv = { ...process.env, NODE_V8_COVERAGE: coverageDir, [MUTATE_ENV.coverage]: coverageDir };
    let coverage: TestCoverage | { off: string } = { off: "--all-tests" };
    const base = await inCopy(root, work, "baseline-", async (dir) => {
      if (o.select === false) return runCommand(o.command, dir, timeoutMs);
      const r = await runCommand(o.command, dir, timeoutMs, coverageEnv);
      if (r.code === 0 && !r.timedOut) coverage = await readTestCoverage(coverageDir, dir, files);
      return r;
    });
    await rm(coverageDir, { recursive: true, force: true });
    if (base.timedOut || base.code !== 0) {
      throw new Error(`the test command ${base.timedOut ? "timed out" : `fails (exit ${String(base.code)})`} on an unmutated copy of ${root}; fix it first (a copy lives in ${o.workDir ?? tmpdir()}: relative paths out of the project break there; --work picks another place)\n${base.output.trim()}`);
    }
    const baselineMs = Date.now() - started;
    const results: MutantResult[] = [];
    let next = 0;
    const one = async (m: Mutant): Promise<MutantResult> => {
      const t = Date.now();
      return inCopy(root, work, `m${String(m.id)}-`, async (dir) => {
        const path = join(dir, m.file);
        try {
          await writeFile(path, applyMutant(await readFile(path, "utf8"), m));
        } catch (e) {
          return { ...m, status: "skipped" as const, ms: Date.now() - t, note: e instanceof Error ? e.message : String(e) };
        }
        const tests = "off" in coverage ? null : testsFor(coverage, m);
        const pick = o.select === false ? {} : { [MUTATE_ENV.tests]: tests ? JSON.stringify(tests) : "*" };
        const env = { ...process.env, [MUTATE_ENV.mutant]: String(m.id), ...pick };
        const r = await runCommand(o.command, dir, timeoutMs, env);
        const status: Status = r.timedOut ? "timeout" : r.code === 0 ? "survived" : "killed";
        return { ...m, status, ms: Date.now() - t, ...(tests ? { tests } : {}) };
      });
    };
    const worker = async () => {
      while (next < o.mutants.length) {
        const m = o.mutants[next++];
        if (!m) break;
        const r = await one(m);
        results.push(r);
        o.onResult?.(r, results.length, o.mutants.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, o.mutants.length) }, worker));
    results.sort((a, b) => a.id - b.id);
    const counts: Record<Status, number> = { killed: 0, survived: 0, timeout: 0, skipped: 0 };
    for (const r of results) counts[r.status]++;
    const selection = "off" in coverage ? coverage : "coverage";
    return { command: o.command, baselineMs, generated: o.generated ?? o.mutants.length, results, counts, selection };
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    await rm(work, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------- reporting */

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** `file:line  [operator] change  │ line`: one mutant, for --list and the survivor table. */
export function mutantLine(m: Mutant): string {
  return `${`${m.file}:${String(m.line)}`.padEnd(32)} ${`[${m.operator}]`.padEnd(15)} ${m.change.padEnd(16)} │ ${cut(m.original.trim(), 100)}`;
}

/** Survivors first (where cases are missing), then the counts. */
export function renderMutation(r: MutationReport): string {
  const lines: string[] = [];
  const survivors = r.results.filter((x) => x.status === "survived");
  if (survivors.length) {
    lines.push(`survived (${String(survivors.length)}): no test fails when this line changes`);
    for (const s of survivors) lines.push(`  ${mutantLine(s)}`);
    lines.push("");
  }
  const timeouts = r.results.filter((x) => x.status === "timeout");
  if (timeouts.length) {
    lines.push(`timed out (${String(timeouts.length)}): counted as killed`);
    for (const s of timeouts) lines.push(`  ${mutantLine(s)}`);
    lines.push("");
  }
  for (const s of r.results.filter((x) => x.status === "skipped")) lines.push(`skipped ${s.file}:${String(s.line)}: ${s.note ?? ""}`);
  const c = r.counts;
  const judged = c.killed + c.survived + c.timeout;
  const score = judged ? Math.round(((c.killed + c.timeout) / judged) * 100) : 100;
  const capped = r.generated > r.results.length ? ` (of ${String(r.generated)} generated)` : "";
  lines.push(`${String(r.results.length)} mutants${capped}: ${String(c.killed)} killed, ${String(c.survived)} survived, ${String(c.timeout)} timed out, ${String(c.skipped)} skipped · score ${String(score)}% · baseline ${String(Math.round(r.baselineMs / 1000))}s`);
  if (typeof r.selection !== "string") lines.push(`every mutant ran every test: ${r.selection.off}`);
  return lines.join("\n");
}
