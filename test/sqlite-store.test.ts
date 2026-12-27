import { expect, it } from "vitest";
import { SqliteStore } from "../src/adapters/sqlite/store.ts";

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
