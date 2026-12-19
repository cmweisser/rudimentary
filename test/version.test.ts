import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createHttpServer } from "../src/adapters/http/server.ts";
import { describeRunning } from "../src/app/version.ts";
import { defineConfig } from "../src/sdk/index.ts";
import { runtime, tempDir } from "./helpers.ts";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

describe("describeRunning", () => {
  it("names rudimentary's commit and a config's own checkout", () => {
    const repo = join(tempDir(), "my-flows");
    mkdirSync(repo);
    git(repo, "init", "-q");
    writeFileSync(join(repo, "config.ts"), "export default {}\n");
    git(repo, "add", ".");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
    const about = describeRunning(join(repo, "config.ts"));
    expect(about.rudimentary.name).toBe("rudimentary");
    expect(about.rudimentary.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(about.rudimentary.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(about.config).toMatchObject({ name: "my-flows", sha: git(repo, "rev-parse", "HEAD"), dirty: false, root: git(repo, "rev-parse", "--show-toplevel") });

    writeFileSync(join(repo, "config.ts"), "export default { changed: true }\n");
    expect(describeRunning(join(repo, "config.ts")).config?.dirty).toBe(true);
  });

  it("works for a config outside any git checkout", () => {
    const dir = join(tempDir(), "plain-config");
    mkdirSync(dir);
    const about = describeRunning(join(dir, "config.ts"));
    expect(about.config).toEqual({ name: "plain-config", version: null, sha: null, date: null, dirty: false, root: null });
  });

  it("does not repeat rudimentary's commit for a config in its own checkout", () => {
    const about = describeRunning(new URL("../examples/rudimentary.config.ts", import.meta.url).pathname);
    expect(about.config).toBeNull();
  });

  it("is served at /api/about", async () => {
    const rt = runtime(defineConfig({ modules: [] }));
    const about = describeRunning(join(tempDir(), "config.ts"));
    const app = createHttpServer({ ...rt, about });
    expect((await app.inject({ method: "GET", url: "/api/about" })).json()).toEqual(about);
    await rt.stop();
  });
});
