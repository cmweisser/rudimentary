import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite/store.ts";
import { exitTaken } from "../src/core/queries.ts";
import { blocks, defineConfig, defineModule, defineWorkflow, z } from "../src/sdk/index.ts";
import { runtime, tempDir, until } from "./helpers.ts";

const open: ReturnType<typeof runtime>[] = [];
afterEach(async () => { for (const rt of open.splice(0)) await rt.stop().catch(() => undefined); });

type S = "check" | "fix" | "done";
const Data = z.object({ ok: z.boolean().optional() });
const b = blocks<S, { n: number }, z.infer<typeof Data>>();

const wf = defineWorkflow({
  name: "exits",
  input: z.object({ n: z.number() }),
  data: Data,
  initial: "check",
  states: {
    check: b.state({
      contract: { reads: ["input.n"], writes: ["ok"], exits: { broken: { to: "fix", label: "needs a fix" }, fine: { to: "done", label: "all good" } } },
      run: (ctx) => (ctx.input.n > 0 ? ctx.exit("fine") : ctx.exit("broken", "n is not positive")),
    }),
    fix: { next: ["done"], run: (ctx) => ctx.go("done", "fixed by hand-written code") },
    done: { terminal: true },
  },
});

function boot() {
  const rt = runtime(defineConfig({ modules: [defineModule({ name: "t", workflows: [wf] })] }));
  open.push(rt);
  rt.start();
  return rt;
}

it("records the exit a contracted state left through, on history, visits and moves", async () => {
  const rt = boot();
  const id = rt.engine.start("exits", { input: { n: 0 } }, "test").routine.id;
  await until(() => rt.store.routines.get(id)?.status === "done", "done");
  const transitions = rt.store.history.list(id).filter((h) => h.kind === "transition").reverse();
  expect(transitions.map((h) => [h.message, h.exit])).toEqual([
    ["broken: n is not positive", "broken"],
    ["fixed by hand-written code", null],
  ]);
  const visits = rt.queries.visits(id) ?? [];
  expect(visits.map((v) => [v.state, v.enteredExit, v.leftExit])).toEqual([
    ["check", null, "broken"],
    ["fix", "broken", null],
    ["done", null, null],
  ]);
  expect(rt.queries.moves(id)?.map((m) => m.exit)).toEqual(["broken", null]);
});

it("reads the exit back from the reason for transitions recorded before exits were kept", async () => {
  const rt = boot();
  const id = rt.engine.start("exits", { input: { n: 1 } }, "test").routine.id;
  await until(() => rt.store.routines.get(id)?.status === "done", "done");
  const at = Date.now();
  // Old rows: no exit column value. Only declared exits that lead to the state moved to count.
  rt.store.history.append({ routineId: id, at, kind: "transition", from: "check", to: "fix", message: "broken: old", by: "workflow" });
  rt.store.history.append({ routineId: id, at, kind: "transition", from: "check", to: "done", message: "broken: wrong target", by: "workflow" });
  rt.store.history.append({ routineId: id, at, kind: "transition", from: "check", to: "done", message: "fine", by: "someone" });
  rt.store.history.append({ routineId: id, at, kind: "transition", from: "fix", to: "done", message: "fine: not declared here", by: "workflow" });
  expect(rt.queries.moves(id)?.map((m) => m.exit)).toEqual(["fine", "broken", null, null, null]);
});

it("adds the exit column to a database from before it", () => {
  const path = join(tempDir(), "db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, routine_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
    from_state TEXT, to_state TEXT, message TEXT NOT NULL, by TEXT NOT NULL)`);
  old.exec(`INSERT INTO history (routine_id, at, kind, from_state, to_state, message, by) VALUES ('r', 0, 'transition', 'a', 'b', 'old', 'workflow')`);
  old.close();
  const store = new SqliteStore(path);
  store.history.append({ routineId: "r", at: 1, kind: "transition", from: "b", to: "c", message: "go: x", by: "workflow", exit: "go" });
  store.history.append({ routineId: "r", at: 2, kind: "log", from: null, to: null, message: "hello", by: "test" });
  expect(store.history.list("r").map((h) => h.exit)).toEqual([null, "go", null]);
  store.close();
});

it("reads an old loop's \"<loop>: <outcome>\" reason as the outcome's exit", () => {
  const def = { states: { calibrate: { contract: { kind: "loop", reads: [], writes: [], requires: null, exits: [{ name: "approve", to: "questions", label: "approved", ensures: null }], loop: { name: "calibrate", maxRounds: 3 } } } } };
  const e = { kind: "transition" as const, from: "calibrate", to: "questions", by: "workflow", exit: null };
  expect(exitTaken({ ...e, message: "calibrate: approve" }, def as never)).toBe("approve");
  expect(exitTaken({ ...e, message: "approve: calibrate: approve" }, def as never)).toBe("approve");
  expect(exitTaken({ ...e, message: "calibrate: reject" }, def as never)).toBeNull();
});
