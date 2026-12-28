import { describe, expect, it } from "vitest";
import { byDay, dayLabel, foldRuns, matches } from "../ui/src/runs.ts";

const H = 3_600_000;
const run = (id: string, parentId: string | null, title = id, updatedAt = 0) => ({ id, parentId, title, updatedAt });
const shape = (entries: ReturnType<typeof foldRuns>) =>
  entries.map((e) => (e.kind === "run" ? (e.children.length ? `${e.run.id}[${e.children.map((c) => c.id).join(",")}]` : e.run.id) : `group ${e.title}: ${e.runs.map((r) => r.id).join(",")}`));

describe("the routines list, folded", () => {
  it("puts children under their parent when the parent is in the list", () => {
    expect(shape(foldRuns([run("l1", "p"), run("p", null), run("x", null), run("l2", "p")]))).toEqual(["p[l1,l2]", "x"]);
  });

  it("groups children whose parent is elsewhere, at the first child's place, titled by the parent or their shared prefix", () => {
    const list = [run("a", null), run("l1", "p", "server · Noise"), run("b", null), run("l2", "p", "server · Storage"), run("m1", "q", "cars · A"), run("m2", "q", "cars · B"), run("lone", "z")];
    expect(shape(foldRuns(list, new Map([["q", "Compare cars"]])))).toEqual(["a", "group server: l1,l2", "b", "group Compare cars: m1,m2", "lone"]);
  });

  it("buckets by day as seen now", () => {
    const now = new Date(2026, 11, 20, 15).getTime();
    expect(dayLabel(now - H, now)).toBe("Today");
    expect(dayLabel(now - 20 * H, now)).toBe("Yesterday");
    const days = byDay(foldRuns([run("a", null, "a", now - H), run("b", null, "b", now - 2 * H), run("c", null, "c", now - 20 * H)]), now);
    expect(days.map((d) => `${d.day}:${String(d.entries.length)}`)).toEqual(["Today:2", "Yesterday:1"]);
  });

  it("matches every word of a search against title, workflow, key and id", () => {
    const r = { id: "fff4589a635f", title: "review: fix login", workflow: "review-pr", key: "https://github.com/acme/backend/pull/65" };
    expect(matches(r, "login backend")).toBe(true);
    expect(matches(r, "fff45")).toBe(true);
    expect(matches(r, "login frontend")).toBe(false);
    expect(matches(r, "  ")).toBe(true);
  });
});
