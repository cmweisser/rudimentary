import { afterEach, describe, expect, it } from "vitest";
import { defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { runtime, until } from "./helpers.ts";

const quick = defineWorkflow({
  name: "quick",
  input: z.object({ n: z.number() }),
  initial: "go",
  states: { go: { next: ["done"], run: () => "done" }, done: { terminal: true } },
});

let rt: ReturnType<typeof runtime> | null = null;
afterEach(async () => {
  await rt?.stop().catch(() => undefined);
  rt = null;
});

describe("overview", () => {
  it("lists every routine that finished in the last day, not only the latest 20", async () => {
    rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [quick] })], defaultRunner: "fake" }));
    rt.start();
    for (let n = 0; n < 25; n++) rt.engine.start("quick", { input: { n } }, "test");
    const live = rt;
    await until(() => live.store.routines.list({ status: ["done"] }).length === 25, "all done");

    const o = live.queries.overview();
    expect(o.recent).toHaveLength(20);
    expect(o.finished).toHaveLength(25);
    expect(o.finished.every((f) => f.status === "done" && typeof f.at === "number")).toBe(true);
    // A day later they are no longer "the last day".
    expect(live.queries.overview(undefined, Date.now() + 2 * 86_400_000).finished).toHaveLength(0);
  });
});
