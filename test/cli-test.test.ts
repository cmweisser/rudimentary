import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contractResearch, researchLane } from "../examples/contract-research.ts";
import { prGate } from "../examples/pr-gate.ts";
import { exploreInstallation, inScratch, installationClean, regexSource, renderReport, scaffold, writeScaffold, type WorkflowResult } from "../src/app/cli-test.ts";
import { defineConfig, defineModule } from "../src/sdk/index.ts";

const run = promisify(execFile);
const REPO = resolve(import.meta.dirname, "..");
const config = defineConfig({ modules: [defineModule({ name: "examples", workflows: [prGate, contractResearch, researchLane] })] });

// Inside the repo, so the scaffold's `rudimentary/testing/contracts` resolves to this package; outside tsconfig's include.
const scratch = mkdtempSync(join(REPO, ".cli-test-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

let results: WorkflowResult[];
beforeAll(async () => {
  results = await exploreInstallation(config);
}, 120_000);

const state = (w: string, s: string) => results.find((r) => r.workflow === w)?.states.find((x) => x.state === s);

describe("exploreInstallation", () => {
  it("explores every state with code of every installed workflow", () => {
    expect(results.map((r) => r.workflow)).toEqual(["pr-gate", "contract-research", "contract-lane"]);
    expect(results[0]?.states.map((s) => s.state)).toEqual(["checks", "fix", "stuck", "approval", "merge"]);
  });

  it("answers commands with empty success, so a state that parses their output fails and says after what", () => {
    const checks = state("pr-gate", "checks");
    expect(checks?.failures[0]?.outcome).toMatchObject({ kind: "error", message: expect.stringMatching(/JSON/) as unknown });
    expect(checks?.failures[0]?.calls[0]).toMatch(/^gh pr view /);
    expect(state("pr-gate", "merge")?.unreached).toEqual(["failed"]);
  });

  it("stands the other installed workflows in for fanOut children", () => {
    expect(state("contract-research", "lanes")?.taken).toMatchObject({ approved: expect.any(Number) as unknown, shortfall: expect.any(Number) as unknown });
  });

  it("filters by workflow and refuses names that are not installed", async () => {
    const only = await exploreInstallation(config, { workflows: ["contract-lane"] });
    expect(only.map((r) => r.workflow)).toEqual(["contract-lane"]);
    await expect(exploreInstallation(config, { workflows: ["nope"] })).rejects.toThrow(/no installed workflow nope/);
  });

  it("can enter states with what their predecessors guarantee", async () => {
    const r = await exploreInstallation(config, { workflows: ["pr-gate"], entriesFrom: "predecessors" });
    expect(r[0]?.states.find((s) => s.state === "fix")?.paths.length).toBeGreaterThan(0);
  }, 60_000);

  it("reports a fanOut whose child is not installed instead of aborting", async () => {
    const r = await exploreInstallation(defineConfig({ modules: [defineModule({ name: "x", workflows: [contractResearch] })] }), { workflows: ["contract-research"] });
    expect(r[0]?.states.find((s) => s.state === "lanes")?.failures[0]?.outcome).toMatchObject({ kind: "error", message: expect.stringMatching(/pass it in children/) as unknown });
  }, 60_000);
});

describe("renderReport", () => {
  it("prints one line per state, then exits never taken and grouped failures with their path", () => {
    const text = renderReport(results);
    expect(installationClean(results)).toBe(false);
    expect(text).toMatch(/^pr-gate$/m);
    expect(text).toMatch(/✗ checks +1 paths · exits taken: none/);
    expect(text).toContain("never taken: merged, closed, green, red, stillRed, pending");
    expect(text).toMatch(/error: Unexpected end of JSON input/);
    expect(text).toMatch(/ran: gh pr view https:\/\/github\.com/);
    expect(text).toMatch(/✓ fix +\d+ paths · exits taken: pushed ×1, gaveUp ×1/);
    expect(text.trim().split("\n").at(-1)).toBe("2 of 13 state(s) not clean");
  });
});

describe("scaffold", () => {
  it("escapes messages for a regex literal", () => {
    expect(new RegExp(regexSource("a/b (c)? [d]*")).test("a/b (c)? [d]*")).toBe(true);
    expect(regexSource("a/b")).toBe("a\\/b");
  });

  it("writes a suite per workflow with every gap as a TODO", () => {
    const files = scaffold(results);
    expect(Object.keys(files)).toEqual(["pr-gate.suite.ts", "contract-research.suite.ts", "contract-lane.suite.ts"]);
    const pr = files["pr-gate.suite.ts"] ?? "";
    expect(pr).toContain('import { workflowSuite, type ExploreOptions } from "rudimentary/testing/contracts";');
    expect(pr).toContain("export function suite(workflow: unknown, options: ExploreOptions = {}) {");
    expect(pr).toContain("// TODO: exits no explored path took: merged, closed, green, red, stillRed, pending");
    expect(pr).toContain('checks: "TODO: why samples cannot run it');
    expect(pr).toContain("//     { match: /Unexpected end of JSON input/, why: \"TODO\" },");
    expect(pr).toContain('//   merge: { failed: "TODO: why" },');
  });

  it("typechecks as written and builds a suite", async () => {
    const dir = join(scratch, "suites");
    const { written, skipped } = writeScaffold(dir, scaffold(results));
    expect(written).toHaveLength(3);
    expect(skipped).toEqual([]);
    writeFileSync(join(scratch, "tsconfig.json"), JSON.stringify({ extends: "../tsconfig.json", include: ["suites/*.ts"] }));
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    const out = await run(process.execPath, [tsc, "-p", join(scratch, "tsconfig.json")], { cwd: REPO }).then(
      () => "",
      (e: unknown) => String((e as { stdout?: string }).stdout ?? e),
    );
    expect(out).toBe("");
    const mod = (await import(join(dir, "pr-gate.suite.ts"))) as { suite: (w: unknown) => { tests(): { name: string }[] } };
    expect(mod.suite(prGate).tests().map((t) => t.name)).toContain("pr-gate · checks");
  }, 60_000);

  it("keeps files that exist", () => {
    const dir = join(scratch, "keep");
    writeScaffold(dir, { "a.suite.ts": "mine\n" });
    const again = writeScaffold(dir, { "a.suite.ts": "new\n", "b.suite.ts": "new\n" });
    expect(again.skipped).toEqual([join(dir, "a.suite.ts")]);
    expect(readFileSync(join(dir, "a.suite.ts"), "utf8")).toBe("mine\n");
  });
});

describe("inScratch", () => {
  it("runs in a fresh directory with its own RUDIMENTARY_HOME, and restores both", async () => {
    const before = { cwd: process.cwd(), home: process.env["RUDIMENTARY_HOME"] };
    const userHome = homedir();
    let seen = { cwd: "", home: "" };
    await inScratch(({ cwd, home }) => {
      writeFileSync("relative.txt", "x");
      seen = { cwd, home };
      expect(realpathSync(process.cwd())).toBe(realpathSync(cwd));
      expect(process.env["RUDIMENTARY_HOME"]).toBe(home);
      // Default paths from the home directory land in the scratch directory too.
      expect(homedir()).toBe(home);
      expect(process.env["XDG_DATA_HOME"]).toBe(join(home, ".local/share"));
      return Promise.resolve();
    });
    expect(process.cwd()).toBe(before.cwd);
    expect(process.env["RUDIMENTARY_HOME"]).toBe(before.home);
    expect(homedir()).toBe(userHome);
    expect(existsSync(seen.cwd)).toBe(false);
    expect(existsSync(join(before.cwd, "relative.txt"))).toBe(false);
  });
});

describe("rudimentary test (the CLI)", () => {
  it("prints the report, writes the scaffold and exits 1 when a state is not clean", async () => {
    const cfg = join(scratch, "one.config.ts");
    writeFileSync(
      cfg,
      [
        `import { prGate } from ${JSON.stringify(join(REPO, "examples/pr-gate.ts"))};`,
        `import { defineConfig, defineModule } from ${JSON.stringify(join(REPO, "src/sdk/index.ts"))};`,
        'export default defineConfig({ modules: [defineModule({ name: "one", workflows: [prGate] })] });',
        "",
      ].join("\n"),
    );
    const out = join(scratch, "cli-suites");
    const r = await run(process.execPath, [join(REPO, "src/app/cli.ts"), "test", "--config", cfg, "--scaffold", out], { cwd: scratch }).then(
      (x) => ({ code: 0, stdout: x.stdout }),
      (e: unknown) => ({ code: (e as { code: number }).code, stdout: (e as { stdout: string }).stdout }),
    );
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("✗ checks");
    expect(r.stdout).toContain(`wrote ${join(out, "pr-gate.suite.ts")}`);
    expect(existsSync(join(out, "pr-gate.suite.ts"))).toBe(true);
  }, 60_000);
});
