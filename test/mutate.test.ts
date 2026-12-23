import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { applyMutant, copyProject, expandFiles, generate, maskLine, mutantsOf, renderMutation, runMutants, spread } from "../src/app/mutate.ts";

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
