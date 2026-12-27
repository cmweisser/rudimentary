import { expect, it } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite/store.ts";
import { routineRecord } from "./engine-fixture.ts";

// In-memory stores start from a copy of one empty, migrated database: each must be whole and its own.
it("gives every in-memory store the full schema and rows of its own", () => {
  const a = new SqliteStore(":memory:");
  const b = new SqliteStore(":memory:");
  a.history.append({ routineId: "r", at: 1, kind: "transition", from: "a", to: "b", message: "go: x", by: "workflow", exit: "go" });
  a.kv.set("k", { n: 1 });
  expect(a.history.list("r").map((h) => h.exit)).toEqual(["go"]);
  expect(b.history.list("r")).toEqual([]);
  expect(b.kv.get("k")).toBeUndefined();
  a.close();
  const c = new SqliteStore(":memory:");
  expect(c.kv.get("k")).toBeUndefined();
  b.close();
  c.close();
});

// The explorer polls these to tell whether anything moved: they must say what the full reads say, in their order.
it("reads pending wait ids, routine positions and session statuses as the full lists have them", () => {
  const s = new SqliteStore(":memory:");
  const wait = (id: string, createdAt: number, status: "pending" | "resolved") => s.waits.insert({
    id, routineId: "r1", visit: 1, key: id, kind: "event", topic: "t", spec: { big: "x".repeat(100) }, status, result: null,
    createdSeq: 0, dueAt: null, progress: null, createdAt, resolvedAt: null,
  });
  wait("w2", 2, "pending");
  wait("w1", 1, "pending");
  wait("w3", 3, "resolved");
  for (const [id, updatedAt] of [["r1", 5], ["r2", 9]] as const) s.routines.insert(routineRecord({ id, updatedAt, state: `at-${id}`, visit: 3 }));
  for (const [id, startedAt, status] of [["s1", 1, "ended"], ["s2", 2, "active"]] as const) s.sessions.insert({
    id, routineId: "r1", visit: 1, ref: null, runner: "fake", description: "d", mode: "batch", status, exitCode: null, attention: null,
    attentionAt: null, attachHint: null, startedAt, updatedAt: startedAt, resumes: null, takeover: false, forkOf: null, profile: "", model: null,
    modelRequested: null, cwd: null, tags: {}, usage: null,
  });
  expect(s.waits.pendingIds()).toEqual(s.waits.pending().map((w) => w.id));
  expect(s.waits.pendingIds()).toEqual(["w1", "w2"]);
  expect(s.routines.positions(1000)).toEqual(s.routines.list({ limit: 1000 }).map(({ id, status, state, visit }) => ({ id, status, state, visit })));
  expect(s.routines.positions(1).map((r) => r.id)).toEqual(["r2"]);
  expect(s.sessions.statuses()).toEqual(s.sessions.list().map((x) => x.status));
  expect(s.sessions.statuses()).toEqual(["active", "ended"]);
  s.close();
});
