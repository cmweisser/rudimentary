import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyDatabase, replayCheck, replayText } from "../src/app/replaycheck.ts";
import { defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { runtime, tempDir, until } from "./helpers.ts";

/** Parks on a signal; `name` is the signal it waits for, so a second version can wait on another. */
function parker(name: string, before?: string) {
  return defineConfig({
    modules: [
      defineModule({
        name: "m",
        workflows: [
          defineWorkflow({
            name: "parker",
            input: z.object({}),
            data: z.object({}),
            initial: "wait",
            states: {
              wait: {
                async run(ctx) {
                  if (before) await ctx.exec("echo", [before]);
                  const r = await ctx.wait.signal(name);
                  return r.timedOut ? ctx.go("done", "timed out") : ctx.go("done", "signalled");
                },
              },
              done: { terminal: true },
            },
          }),
        ],
      }),
    ],
  });
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A live data dir with one routine parked on `go`, stopped like a service before a restart. */
async function live() {
  const dir = tempDir();
  dirs.push(dir);
  const rt = runtime(parker("go"), { dataDir: dir });
  rt.start();
  const { id } = rt.engine.start("parker", { input: {} }, "test").routine;
  await until(() => rt.store.waits.pending({ routineId: id }).length > 0, "parked");
  await rt.stop();
  return { dir, id };
}

describe("replay-check", () => {
  it("finds a parked routine waiting on the same thing with the same code", async () => {
    const { dir, id } = await live();
    const copy = copyDatabase(join(dir, "rudimentary.db"));
    dirs.push(copy);
    const r = await replayCheck(parker("go"), copy, { settleMs: 200 });
    expect(r.routines.map((x) => [x.id, x.same])).toEqual([[id, true]]);
    expect(r.commands).toEqual([]);
    expect(replayText(r)).toContain("1/1 parked routines");
  });

  it("flags a routine the new code would park on something else", async () => {
    const { dir, id } = await live();
    const copy = copyDatabase(join(dir, "rudimentary.db"));
    dirs.push(copy);
    const r = await replayCheck(parker("proceed"), copy, { settleMs: 200 });
    expect(r.same).toBe(0);
    const x = r.routines[0];
    expect(x?.id).toBe(id);
    expect(x?.before.waits).toContain("go");
    expect(replayText(r)).toContain("CHANGED parker/wait");
  });

  it("runs no command the new code adds, and leaves the original database alone", async () => {
    const { dir } = await live();
    const copy = copyDatabase(join(dir, "rudimentary.db"));
    dirs.push(copy);
    const r = await replayCheck(parker("go", "hello"), copy, { settleMs: 200 });
    // The new code's exec is fake: recorded, never run.
    expect(r.commands.every((c) => c.startsWith("echo"))).toBe(true);
    const copy2 = copyDatabase(join(dir, "rudimentary.db"));
    dirs.push(copy2);
    const again = await replayCheck(parker("go"), copy2, { settleMs: 200 });
    expect(again.same).toBe(1);
  });
});
