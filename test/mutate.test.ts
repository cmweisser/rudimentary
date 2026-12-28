import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { applyMutant, copyProject, defaultJobs, expandFiles, generate, linesRun, maskLine, mutantsOf, renderMutation, runMutants, spread } from "../src/app/mutate.ts";

const mask = (line: string) => maskLine(line, { block: false, template: false });
const changes = (src: string) => mutantsOf("f.ts", src).map((m) => `${String(m.line)} ${m.operator} ${m.change}`);

describe("masking: operators are only looked for in code", () => {
  it("blanks comments, strings, templates and regex literals, keeping the length", () => {
    const line = `const a = x > 1 && "a > b" || /c > d/.test(s) || \`e > \${f}\`; // g > h`;
    const m = mask(line);
    expect(m).toHaveLength(line.length);
    expect(m).toContain("x > 1 &&");
    expect(m).not.toContain("a > b");
    expect(m).not.toContain("c > d");
    expect(m).not.toContain("e > ");
    expect(m).not.toContain("g > h");
  });

  it("carries block comments and templates across lines", () => {
    const st = { block: false, template: false };
    expect(maskLine("x(); /* a > b", st).trim()).toBe("x();");
    expect(maskLine("still > comment */ y > 1", st).trim()).toBe("y > 1");
    expect(maskLine("const t = `one > two", st)).not.toContain(">");
    expect(maskLine("three > four` && z", st)).toContain("&& z");
  });
});

describe("mutant generation", () => {
  it("flips comparisons and boolean operators surrounded by spaces", () => {
    expect(changes("if (a >= b && c !== d) go();")).toEqual(["1 comparison >= → >", "1 comparison !== → ===", "1 boolean && → ||"]);
    expect(changes("const x = a < b || c <= d;")).toEqual(["1 comparison < → <=", "1 comparison <= → <", "1 boolean || → &&"]);
  });

  it("leaves arrows, generics, types, imports, comments and strings alone", () => {
    const src = [
      'import { a } from "./x.ts";',
      "type T = Map<string, number> | Array<A>;",
      "export interface I { f: (a: number) => boolean }",
      "const f = (x: Array<number>): Promise<void> => g(x);",
      "// if (a > b && c) return;",
      'const s = "a > b && c";',
      " * a >= b in a doc comment",
    ].join("\n");
    expect(changes(src)).toEqual([]);
  });

  it("drops negations and early returns", () => {
    const src = ["async run(ctx) {", "  if (!ready) return ctx.exit(\"wait\");", "  return ctx.exit(\"go\");", "}"].join("\n");
    expect(changes(src)).toEqual([
      "2 negation if (!… → if (…",
      "2 early-return line removed",
      '2 exit-name ctx.exit("wait" → ctx.exit("go"',
      '3 exit-name ctx.exit("go" → ctx.exit("wait"',
    ]);
  });

  it("drops a return ctx.exit(...) line only when code follows it", () => {
    const src = ["async run(ctx) {", "  if (x) {", '    return ctx.exit("a");', "  }", '  return ctx.exit("b");', "}"].join("\n");
    expect(changes(src).filter((c) => c.includes("early-return"))).toEqual([]);
    const early = ["async run(ctx) {", '  return ctx.exit("a");', "  more();", "}"].join("\n");
    expect(changes(early)).toContain("2 early-return line removed");
  });

  it("swaps exit names only within the same state's function", () => {
    const src = [
      "const one = {",
      "  async run(ctx) {",
      '    if (a) return ctx.exit("left");',
      '    return ctx.exit("right");',
      "  },",
      "};",
      "const two = {",
      "  then: (out) => {",
      '    if (out) return { exit: "yes" };',
      '    return { exit: "no" };',
      "  },",
      "};",
    ].join("\n");
    const swaps = changes(src).filter((c) => c.includes("exit-name"));
    expect(swaps).toEqual([
      '3 exit-name ctx.exit("left" → ctx.exit("right"',
      '4 exit-name ctx.exit("right" → ctx.exit("left"',
      '9 exit-name exit: "yes" → exit: "no"',
      '10 exit-name exit: "no" → exit: "yes"',
    ]);
  });

  it("applies a mutant to its line and refuses a changed source", () => {
    const src = "a();\nif (x >= 1) b();\nc();";
    const [m] = mutantsOf("f.ts", src);
    expect(m).toBeDefined();
    if (!m) return;
    expect(applyMutant(src, m)).toBe("a();\nif (x > 1) b();\nc();");
    expect(() => applyMutant(src.replace("x >= 1", "y >= 1"), m)).toThrow(/changed/);
  });

  it("spreads a cap over the whole list", () => {
    expect(spread([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 3)).toEqual([0, 3, 6]);
    expect(spread([1, 2], 5)).toEqual([1, 2]);
  });
});

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "mutate-test-"));
  roots.push(root);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
}

describe("copies of the project", () => {
  it("links node_modules, pointing packages that live in the project at the copy", async () => {
    const root = project({ "lib/index.js": "export const v = 1;\n", "node_modules/dep/index.js": "export const d = 1;\n", ".git/HEAD": "ref\n" });
    symlinkSync("../lib", join(root, "node_modules", "self"));
    const dest = join(mkdtempSync(join(tmpdir(), "mutate-copy-")), "copy");
    roots.push(join(dest, ".."));
    await copyProject(root, dest);
    expect(realpathSync(join(dest, "node_modules", "self"))).toBe(realpathSync(join(dest, "lib")));
    expect(realpathSync(join(dest, "node_modules", "dep"))).toBe(realpathSync(join(root, "node_modules", "dep")));
    expect(() => readFileSync(join(dest, ".git", "HEAD"))).toThrow();
  });
});

describe("a mutation run", () => {
  const grade = ["export function grade(n) {", '  if (n >= 10) return "high";', '  return n > 0 ? "low" : "none";', "}", ""].join("\n");
  // Says what 10 and 5 give, never what 0 gives: the `> → >=` mutant survives.
  const check = [
    'import { grade } from "./src/grade.mjs";',
    'if (grade(10) !== "high" || grade(5) !== "low") process.exit(1);',
    "",
  ].join("\n");

  it("kills mutants the check pins down and reports the one it does not", async () => {
    const root = project({ "src/grade.mjs": grade, "check.mjs": check });
    const files = await expandFiles(["src/*.mjs"], root);
    expect(files).toEqual(["src/grade.mjs"]);
    const mutants = await generate(files, root);
    expect(mutants.map((m) => m.change)).toEqual([">= → >", "line removed", "> → >="]);
    const report = await runMutants({ root, mutants, command: [process.execPath, "check.mjs"], jobs: 2, timeoutMs: 30_000 });
    expect(report.counts).toEqual({ killed: 2, survived: 1, timeout: 0, skipped: 0 });
    const survivor = report.results.find((r) => r.status === "survived");
    expect(survivor?.change).toBe("> → >=");
    const text = renderMutation(report);
    expect(text.split("\n")[0]).toContain("survived (1)");
    expect(text).toContain("src/grade.mjs:3");
    expect(text).toContain("3 mutants: 2 killed, 1 survived");
    // The project itself is untouched.
    expect(readFileSync(join(root, "src/grade.mjs"), "utf8")).toBe(grade);
  }, 60_000);

  it("stops when the command fails without a mutant", async () => {
    const root = project({ "src/grade.mjs": grade, "check.mjs": "process.exit(3);\n" });
    const mutants = await generate(["src/grade.mjs"], root);
    await expect(runMutants({ root, mutants, command: [process.execPath, "check.mjs"] })).rejects.toThrow(/fails \(exit 3\) on an unmutated copy/);
  });

  it("counts a mutant that hangs as timed out", async () => {
    const loop = ["export function go(n, stop = false) {", "  let i = 0;", "  while (i < n && !stop) i++;", "}", ""].join("\n");
    const root = project({ "src/go.mjs": loop, "check.mjs": 'import { go } from "./src/go.mjs";\ngo(3);\n' });
    const mutants = (await generate(["src/go.mjs"], root)).filter((m) => m.change === "&& → ||");
    const report = await runMutants({ root, mutants, command: [process.execPath, "check.mjs"], timeoutMs: 1500 });
    expect(report.counts.timeout).toBe(1);
  }, 30_000);
});

describe("lines a test ran, from V8's block coverage", () => {
  const src = ["function f(x) {", "  if (x > 1) {", '    return "big";', "  }", '  return "small";', "}", "f(0);", ""].join("\n");
  const at = (text: string) => src.indexOf(text);

  it("takes the innermost range for each character, and blank characters for nothing", () => {
    // f ran once and the `{ return "big"; }` block never did: what V8 reports for f(0).
    const functions = [{ ranges: [{ startOffset: at("function"), endOffset: at("f(0)") - 1, count: 1 }, { startOffset: at("{\n    return"), endOffset: at("  return \"small"), count: 0 }] }];
    expect([...linesRun(src, functions)].sort()).toEqual([1, 2, 5, 6]);
  });

  it("finds nothing when nothing ran", () => {
    expect(linesRun(src, [{ ranges: [{ startOffset: 0, endOffset: src.length, count: 0 }] }]).size).toBe(0);
  });
});

describe("test selection by coverage", () => {
  const mutantRun = join(import.meta.dirname, "..", "src", "app", "mutant-run.ts");
  // Two functions, each pinned down by its own test; LIMIT is computed when the module loads, before any test.
  const lib = [
    "export const LIMIT = 2 > 1 ? 10 : 5;",
    "export function high(n) {",
    "  return n >= LIMIT;",
    "}",
    "export function low(n) {",
    "  return n < 0;",
    "}",
    "",
  ].join("\n");
  // A tiny test runner: each test goes through mutantAware, as workflowSuite's do; RAN_LOG records what really ran.
  const check = [
    `import { mutantAware } from ${JSON.stringify(mutantRun)};`,
    'import { appendFileSync } from "node:fs";',
    'import { high, low } from "./lib.mjs";',
    "const tests = [",
    '  ["high", async () => { if (!high(10) || high(9)) throw new Error("high"); }],',
    '  ["low", async () => { if (!low(-1) || low(0)) throw new Error("low"); }],',
    '  ["both", async () => { if (high(-1) !== low(10)) throw new Error("both"); }],',
    "];",
    "let failed = false;",
    "for (const [name, run] of tests) {",
    "  try {",
    "    await mutantAware(name, async () => { if (process.env.RAN_LOG) appendFileSync(process.env.RAN_LOG, `${process.env.RUDIMENTARY_MUTANT} ${name}\\n`); await run(); })();",
    "  } catch { failed = true; }",
    "}",
    "process.exit(failed ? 1 : 0);",
    "",
  ].join("\n");

  it("runs only the tests that reach a mutant's line, stops at the first failure, and judges as running them all would", async () => {
    const root = project({ "lib.mjs": lib, "check.mjs": check });
    const log = join(root, "..", `${String(process.pid)}-ran.log`);
    roots.push(log);
    const mutants = await generate(["lib.mjs"], root);
    expect(mutants.map((m) => `${String(m.line)} ${m.change}`)).toEqual(["1 > → >=", "3 >= → >", "6 < → <="]);
    process.env["RAN_LOG"] = log;
    try {
      const picked = await runMutants({ root, mutants, command: [process.execPath, "check.mjs"], timeoutMs: 30_000 });
      const all = await runMutants({ root, mutants, command: [process.execPath, "check.mjs"], timeoutMs: 30_000, select: false });
      expect(picked.selection).toBe("coverage");
      expect(all.selection).toEqual({ off: "--all-tests" });
      expect(picked.results.map((r) => r.status)).toEqual(all.results.map((r) => r.status));
      expect(picked.results.map((r) => r.status)).toEqual(["survived", "killed", "killed"]);
      // Line 1 ran when the module loaded: every test. Lines 3 and 6: the tests that call high, and low.
      expect(picked.results.map((r) => r.tests ?? "all")).toEqual(["all", ["high", "both"], ["low", "both"]]);
      const ran = readFileSync(log, "utf8").split("\n").filter((l) => /^\d/.test(l));
      // Picked: line 3's mutant fails "high" and stops there; line 6's fails "low" and stops there. All: every test.
      const [, three, six] = mutants;
      const byMutant = (m: typeof three) => ran.filter((l) => l.startsWith(`${String(m?.id)} `)).map((l) => l.split(" ")[1]);
      expect(byMutant(three)).toEqual(["high", "high", "low", "both"]);
      expect(byMutant(six)).toEqual(["low", "high", "low", "both"]);
    } finally {
      delete process.env["RAN_LOG"];
    }
  }, 60_000);

  // Tests that run transformed code (Vitest, tsx): V8's offsets are into that code, not the file. A tiny transform:
  // a long first line and a wrapper shift every offset, so read against the file they land on the wrong lines.
  const transformedCheck = (withMap: boolean) => [
    `import { mutantAware } from ${JSON.stringify(mutantRun)};`,
    'import { readFileSync } from "node:fs";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    'import { runInThisContext } from "node:vm";',
    'const path = fileURLToPath(new URL("./lib.js", import.meta.url));',
    'const map = Buffer.from(JSON.stringify({ version: 3, sources: ["lib.js"], names: [], mappings: ";;AAAA;AACA;AACA;AACA;AACA;AACA" })).toString("base64");',
    `const tail = ${withMap ? '`//# sourceMappingURL=data:application/json;base64,${map}\\n`' : '""'};`,
    'const code = `// ${"x".repeat(120)}\\n(function () {\\n${readFileSync(path, "utf8")}return { high, low };\\n})\\n${tail}`;',
    "const { high, low } = runInThisContext(code, { filename: pathToFileURL(path).href })();",
    "const tests = [",
    '  ["high", async () => { if (!high(10) || high(9)) throw new Error("high"); }],',
    '  ["low", async () => { if (!low(-1) || low(0)) throw new Error("low"); }],',
    '  ["both", async () => { if (high(-1) !== low(10)) throw new Error("both"); }],',
    "];",
    "let failed = false;",
    "for (const [name, run] of tests) {",
    "  try { await mutantAware(name, run)(); } catch { failed = true; }",
    "}",
    "process.exit(failed ? 1 : 0);",
    "",
  ].join("\n");
  const plainLib = ["function high(n) {", "  return n >= 10;", "}", "function low(n) {", "  return n < 0;", "}", ""].join("\n");

  it("maps coverage of transformed code back to the file's lines through its source map", async () => {
    const root = project({ "lib.js": plainLib, "check.mjs": transformedCheck(true) });
    const mutants = await generate(["lib.js"], root);
    expect(mutants.map((m) => `${String(m.line)} ${m.change}`)).toEqual(["2 >= → >", "5 < → <="]);
    const picked = await runMutants({ root, mutants, command: [process.execPath, "check.mjs"], timeoutMs: 30_000 });
    const all = await runMutants({ root, mutants, command: [process.execPath, "check.mjs"], timeoutMs: 30_000, select: false });
    expect(picked.selection).toBe("coverage");
    // Read against the file, the shifted offsets put high's body on low's lines: each mutant ran the wrong tests.
    expect(picked.results.map((r) => r.tests)).toEqual([["high", "both"], ["low", "both"]]);
    expect(picked.results.map((r) => r.status)).toEqual(all.results.map((r) => r.status));
  }, 60_000);

  it("runs every test when transformed code has no source map to read lines by", async () => {
    const root = project({ "lib.js": plainLib, "check.mjs": transformedCheck(false) });
    const report = await runMutants({ root, mutants: await generate(["lib.js"], root), command: [process.execPath, "check.mjs"], timeoutMs: 30_000 });
    expect(report.selection).toEqual({ off: "lib.js ran transformed, without an inline source map naming it" });
    expect(report.results.map((r) => r.status)).toEqual(["killed", "killed"]);
  }, 60_000);

  it("runs every test when no suite test recorded its coverage", async () => {
    const root = project({ "src/grade.mjs": "export const g = (n) => n >= 10;\n", "check.mjs": 'import { g } from "./src/grade.mjs";\nif (!g(10)) process.exit(1);\n' });
    const mutants = await generate(["src/grade.mjs"], root);
    const report = await runMutants({ root, mutants, command: [process.execPath, "check.mjs"], timeoutMs: 30_000 });
    expect(report.selection).toEqual({ off: "no workflowSuite test recorded its coverage" });
    expect(report.results[0]?.tests).toBeUndefined();
    expect(renderMutation(report)).toContain("every mutant ran every test: no workflowSuite test recorded its coverage");
  }, 30_000);

  it("defaults to half the cores, at most 6", () => {
    expect([1, 2, 4, 12, 32].map((n) => defaultJobs(n))).toEqual([1, 1, 2, 6, 6]);
  });
});
